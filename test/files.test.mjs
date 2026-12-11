import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import { archiveMode, inspectArchive, isExcluded, localFiles, packLocal, safeName, unpackLocal, windowsProblem } from '../src/files.js';
import { readTar, writeTar } from '../src/tar.js';
import { checkWindowsNames } from '../src/migrate.js';
import { hasGnuShell, posixPath, read, tempDir, write } from './helpers.mjs';

const LONG = `wp-content/uploads/${'a-very-long-folder-name/'.repeat(6)}صورة القهوة ☕.jpg`;

async function makeTar(entries) {
  const parts = [];
  const list = entries.map((e) => ({ mode: 0o644, mtime: 0, size: Buffer.byteLength(e.content ?? ''), ...e, content: [Buffer.from(e.content ?? '')] }));
  for await (const part of writeTar(list)) parts.push(part);
  return Buffer.concat(parts);
}

async function listTar(buffer) {
  const out = [];
  for await (const e of readTar(Readable.from([buffer]))) {
    const chunks = [];
    for await (const c of e.content) chunks.push(c);
    out.push({ name: e.name, type: e.type, mode: e.mode, text: Buffer.concat(chunks).toString() });
  }
  return out;
}

test('tar: writing and reading back long and Arabic names', async () => {
  const tar = await makeTar([{ name: LONG, content: 'x'.repeat(1000) }, { name: 'wp-content/empty', content: '' }]);
  assert.deepEqual((await listTar(tar)).map((e) => [e.name, e.text.length]), [[LONG, 1000], ['wp-content/empty', 0]]);
});

test('tar: a cut off or damaged archive is refused', async () => {
  const tar = await makeTar([{ name: 'wp-content/a', content: 'hello' }]);
  await assert.rejects(listTar(tar.subarray(0, 700)), /cut off/);
  await assert.rejects(listTar(tar.subarray(0, tar.length - 1024)), /cut off/);
  const damaged = Buffer.from(tar);
  damaged[0] ^= 1;
  await assert.rejects(listTar(damaged), /damaged/);
});

test('tar: a file that changes size while it is read is refused', async () => {
  await assert.rejects(async () => {
    for await (const part of writeTar([{ name: 'a', size: 10, mode: 0o644, mtime: 0, content: [Buffer.from('abc')] }])) void part;
  }, /changed/);
});

test('names that leave wp-content are refused', () => {
  assert.equal(safeName('./wp-content/a.txt'), 'wp-content/a.txt');
  for (const bad of ['../x', '/etc/passwd', 'wp-content/../wp-config.php', 'wp-content//a', 'C:/x', 'wp-content\\..\\x', 'wp-includes/a']) {
    assert.throws(() => safeName(bad), /Unsafe/, bad);
  }
});

test('an archive with a path escape writes nothing outside', async (t) => {
  const dir = tempDir(t);
  const archive = join(dir, 'a.tar.gz');
  writeFileSync(archive, gzipSync(await makeTar([{ name: 'wp-content/../../evil.txt', content: 'x' }])));
  await assert.rejects(inspectArchive(archive), /Unsafe/);
  await assert.rejects(unpackLocal(archive, join(dir, 'site')), /Unsafe/);
  assert.ok(!existsSync(join(dir, 'evil.txt')));
});

test('what is left out of copies and backups', () => {
  for (const name of ['cache/page.html', 'upgrade/x', 'updraft/b.zip', 'debug.log', 'plugins/p/error.LOG', '.env', 'uploads/.env.local',
    'plugins/p/.git/config', 'object-cache.php', 'db.php', 'dump.sql', 'uploads/2026/site.sql.gz', 'uploads/wp-config.php.bak']) {
    assert.equal(isExcluded(`wp-content/${name}`), true, name);
  }
  for (const name of ['uploads/a.jpg', 'plugins/p/schema.sql', 'plugins/p/db.php', 'themes/t/cache/x.php', 'index.php']) {
    assert.equal(isExcluded(`wp-content/${name}`), false, name);
  }
});

test('names Windows cannot store are reported before writing', () => {
  for (const name of ['wp-content/a:b', 'wp-content/x.', 'wp-content/CON.txt', 'wp-content/q?']) assert.ok(windowsProblem(name), name);
  assert.equal(windowsProblem(LONG), null);
  assert.throws(() => checkWindowsNames(['wp-content/A.jpg', 'wp-content/a.jpg']), /letter case/);
});

test('pack and unpack a real folder, overwriting and deleting nothing', async (t) => {
  const dir = tempDir(t);
  const from = join(dir, 'from');
  const to = join(dir, 'to');
  write(from, LONG, 'photo');
  write(from, 'wp-content/themes/t/style.css', 'body{}');
  write(from, 'wp-content/cache/skip.html');
  write(from, 'wp-config.php', 'never copied');
  write(to, 'wp-content/themes/t/style.css', 'old');
  write(to, 'wp-content/uploads/only-here.txt', 'stays');
  const archive = join(dir, 'a.tar.gz');
  await packLocal(from, archive);
  assert.deepEqual([...(await inspectArchive(archive)).names].sort(), ['wp-content/themes/t/style.css', LONG].sort());
  await unpackLocal(archive, to);
  assert.equal(read(to, LONG), 'photo');
  assert.equal(read(to, 'wp-content/themes/t/style.css'), 'body{}');
  assert.equal(read(to, 'wp-content/uploads/only-here.txt'), 'stays');
  assert.ok(!existsSync(join(to, 'wp-config.php')) && !existsSync(join(to, 'wp-content/cache')));
});

test('GNU tar reads our archives and we read GNU tar archives', { skip: !hasGnuShell() }, async (t) => {
  const dir = tempDir(t);
  write(dir, `in/${LONG}`, 'photo');
  const sh = (command) => execFileSync('sh', ['-c', `PATH=/usr/bin:/bin:$PATH; ${command}`]);
  const theirs = join(dir, 'theirs.tar');
  sh(`cd '${posixPath(join(dir, 'in'))}' && tar --format=gnu -cf '${posixPath(theirs)}' wp-content`);
  const files = (await listTar(readFileSync(theirs))).filter((e) => e.type === 'file');
  assert.deepEqual(files.map((e) => [e.name, e.text]), [[LONG, 'photo']]);

  const ours = join(dir, 'ours.tar.gz');
  await packLocal(join(dir, 'in'), ours);
  writeFileSync(join(dir, 'ours.tar'), gunzipSync(readFileSync(ours)));
  write(dir, 'out/.keep');
  sh(`cd '${posixPath(join(dir, 'out'))}' && tar -xf '${posixPath(join(dir, 'ours.tar'))}'`);
  assert.equal(read(join(dir, 'out'), LONG), 'photo');
});

test('file rules apply to files only; folders are left out by name alone', async (t) => {
  for (const name of ['uploads/old.log', 'uploads/.env', 'uploads/.env.local', 'wp-config.php', 'wp-config.php.bak', 'wp-config.php~', 'db.php']) {
    assert.equal(isExcluded(`wp-content/${name}`), true, name);
    assert.equal(isExcluded(`wp-content/${name}`, true), false, `${name} as a folder`);
  }
  for (const name of ['plugins/wp-config-file-editor/wp-config-file-editor.php', 'wp-config-sample-helper.php', 'plugins/p/wp-config-helper.php']) {
    assert.equal(isExcluded(`wp-content/${name}`), false, name);
  }
  assert.equal(isExcluded('wp-content/cache', true), true);
  assert.equal(isExcluded('wp-content/plugins/p/.git', true), true);

  const root = tempDir(t);
  for (const name of ['uploads/old.log/readme.txt', 'uploads/old.log/x.log', 'uploads/.env/notes.txt', 'plugins/wp-config-file-editor.php',
    'wp-config.php', 'debug.log', 'plugins/p/.git/config']) write(root, `wp-content/${name}`);
  const names = [];
  for await (const f of localFiles(root)) names.push(f.name);
  assert.deepEqual(names.sort(), ['wp-content/plugins/wp-config-file-editor.php', 'wp-content/uploads/.env/notes.txt', 'wp-content/uploads/old.log/readme.txt']);
});

test('a local archive keeps file permissions on Linux and macOS, and uses 0644 on Windows', async (t) => {
  const dir = tempDir(t);
  chmodSync(write(dir, 'wp-content/private.txt', 'secret'), 0o600);
  chmodSync(write(dir, 'wp-content/run.sh', 'echo'), 0o755);
  const archive = join(dir, 'a.tar.gz');
  await packLocal(dir, archive);
  const modes = Object.fromEntries((await listTar(gunzipSync(readFileSync(archive)))).map((e) => [e.name, e.mode]));
  const posix = process.platform !== 'win32';
  assert.deepEqual(modes, { 'wp-content/private.txt': posix ? 0o600 : 0o644, 'wp-content/run.sh': posix ? 0o755 : 0o644 });
});

test('the archive mode of a local file: its permission bits on Linux and macOS, 0644 on Windows', () => {
  assert.equal(archiveMode(0o100600, 'linux'), 0o600);
  assert.equal(archiveMode(0o100755, 'darwin'), 0o755);
  assert.equal(archiveMode(0o104755, 'linux'), 0o755, 'setuid and similar bits are dropped');
  assert.equal(archiveMode(0o100666, 'win32'), 0o644);
});
