// SSH sites. Nothing connects anywhere: "ssh" is a local stand-in (test/fakes/fake-ssh.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig, parseConfig, getSite } from '../src/config.js';
import { main } from '../src/cli.js';
import { inspectArchive, localFiles } from '../src/files.js';
import { migrate, restore } from '../src/migrate.js';
import { connect, shQuote } from '../src/transport.js';
import { FAKE_DB, FAKE_SSH, hasGnuShell, makeSite, posixPath, read, tempDir, write, writeConfig } from './helpers.mjs';

const skip = !hasGnuShell() && 'needs a POSIX shell with GNU tar';

const forward = (p) => p.replace(/\\/g, '/');

/** The same made-up site, reached "over SSH". */
function remote(site, log, name) {
  return {
    ...site.config,
    ssh: `deploy@${name}.invalid`,
    port: 2222,
    sshCommand: [process.execPath, FAKE_SSH, log],
    path: posixPath(site.path),
    mysql: ['node', forward(FAKE_DB), forward(site.db), 'mysql'],
    mysqldump: ['node', forward(FAKE_DB), forward(site.db), 'mysqldump'],
  };
}

test('the ssh command line: keys only, no local shell, everything for the host quoted', async () => {
  const config = parseConfig(JSON.stringify({
    sites: { s: { ssh: 'u@h', port: 2200, path: "/home/u/o'neil site", url: 'https://a.example', database: 'db', defaultsFile: '/home/u/.my.cnf' } },
  }), process.cwd());
  const calls = [];
  const fake = (program, args, options) => {
    calls.push([program, args, options]);
    return spawn(process.execPath, ['-e', ''], { stdio: 'pipe' });
  };
  const connection = connect(getSite(config, 's'), { spawn: fake });
  await connection.query('SELECT VERSION()');
  await connection.listFiles();
  const [program, args, options] = calls[0];
  assert.equal(program, 'ssh');
  assert.deepEqual(args.slice(0, -1), ['-C', '-o', 'BatchMode=yes', '-p', '2200', '--', 'u@h']);
  assert.equal(args.at(-1), "'mysql' '--defaults-extra-file=/home/u/.my.cnf' '--batch' '--skip-column-names' '--default-character-set=utf8mb4' '-e' 'SELECT VERSION()' 'db'");
  assert.equal(options.shell, false);
  assert.equal(calls[1][1].at(-1), `cd '/home/u/o'\\''neil site' && find -L wp-content -type f -print0`);
});

test('shQuote survives a real shell', { skip }, () => {
  for (const word of ["a'b", '$(echo no)', '`id`', 'x; rm -rf y', 'مرحبا بك', '-n', '*']) {
    assert.equal(execFileSync('sh', ['-c', `printf %s ${shQuote(word)}`]).toString(), word);
  }
});

test('a missing program gives a clear message', async () => {
  const config = parseConfig(JSON.stringify({
    sites: { s: { path: join(process.cwd(), 'site'), url: 'http://a.test', database: 'db', mysql: 'no-such-program-here' } },
  }), process.cwd());
  await assert.rejects(connect(getSite(config, 's')).version(), /program "no-such-program-here" was not found/);
});

async function setup(t) {
  const root = tempDir(t);
  const files = {
    'wp-content/themes/shop/style.css': 'new style',
    [`wp-content/uploads/${'long-folder-name/'.repeat(8)}ملف عربي's.jpg`]: 'image',
    'wp-content/cache/page.html': 'cached',
  };
  const a = makeSite(root, 'one', {}, files);
  const b = makeSite(root, 'two', {}, { 'wp-content/themes/shop/style.css': 'old style' });
  const log = join(root, 'ssh.log');
  return { root, a, b, log, files };
}

for (const [from, to] of [['ssh', 'ssh'], ['local', 'ssh'], ['ssh', 'local']]) {
  test(`migrate and restore, ${from} to ${to}`, { skip }, async (t) => {
    const { root, a, b, log, files } = await setup(t);
    const [, photo] = Object.keys(files);
    const sites = {
      one: from === 'ssh' ? remote(a, log, 'one') : a.config,
      two: to === 'ssh' ? remote(b, log, 'two') : b.config,
    };
    const config = await loadConfig(writeConfig(root, sites));
    const before = b.dump();

    await migrate(config, 'one', 'two', {});
    assert.equal(b.dump(), before);

    const { backup } = await migrate(config, 'one', 'two', { overwrite: true });
    assert.equal(read(b.path, photo), 'image');
    assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'new style');
    assert.ok(!existsSync(join(b.path, 'wp-content/cache')));
    assert.ok(b.dump().includes("'siteurl','https://two.example'"));

    await restore(config, backup, 'two', { overwrite: true });
    assert.equal(b.dump(), before);
    assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'old style');

    for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
      assert.ok(JSON.parse(line).includes('BatchMode=yes'));
    }
  });
}

test('a host that cannot be reached changes nothing', { skip }, async (t) => {
  const { root, a, b, log } = await setup(t);
  const broken = { ...remote(b, log, 'two'), path: '/no/such/folder' };
  const config = await loadConfig(writeConfig(root, { one: a.config, two: broken }));
  await assert.rejects(migrate(config, 'one', 'two', { overwrite: true }), /Folder check on "two" failed|No wp-content/);
  assert.equal(existsSync(config.backupDir) ? readdirSync(config.backupDir).length : 0, 0);
});

test('an upload that fails on the host is reported', { skip }, async (t) => {
  const { root, a, b, log } = await setup(t);
  write(b.path, 'wp-content/uploads/x', 'x');
  writeFileSync(join(b.db, 'fail-import'), '');
  const config = await loadConfig(writeConfig(root, { one: a.config, two: remote(b, log, 'two') }));
  await assert.rejects(migrate(config, 'one', 'two', { overwrite: true }), /Database import on "two" failed[\s\S]*restore/);
});

test('an archive from the host never stores secrets or logs on this computer', { skip }, async (t) => {
  const { root, a, b, log } = await setup(t);
  for (const name of ['wp-content/uploads/.env.local', 'wp-content/plugins/p/ERROR.LOG', 'wp-content/uploads/dump.sql',
    'wp-content/wp-config.php', 'wp-content/wp-config.php.bak', 'wp-content/plugins/p/.git/config', 'wp-content/debug.log']) write(a.path, name);
  const config = await loadConfig(writeConfig(root, { one: remote(a, log, 'one'), two: b.config }));
  const file = join(root, 'host.tar.gz');
  await connect(getSite(config, 'one')).saveArchive(file);
  const names = [...(await inspectArchive(file)).names].sort();
  assert.equal(names.length, 2, names.join('\n'));
  assert.ok(names.every((n) => /style\.css$|\.jpg$/.test(n)));
});

test('the rules are about files: folders named like a log, and plugin files named like the config, are copied', { skip }, async (t) => {
  const { root, a, b, log } = await setup(t);
  const kept = ['wp-content/uploads/old.log/readme.txt', 'wp-content/uploads/.env/notes.txt',
    'wp-content/plugins/wp-config-file-editor/wp-config-file-editor.php', 'wp-content/plugins/p/wp-config-helper.php'];
  for (const name of kept) write(a.path, name);
  write(a.path, 'wp-content/uploads/old.log/real.log');
  const config = await loadConfig(writeConfig(root, { one: remote(a, log, 'one'), two: b.config }));
  const file = join(root, 'host.tar.gz');
  const connection = connect(getSite(config, 'one'));
  await connection.saveArchive(file);
  const names = [...(await inspectArchive(file)).names];
  for (const name of kept) assert.ok(names.includes(name), `${name} is missing from ${names.join(', ')}`);
  assert.ok(!names.includes('wp-content/uploads/old.log/real.log'));
  // What this computer would copy from the same folder is the same list.
  const listed = (await connection.listFiles()).sort();
  assert.deepEqual(names.sort(), listed);
  const local = [];
  for await (const f of localFiles(a.path)) local.push(f.name);
  assert.deepEqual(local.sort(), listed);
});

test('check on an SSH site tests the programs and the database', { skip }, async (t) => {
  const { root, a, log } = await setup(t);
  const file = writeConfig(root, { one: remote(a, log, 'one') });
  const lines = [];
  assert.equal(await main(['check', 'one', '--config', file], { log: (l) => lines.push(l), error: (l) => lines.push(l) }), 0, lines.join('\n'));
  assert.deepEqual(lines.map((l) => l.split(':')[0]),
    ['ok    host programs', 'ok    export program', 'ok    database server', 'ok    database tables', 'ok    wp-content']);
});

test('when the archive from the host is unsafe, the message names that, not only the exit of tar', { skip }, async (t) => {
  const { root, a, b, log } = await setup(t);
  const bad = { ...remote(a, log, 'one'), sshCommand: [process.execPath, join(dirname(FAKE_SSH), 'bad-tar.mjs')] };
  const config = await loadConfig(writeConfig(root, { one: bad, two: b.config }));
  const error = await connect(getSite(config, 'one')).saveArchive(join(root, 'host.tar.gz')).catch((e) => e);
  assert.match(error.message, /^File archive on "one": Unsafe file name in the archive: "etc\/evil\.txt"/);
  assert.match(error.message, /the program stopped with exit \d+/);
});

test('two names for one host and folder are caught by asking the host', { skip }, async (t) => {
  const { root, a, b, log } = await setup(t);
  const config = await loadConfig(writeConfig(root, {
    one: remote(a, log, 'one'),
    alias: { ...remote(a, log, 'alias'), database: 'alias_wp', url: 'https://alias.example' },
    two: remote(b, log, 'two'),
  }));
  await assert.rejects(migrate(config, 'one', 'alias', {}), /same folder/);
  assert.equal((await migrate(config, 'one', 'two', {})).applied, false);
});
