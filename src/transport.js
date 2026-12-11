// Doing things on a site: on this computer, or over SSH. Programs are started without a local shell.

import { spawn as nodeSpawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { canonicalName, withoutSandboxLine } from './dump.js';
import { localFiles, packLocal, unpackLocal, archiveFiles, filterTar, isExcluded, SKIPPED_FOLDERS } from './files.js';
import { writeTar } from './tar.js';

/** Quote one word for a POSIX shell on the host. */
export const shQuote = (word) => `'${String(word).replace(/'/g, `'\\''`)}'`;

/**
 * Run a program. `input` is a list of streams to feed to it, `output` a list of streams to send its output to.
 * Without `output`, the output is returned as text.
 */
function run(argv, { input, output, label }, spawn) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
    let stderr = '';
    const stdout = [];
    const streams = [];
    child.stderr.on('data', (d) => {
      if (stderr.length < 2000) stderr += d;
    });
    child.on('error', (err) => {
      reject(new Error(err.code === 'ENOENT' ? `${label}: program "${argv[0]}" was not found` : `${label}: ${err.message}`));
    });
    if (input) streams.push(pipeline(...input, child.stdin));
    else {
      child.stdin.on('error', () => {});
      child.stdin.end();
    }
    if (output) streams.push(pipeline(child.stdout, ...output));
    else child.stdout.on('data', (d) => stdout.push(d));
    const settled = Promise.allSettled(streams);
    child.on('close', async (code, signal) => {
      const failed = (await settled).find((r) => r.status === 'rejected');
      // A stream that only reports "closed early" is a symptom of the program stopping, not the cause.
      const cause = failed && failed.reason?.code !== 'ERR_STREAM_PREMATURE_CLOSE' ? failed.reason.message : null;
      const exit = signal ? `signal ${signal}` : `exit ${code}`;
      const said = stderr.trim().slice(0, 600);
      if (code !== 0 && cause) reject(new Error(`${label}: ${cause} (the program stopped with ${exit}${said ? `: ${said}` : ''})`));
      else if (code !== 0) reject(new Error(`${label} failed (${exit}): ${said}`));
      else if (failed) reject(new Error(`${label}: ${failed.reason.message}`));
      else resolvePromise(Buffer.concat(stdout).toString('utf8'));
    });
  });
}

const DUMP_OPTIONS = [
  '--single-transaction', '--quick', '--add-drop-table', '--complete-insert', '--comments', '--triggers',
  '--no-tablespaces', '--default-character-set=utf8mb4',
];

export function connect(site, { spawn = nodeSpawn } = {}) {
  const defaults = site.defaultsFile ? [`--defaults-extra-file=${site.defaultsFile}`] : []; // must come first
  const label = (what) => `${what} on "${site.name}"`;

  const ssh = (command) => [
    ...site.sshCommand, '-C', '-o', 'BatchMode=yes', ...(site.port ? ['-p', String(site.port)] : []), '--', site.ssh, command,
  ];
  const wrap = (argv) => (site.ssh ? ssh(argv.map(shQuote).join(' ')) : argv);
  const inSite = (command) => ssh(`cd ${shQuote(site.path)} && ${command}`);

  const query = (sql) => run(
    wrap([...site.mysql, ...defaults, '--batch', '--skip-column-names', '--default-character-set=utf8mb4', '-e', sql, site.database]),
    { label: label('Database query') }, spawn,
  );

  return {
    site,
    query,

    /** Base tables, without views. */
    async tables() {
      const out = await query('SHOW FULL TABLES');
      return out.split(/\r?\n/).filter(Boolean).map((l) => l.split('\t')).filter((c) => c[1] !== 'VIEW').map((c) => c[0]);
    },

    async version() {
      return (await query('SELECT VERSION()')).trim();
    },

    /** What this database server can read: its collations, character sets and storage engines. */
    async serverSupport() {
      const collations = new Set();
      const charsets = new Set();
      for (const line of (await query('SHOW COLLATION')).split(/\r?\n/).filter(Boolean)) {
        const [name, charset] = line.split('\t');
        collations.add(canonicalName(name));
        if (charset) charsets.add(canonicalName(charset));
      }
      const engines = new Set();
      for (const line of (await query('SHOW ENGINES')).split(/\r?\n/).filter(Boolean)) {
        const [name, support] = line.split('\t');
        if (/^(?:YES|DEFAULT)$/i.test(support)) engines.add(name.toLowerCase());
      }
      return { collations, charsets, engines };
    },

    /** Which machine and which real folder this site is: aliases, symbolic links and ./ cannot hide it. */
    async identity() {
      if (!site.ssh) return { host: hostname().toLowerCase(), real: await realpath(site.path) };
      const out = await run(inSite('uname -n && pwd -P'), { label: label('Identity check') }, spawn);
      const [host, real] = out.split(/\r?\n/);
      if (!host || !real) throw new Error(`${label('Identity check')}: the host gave no answer`);
      return { host: host.toLowerCase(), real };
    },

    async dumpProgram() {
      return (await run(wrap([...site.mysqldump, '--version']), { label: label('Export program') }, spawn)).trim();
    },

    /** The host needs GNU tar and find; this computer needs neither. */
    async hostTools() {
      const out = await run(ssh('tar --version && find --version'), { label: label('Host programs') }, spawn);
      if (!out.includes('GNU tar')) throw new Error(`Host programs on "${site.name}": tar is not GNU tar`);
      return 'GNU tar and find';
    },

    async dumpDatabase(file) {
      await run(
        wrap([...site.mysqldump, ...defaults, ...DUMP_OPTIONS, site.database]),
        { output: [createGzip(), createWriteStream(file, { mode: 0o600 })], label: label('Database export') }, spawn,
      );
    },

    async importDatabase(file) {
      // --binary-mode also switches off the client's own commands, so a dump cannot run programs.
      await run(
        wrap([...site.mysql, ...defaults, '--binary-mode', '--default-character-set=utf8mb4', site.database]),
        { input: [createReadStream(file), createGunzip(), withoutSandboxLine], label: label('Database import') }, spawn,
      );
    },

    async hasWordPressFolder() {
      if (!site.ssh) {
        try {
          return (await stat(join(site.path, 'wp-content'))).isDirectory();
        } catch (err) {
          if (err.code === 'ENOENT') return false;
          throw err;
        }
      }
      const out = await run(inSite('if test -d wp-content; then echo yes; else echo no; fi'), { label: label('Folder check') }, spawn);
      return out.trim() === 'yes';
    },

    /** Names of the files a copy or backup must hold. */
    async listFiles() {
      if (site.ssh) {
        const out = await run(inSite('find -L wp-content -type f -print0'), { label: label('File listing') }, spawn);
        return out.split('\0').filter((n) => n && !isExcluded(n));
      }
      const names = [];
      for await (const f of localFiles(site.path)) names.push(f.name);
      return names;
    },

    async saveArchive(file) {
      if (!site.ssh) return packLocal(site.path, file);
      // Leave the large and the busy folders on the host. tar can only exclude by name, whether it is a file or a
      // folder, so the file rules (*.log, .env, wp-config.php) are applied by filterTar() on this side, not here.
      const folders = SKIPPED_FOLDERS.map((f) => shQuote(`--exclude=wp-content/${f}`)).join(' ');
      return run(
        inSite(`tar --create --dereference --hard-dereference --format=gnu --anchored ${folders} --no-anchored ${shQuote('--exclude=.git')} --file=- wp-content`),
        { output: [filterTar, createGzip(), createWriteStream(file, { mode: 0o600 })], label: label('File archive') }, spawn,
      );
    },

    async loadArchive(file) {
      if (!site.ssh) return unpackLocal(file, site.path);
      // Rebuilt from the checked entries: only safe, wanted files reach the host.
      const stream = Readable.from(writeTar(archiveFiles(file)), { objectMode: false });
      return run(
        inSite('tar --extract --no-same-owner --keep-directory-symlink --file=-'),
        { input: [stream], label: label('File upload') }, spawn,
      );
    },
  };
}
