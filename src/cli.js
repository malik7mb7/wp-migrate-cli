// The wp-migrate command.

import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createBackup, stamp } from './backup.js';
import { CONFIG_FILE, EXAMPLE_CONFIG, getSite, loadConfig } from './config.js';
import { processDump } from './dump.js';
import { migrate, replaceSummary, restore } from './migrate.js';
import { createReplacer, literalPair, pathPairs, urlPairs } from './replace.js';
import { connect } from './transport.js';

export const HELP = `wp-migrate: move a WordPress site and rewrite its URLs safely.

Usage:
  wp-migrate init                      write an example ${CONFIG_FILE}
  wp-migrate check <site>              test the connection to a site (read only)
  wp-migrate replace <in> <out>        rewrite a .sql or .sql.gz dump, offline
  wp-migrate backup <site>             verified backup of database and wp-content
  wp-migrate migrate <from> <to>       dry run; add --overwrite to apply
  wp-migrate restore <backup> <site>   check a backup; add --overwrite to put it back

Options:
  --config FILE            default: ${CONFIG_FILE}
  --overwrite              allow migrate or restore to change the destination
  --db-only, --files-only  work on one half only (backup, migrate, restore)
  --compat-collation       migrate: use older collations the destination server knows
  --allow-prefix-mismatch  migrate: import although the table prefixes differ
  --allow-empty-destination  migrate: import into a database that holds no WordPress tables
  --no-safety-backup       restore: do not save the current state first (needs --confirm SITE)
  --confirm SITE           restore: repeat the site name to confirm --no-safety-backup
  --include-guid           also rewrite wp_posts.guid (not recommended)
  --from-url, --to-url     replace: the old and new address
  --from-path, --to-path   replace: the old and new folder
  --replace OLD=NEW        replace: any other text (repeatable)
  --force                  replace: overwrite an existing output file
  -h, --help               show this help
  -v, --version            show the version`;

const OPTIONS = {
  config: { type: 'string' },
  overwrite: { type: 'boolean' },
  'db-only': { type: 'boolean' },
  'files-only': { type: 'boolean' },
  'compat-collation': { type: 'boolean' },
  'allow-prefix-mismatch': { type: 'boolean' },
  'allow-empty-destination': { type: 'boolean' },
  'no-safety-backup': { type: 'boolean' },
  confirm: { type: 'string' },
  'include-guid': { type: 'boolean' },
  'from-url': { type: 'string' },
  'to-url': { type: 'string' },
  'from-path': { type: 'string' },
  'to-path': { type: 'string' },
  replace: { type: 'string', multiple: true },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

// command -> [number of arguments, options it accepts]
const COMMANDS = {
  init: [0, []],
  check: [1, []],
  replace: [2, ['from-url', 'to-url', 'from-path', 'to-path', 'replace', 'include-guid', 'force']],
  backup: [1, ['db-only', 'files-only']],
  migrate: [2, ['overwrite', 'db-only', 'files-only', 'compat-collation', 'allow-prefix-mismatch', 'allow-empty-destination', 'include-guid']],
  restore: [2, ['overwrite', 'db-only', 'files-only', 'no-safety-backup', 'confirm']],
};

class UsageError extends Error {}

function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (err) {
    throw new UsageError(err.message);
  }
  const { values, positionals } = parsed;
  if (values.help || values.version) return { values };
  const [command, ...args] = positionals;
  if (!command) throw new UsageError('No command given');
  if (!Object.hasOwn(COMMANDS, command)) throw new UsageError(`Unknown command: ${command}`);
  const [arity, allowed] = COMMANDS[command];
  if (args.length !== arity) throw new UsageError(`"${command}" takes ${arity} argument(s), got ${args.length}`);
  const extra = Object.keys(values).find((k) => k !== 'config' && !allowed.includes(k));
  if (extra) throw new UsageError(`--${extra} does not apply to "${command}"`);
  if (values['db-only'] && values['files-only']) throw new UsageError('--db-only and --files-only exclude each other');
  if (values.confirm !== undefined && !values['no-safety-backup']) throw new UsageError('--confirm goes with --no-safety-backup');
  return { command, args, values };
}

/** Would writing to `b` change `a`? Letter case counts as the same name on Windows and macOS, and links lead to one file. */
export async function sameFile(a, b) {
  const key = async (file) => {
    const absolute = resolve(file);
    let real = absolute;
    try {
      real = await realpath(absolute);
    } catch {
      try {
        real = join(await realpath(dirname(absolute)), basename(absolute));
      } catch { /* the folder does not exist yet: the plain name is all there is */ }
    }
    return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
  };
  return await key(a) === await key(b);
}

const exists = (file) => stat(file).then(() => true, (err) => {
  if (err.code === 'ENOENT') return false;
  throw err;
});

async function replaceCommand([input, output], values, log) {
  const pairs = [];
  for (const [kind, make] of [['url', urlPairs], ['path', pathPairs]]) {
    const from = values[`from-${kind}`];
    const to = values[`to-${kind}`];
    if ((from === undefined) !== (to === undefined)) throw new UsageError(`--from-${kind} and --to-${kind} go together`);
    if (from !== undefined) pairs.push(...make(from, to));
  }
  for (const item of values.replace ?? []) {
    const at = item.indexOf('=');
    if (at < 1) throw new UsageError(`--replace needs OLD=NEW, got: ${item}`);
    pairs.push(literalPair(item.slice(0, at), item.slice(at + 1)));
  }
  if (!pairs.length) throw new UsageError('Nothing to replace: give --from-url and --to-url, --from-path and --to-path, or --replace');
  if (await sameFile(input, output)) throw new Error('The output must be a different file from the input');
  if (!values.force && await exists(output)) throw new Error(`${output} already exists. Add --force to overwrite it`);
  const replacer = createReplacer(pairs);
  await mkdir(dirname(resolve(output)), { recursive: true });
  const report = await processDump(input, output, { replacer, includeGuid: values['include-guid'] });
  for (const line of replaceSummary(report, replacer.stats)) log(line);
  log(`Written: ${output}`);
}

async function checkCommand(config, name, log) {
  const connection = connect(getSite(config, name));
  let failed = 0;
  const step = async (title, action) => {
    try {
      log(`ok    ${title}: ${await action()}`);
    } catch (err) {
      failed++;
      log(`FAIL  ${title}: ${err.message}`);
    }
  };
  if (connection.site.ssh) await step('host programs', () => connection.hostTools());
  await step('export program', () => connection.dumpProgram());
  await step('database server', () => connection.version());
  await step('database tables', async () => `${(await connection.tables()).length}`);
  await step('wp-content', async () => {
    if (!await connection.hasWordPressFolder()) throw new Error('folder not found');
    const n = (await connection.listFiles()).length;
    return `${n} file${n === 1 ? '' : 's'}`;
  });
  if (failed) throw new Error(`${failed} check(s) failed for "${name}"`);
}

export async function main(argv = process.argv.slice(2), out = console) {
  const log = (line) => out.log(line);
  try {
    const { command, args, values } = parse(argv);
    if (values.help) {
      log(HELP);
      return 0;
    }
    if (values.version) {
      log(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
      return 0;
    }
    const configFile = values.config ?? CONFIG_FILE;
    const parts = { db: !values['files-only'], files: !values['db-only'] };

    if (command === 'init') {
      if (await exists(configFile)) throw new Error(`${configFile} already exists. It was not changed`);
      await writeFile(configFile, `${JSON.stringify(EXAMPLE_CONFIG, null, 2)}\n`, { flag: 'wx' });
      log(`Wrote ${configFile}. Edit it to match your sites.`);
      return 0;
    }
    if (command === 'replace') {
      await replaceCommand(args, values, log);
      return 0;
    }

    const config = await loadConfig(configFile);
    if (command === 'check') await checkCommand(config, args[0], log);
    if (command === 'backup') {
      const connection = connect(getSite(config, args[0]));
      const dir = join(config.backupDir, `${stamp()}-${args[0]}`);
      const manifest = await createBackup(connection, dir, parts);
      if (manifest.db) log(`Database: ${manifest.db.tables.length} tables.`);
      if (manifest.files) log(`Files: ${manifest.files.count} in wp-content.`);
      log(`Backup verified: ${dir}`);
    }
    if (command === 'migrate') {
      await migrate(config, args[0], args[1], {
        ...parts,
        overwrite: values.overwrite,
        includeGuid: values['include-guid'],
        compatCollation: values['compat-collation'],
        allowPrefixMismatch: values['allow-prefix-mismatch'],
        allowEmptyDestination: values['allow-empty-destination'],
        configFile: values.config,
        log,
      });
    }
    if (command === 'restore') {
      await restore(config, resolve(args[0]), args[1], {
        ...parts, overwrite: values.overwrite, noSafetyBackup: values['no-safety-backup'], confirm: values.confirm, log,
      });
    }
    return 0;
  } catch (err) {
    out.error(`Error: ${err.message}`);
    if (err instanceof UsageError) {
      out.error('Run "wp-migrate --help" for the list of commands.');
      return 2;
    }
    return 1;
  }
}
