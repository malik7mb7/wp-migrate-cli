import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli.js';
import { makeDump, makeSite, tempDir, writeConfig } from './helpers.mjs';

async function cli(args) {
  const out = [];
  const err = [];
  const code = await main(args, { log: (l) => out.push(l), error: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('help, version and usage errors', async () => {
  assert.equal((await cli(['--help'])).code, 0);
  assert.match((await cli(['--version'])).out, /^\d+\.\d+\.\d+$/);
  for (const args of [[], ['nope'], ['migrate', 'a'], ['backup', 'a', '--overwrite'], ['--bogus'], ['constructor'],
    ['backup', 'a', '--db-only', '--files-only'], ['replace', 'a', 'b'], ['replace', 'a', 'b', '--from-url', 'http://a.test']]) {
    assert.equal((await cli(args)).code, 2, args.join(' '));
  }
});

test('init writes an example once', async (t) => {
  const file = join(tempDir(t), 'wp-migrate.json');
  assert.equal((await cli(['init', '--config', file])).code, 0);
  assert.ok(!/pass/i.test(readFileSync(file, 'utf8')));
  assert.equal((await cli(['init', '--config', file])).code, 1);
});

test('replace: writes a new file and never overwrites by accident', async (t) => {
  const dir = tempDir(t);
  const input = join(dir, 'in.sql');
  const output = join(dir, 'out.sql');
  writeFileSync(input, makeDump());
  const args = ['replace', input, output, '--from-url', 'http://localhost/shop', '--to-url', 'https://shop.example', '--replace', 'متجر=محل'];
  const first = await cli(args);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /Database: 2 tables, 5 rows\./);
  assert.ok(readFileSync(output, 'utf8').includes('محل القهوة'));
  assert.equal((await cli(args)).code, 1);
  assert.equal((await cli([...args, '--force'])).code, 0);
  assert.equal((await cli(['replace', input, input, '--replace', 'a=b', '--force'])).code, 1);
  assert.equal(readFileSync(input, 'utf8'), makeDump());
});

test('check, backup, migrate and restore through the command line', async (t) => {
  const root = tempDir(t);
  const a = makeSite(root, 'local', {}, { 'wp-content/a.txt': 'a' });
  const b = makeSite(root, 'live', {}, { 'wp-content/b.txt': 'b' });
  const config = ['--config', writeConfig(root, { local: a, live: b })];

  const check = await cli(['check', 'local', ...config]);
  assert.equal(check.code, 0, check.err);
  assert.match(check.out, /ok {4}database server: 10\.11\.6-MariaDB/);

  const backup = await cli(['backup', 'live', ...config]);
  assert.equal(backup.code, 0, backup.err);
  const folder = /Backup verified: (.*)/.exec(backup.out)[1];
  assert.ok(existsSync(join(folder, 'manifest.json')));

  assert.match((await cli(['migrate', 'local', 'live', ...config])).out, /Dry run/);
  assert.ok(!existsSync(join(b.path, 'wp-content/a.txt')));
  assert.equal((await cli(['migrate', 'local', 'live', '--overwrite', ...config])).code, 0);
  assert.ok(existsSync(join(b.path, 'wp-content/a.txt')));
  assert.match((await cli(['restore', folder, 'live', ...config])).out, /Dry run/);
  assert.equal((await cli(['restore', folder, 'live', '--overwrite', ...config])).code, 0);

  const missing = await cli(['check', 'nobody', ...config]);
  assert.equal(missing.code, 1);
});

test('nothing in the program logs contains database arguments that could hold a secret', async (t) => {
  const root = tempDir(t);
  const a = makeSite(root, 'local');
  a.config.defaultsFile = join(root, 'my.cnf');
  const config = ['--config', writeConfig(root, { local: a })];
  await cli(['backup', 'local', '--db-only', ...config]);
  const calls = readFileSync(join(a.db, 'calls.log'), 'utf8').trim().split('\n').map(JSON.parse);
  for (const [, first, ...rest] of calls.filter((c) => !c.includes('--version'))) {
    assert.match(first, /^--defaults-extra-file=/);
    assert.ok(![first, ...rest].some((w) => /^(-p|--password)/.test(w)));
  }
});

test('replace: the output may not be the input in another spelling', async (t) => {
  const dir = tempDir(t);
  const input = join(dir, 'in.sql');
  writeFileSync(input, makeDump());
  const args = (output) => ['replace', input, output, '--from-url', 'http://localhost/shop', '--to-url', 'https://shop.example', '--force'];
  const before = readFileSync(input, 'utf8');
  for (const output of [join(dir, '.', 'in.sql'), join(dir, 'sub', '..', 'in.sql'), ...(['win32', 'darwin'].includes(process.platform) ? [join(dir, 'IN.SQL')] : [])]) {
    const result = await cli(args(output));
    assert.equal(result.code, 1, output);
    assert.match(result.err, /different file/);
  }
  assert.equal(readFileSync(input, 'utf8'), before);
  const link = join(dir, 'link.sql');
  let linked = true;
  try {
    symlinkSync(input, link);
  } catch {
    linked = false; // creating links needs a privilege on some systems
  }
  if (linked) {
    assert.equal((await cli(args(link))).code, 1);
    assert.equal(readFileSync(input, 'utf8'), before);
  }
});

test('restore: --no-safety-backup needs --confirm with the site name, and the new options are in the help', async (t) => {
  const root = tempDir(t);
  const a = makeSite(root, 'local');
  const b = makeSite(root, 'live', { note: 'x' });
  const config = writeConfig(root, { local: a, live: b });
  const made = await cli(['migrate', 'local', 'live', '--overwrite', '--config', config]);
  assert.equal(made.code, 0, made.err);
  const backup = made.out.match(/Backup verified: (.*)$/m)[1];
  assert.equal((await cli(['restore', backup, 'live', '--no-safety-backup', '--overwrite', '--config', config])).code, 1);
  assert.equal((await cli(['restore', backup, 'live', '--confirm', 'live', '--overwrite', '--config', config])).code, 2);
  assert.equal((await cli(['restore', backup, 'live', '--no-safety-backup', '--confirm', 'live', '--overwrite', '--config', config])).code, 0);
  assert.equal((await cli(['migrate', 'local', 'live', '--no-safety-backup', '--config', config])).code, 2);
  const help = (await cli(['--help'])).out;
  for (const flag of ['--no-safety-backup', '--confirm', '--allow-empty-destination']) assert.ok(help.includes(flag), flag);
});

test('replace: a Windows path that was only partly rewritten is reported with its table and column', async (t) => {
  const dir = tempDir(t);
  const input = join(dir, 'in.sql');
  writeFileSync(input, makeDump({ note: 'C:\\xampp\\htdocs\\shop\\wp-content\\uploads\\new\\a.jpg' }));
  const result = await cli(['replace', input, join(dir, 'out.sql'), '--from-path', 'C:\\xampp\\htdocs\\shop', '--to-path', '/home/user/public_html']);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /Warning: wp_options\.option_value: a Windows path was only partly rewritten/);
  assert.ok(readFileSync(join(dir, 'out.sql'), 'utf8').includes('/home/user/public_html/wp-content/uploads\\\\new\\\\a.jpg'));
});
