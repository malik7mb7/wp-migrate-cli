import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { migrate, restore, sameTarget } from '../src/migrate.js';
import { makeSite, read, tempDir, write, writeConfig } from './helpers.mjs';

async function setup(t, { local = {}, live = {} } = {}) {
  const root = tempDir(t);
  const a = makeSite(root, 'local', local, {
    'wp-content/themes/shop/style.css': 'new style',
    'wp-content/uploads/2026/صورة.jpg': 'image',
    'wp-content/debug.log': 'noise',
  });
  const b = makeSite(root, 'live', { note: 'only on live', ...live }, {
    'wp-content/themes/shop/style.css': 'old style',
    'wp-content/uploads/keep.txt': 'keep',
  });
  const config = await loadConfig(writeConfig(root, { local: a, live: b }));
  const lines = [];
  return { root, a, b, config, lines, log: (l) => lines.push(l) };
}

const runs = (config) => (existsSync(config.backupDir) ? readdirSync(config.backupDir).filter((n) => n !== '.gitignore') : []);
const imported = (site) => (existsSync(join(site.db, 'calls.log')) ? readFileSync(join(site.db, 'calls.log'), 'utf8') : '').includes('--binary-mode');

test('without --overwrite nothing changes and no copies are left behind', async (t) => {
  const { a, b, config, lines, log } = await setup(t);
  const before = [a.dump(), b.dump()];
  const result = await migrate(config, 'local', 'live', { log });
  assert.equal(result.applied, false);
  assert.deepEqual([a.dump(), b.dump()], before);
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'old style');
  assert.equal(imported(b), false);
  assert.deepEqual(runs(config), []);
  assert.ok(lines.includes('Files: 2 files in wp-content.'), lines.join('\n'));
  assert.match(lines.at(-1), /^Dry run/);
});

test('with --overwrite: verified backup first, then files and database', async (t) => {
  const { a, b, config, lines, log } = await setup(t);
  const liveBefore = b.dump();
  const result = await migrate(config, 'local', 'live', { overwrite: true, log });
  assert.equal(result.applied, true);
  const order = lines.map((l) => /^(Backup verified|Writing files|Importing)/.exec(l)?.[1]).filter(Boolean);
  assert.deepEqual(order, ['Backup verified', 'Importing', 'Writing files'], 'the database first: the files stay untouched while it can still fail');

  const after = b.dump();
  assert.ok(after.includes("'siteurl','https://live.example'"));
  assert.ok(after.includes('https://live.example/about'));
  assert.ok(after.includes("'https://local.example/?p=1'"), 'guid kept');
  assert.ok(after.includes(`${b.path.replace(/\\/g, '/')}/wp-content/uploads`), 'folder rewritten');
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'new style');
  assert.equal(read(b.path, 'wp-content/uploads/2026/صورة.jpg'), 'image');
  assert.equal(read(b.path, 'wp-content/uploads/keep.txt'), 'keep');
  assert.ok(!existsSync(join(b.path, 'wp-content/debug.log')));
  assert.equal(read(a.path, 'wp-content/themes/shop/style.css'), 'new style');
  assert.ok(!imported(a), 'the source is only read');
  assert.ok(lines.includes('The destination database now has the address https://live.example'));

  assert.deepEqual(readdirSync(join(result.backup, '..')), ['.gitignore', 'destination-backup'], 'copies of the source are removed');
  assert.deepEqual(readdirSync(result.backup).sort(), ['.gitignore', 'db.sql.gz', 'files.tar.gz', 'manifest.json']);
  assert.equal(readFileSync(join(result.backup, '..', '.gitignore'), 'utf8'), '*\n');
  assert.ok(!existsSync(join(config.backupDir, '.gitignore')), 'nothing is written beside the folders it made');

  // Restore puts the database and the files back.
  await restore(config, result.backup, 'live', { overwrite: true, log });
  assert.equal(b.dump(), liveBefore);
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'old style');
  assert.equal(read(b.path, 'wp-content/uploads/2026/صورة.jpg'), 'image', 'restore deletes nothing');
});

test('--db-only and --files-only touch one half', async (t) => {
  const { b, config } = await setup(t);
  await migrate(config, 'local', 'live', { overwrite: true, files: false });
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'old style');
  const database = b.dump();
  await migrate(config, 'local', 'live', { overwrite: true, db: false });
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'new style');
  assert.equal(b.dump(), database);
});

test('an incomplete source export stops everything', async (t) => {
  const { a, b, config } = await setup(t);
  writeFileSync(join(a.db, 'cut-export'), '');
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true }), /not complete/);
  assert.equal(imported(b), false);
  assert.deepEqual(runs(config), []);
});

test('an unverifiable destination backup stops before anything is written', async (t) => {
  const { b, config } = await setup(t);
  writeFileSync(join(b.db, 'cut-export'), '');
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true }), /export of "live" is not complete/);
  assert.equal(imported(b), false);
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'old style');
});

test('a table missing from the export is noticed', async (t) => {
  const { a, b, config } = await setup(t);
  writeFileSync(join(a.db, 'extra-table'), 'wp_forgotten');
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true }), /lacks these tables: wp_forgotten/);
  assert.equal(imported(b), false);
});

test('a failed import says how to get back', async (t) => {
  const { b, config, log } = await setup(t);
  writeFileSync(join(b.db, 'fail-import'), '');
  const error = await migrate(config, 'local', 'live', { overwrite: true, log }).catch((e) => e);
  assert.match(error.message, /table is full/);
  assert.match(error.message, /wp-migrate restore ".*destination-backup" live --overwrite/);
  const [run] = runs(config);
  assert.ok(existsSync(join(config.backupDir, run, 'destination-backup', 'manifest.json')));
});

test('a different table prefix is refused unless allowed', async (t) => {
  const { b, config } = await setup(t, { live: { prefix: 'xyz_' } });
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true }), /Table prefix differs/);
  assert.equal(imported(b), false);
  await migrate(config, 'local', 'live', { overwrite: true, allowPrefixMismatch: true });
  assert.ok(imported(b));
});

test('collations the destination does not know are refused unless converted', async (t) => {
  const { b, config } = await setup(t, { local: { collation: 'utf8mb4_0900_ai_ci' } });
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true }), /--compat-collation/);
  assert.equal(imported(b), false);
  await migrate(config, 'local', 'live', { overwrite: true, compatCollation: true });
  assert.ok(b.dump().includes('utf8mb4_unicode_520_ci') && !b.dump().includes('0900'));
  writeFileSync(join(b.db, 'version'), '8.4.0');
  await migrate(config, 'local', 'live', {});
});

test('source and destination must differ', async (t) => {
  const { a, root } = await setup(t);
  const config = await loadConfig(writeConfig(root, { local: a, twin: a }));
  await assert.rejects(migrate(config, 'local', 'twin'), /same site/);
  await assert.rejects(migrate(config, 'local', 'local'), /same site/);
});

test('restore: a dry run by default, refuses a changed backup and the wrong site', async (t) => {
  const { b, config, log, lines } = await setup(t);
  const { backup } = await migrate(config, 'local', 'live', { overwrite: true });
  const database = b.dump();
  assert.equal((await restore(config, backup, 'live', { log })).applied, false);
  assert.equal(b.dump(), database);
  assert.match(lines.at(-1), /^Dry run/);
  await assert.rejects(restore(config, backup, 'local', { overwrite: true }), /belongs to "live"/);
  appendFileSync(join(backup, 'db.sql.gz'), 'x');
  await assert.rejects(restore(config, backup, 'live', { overwrite: true }), /does not match/);
  await assert.rejects(restore(config, join(backup, '..'), 'live'), /not a finished backup/);
  assert.equal(b.dump(), database);
});

test('restore backs up the current state before it changes anything', async (t) => {
  const { b, config, log } = await setup(t);
  const { backup } = await migrate(config, 'local', 'live', { overwrite: true });
  write(b.path, 'wp-content/themes/shop/style.css', 'edited after the migration');
  const result = await restore(config, backup, 'live', { overwrite: true, log });
  assert.ok(existsSync(join(result.backup, 'manifest.json')));
  await restore(config, result.backup, 'live', { overwrite: true });
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'edited after the migration');
});

test('the same database name on two different servers is not the same database', async (t) => {
  const { root, a, b } = await setup(t);
  const config = await loadConfig(writeConfig(root, { local: a, live: { ...b.config, database: a.config.database } }));
  await migrate(config, 'local', 'live', {});
});

test('a failed read-back after the import is only a warning', async (t) => {
  const { a, config, lines, log } = await setup(t);
  writeFileSync(join(a.db, 'dump.sql'), a.dump().replace("'siteurl',", "'siteurl_x',"));
  const result = await migrate(config, 'local', 'live', { overwrite: true, files: false, log });
  assert.equal(result.applied, true);
  assert.equal(lines.at(-1), 'Done.');
});

const untouched = (b, config) => {
  assert.equal(imported(b), false, 'nothing was imported');
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'old style', 'no file was written');
  assert.deepEqual(runs(config), [], 'no copies were left behind');
};

test('an older server of the same family is noticed before anything is written (MySQL 8 to 5.7, MariaDB 11.8 to 10.11)', async (t) => {
  const mysql = await setup(t, { local: { collation: 'utf8mb4_0900_ai_ci' } });
  writeFileSync(join(mysql.b.db, 'version'), '5.7.44');
  await assert.rejects(migrate(mysql.config, 'local', 'live', { overwrite: true }), /utf8mb4_0900_ai_ci.*--compat-collation/);
  untouched(mysql.b, mysql.config);
  await migrate(mysql.config, 'local', 'live', { overwrite: true, compatCollation: true, log: mysql.log });
  assert.ok(!mysql.b.dump().includes('0900') && mysql.b.dump().includes('utf8mb4_unicode_520_ci'));
  assert.ok(mysql.lines.some((l) => /utf8mb4_0900_ai_ci -> utf8mb4_unicode_520_ci/.test(l)), mysql.lines.join('\n'));

  const maria = await setup(t, { local: { collation: 'utf8mb4_uca1400_ai_ci' } });
  await assert.rejects(migrate(maria.config, 'local', 'live', { overwrite: true }), /utf8mb4_uca1400_ai_ci.*--compat-collation/);
  untouched(maria.b, maria.config);
  writeFileSync(join(maria.b.db, 'version'), '11.8.2-MariaDB');
  await migrate(maria.config, 'local', 'live', { overwrite: true });
  assert.ok(maria.b.dump().includes('utf8mb4_uca1400_ai_ci'), 'a server that knows it takes it as it is');
});

test('a collation, character set or engine that no older one can replace stops the run, whatever the flags', async (t) => {
  const { a, b, config } = await setup(t);
  writeFileSync(join(a.db, 'dump.sql'), a.dump().replace('COLLATE=utf8mb4_unicode_ci;\n\nLOCK', 'COLLATE=utf8mb4_mystery_ci;\n\nLOCK'));
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true, compatCollation: true }), /collation utf8mb4_mystery_ci.*Nothing was changed/);
  untouched(b, config);

  writeFileSync(join(a.db, 'dump.sql'), a.dump().replace('utf8mb4_mystery_ci', 'utf8mb4_unicode_ci').replace(/ENGINE=InnoDB/g, 'ENGINE=Aria'));
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true }), /storage engine aria/);
  untouched(b, config);

  writeFileSync(join(a.db, 'dump.sql'), a.dump().replace(/ENGINE=Aria/g, 'ENGINE=InnoDB'));
  writeFileSync(join(b.db, 'collations'), 'latin1_swedish_ci\nbinary\n');
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true }), /character set utf8mb4/);
  untouched(b, config);
});

test('utf8 and utf8mb3 are the same to the server check', async (t) => {
  const { a, b, config } = await setup(t);
  writeFileSync(join(a.db, 'dump.sql'), a.dump().replace('COLLATE=utf8mb4_unicode_ci;\n\nLOCK', 'COLLATE=utf8_general_ci;\n\nLOCK'));
  await migrate(config, 'local', 'live', { overwrite: true });
  assert.ok(imported(b));
});

test('a failed database import leaves the files alone, and the message says so', async (t) => {
  const { b, config } = await setup(t);
  writeFileSync(join(b.db, 'fail-import'), '');
  const error = await migrate(config, 'local', 'live', { overwrite: true }).catch((e) => e);
  assert.match(error.message, /The database import did not finish and the files were not touched/);
  assert.equal(read(b.path, 'wp-content/themes/shop/style.css'), 'old style');
});

test('the same site written in another way is the same site', () => {
  const ssh = { ssh: 'deploy@Live.Example.', path: '/home/deploy/public_html', database: 'a', mysql: ['mysql'], mysqldump: ['mysqldump'] };
  const other = (extra) => ({ ...ssh, database: 'b', ...extra });
  for (const extra of [{ ssh: 'live.example' }, { ssh: 'root@LIVE.example' }, { path: '/home/deploy/public_html/' }, { path: '/home/deploy/./public_html' },
    { path: '/home/deploy//public_html' }, { path: '/home/deploy/x/../public_html' }, { ssh: 'deploy@[live.example]', port: 22 }]) {
    assert.equal(sameTarget(ssh, other(extra)), true, JSON.stringify(extra));
  }
  // The same database reached in the same way, with another folder.
  assert.equal(sameTarget(ssh, { ...ssh, path: '/home/other' }), true);
  // Different machines, ports, folders, or ways to reach the database.
  assert.equal(sameTarget(ssh, other({ ssh: 'deploy@other.example' })), false);
  assert.equal(sameTarget(ssh, other({ port: 2222 })), false);
  assert.equal(sameTarget(ssh, other({ path: '/home/deploy/public_html2' })), false);
  assert.equal(sameTarget(ssh, { ...ssh, path: '/home/other', defaultsFile: '/home/deploy/other.cnf' }), false);
  assert.equal(sameTarget(ssh, other({ ssh: undefined, path: ssh.path })), false);
  if (process.platform === 'win32') {
    const local = { path: 'C:\\xampp\\htdocs\\shop', database: 'a', mysql: ['mysql'], mysqldump: ['mysqldump'] };
    assert.equal(sameTarget(local, { ...local, database: 'b', path: 'c:\\XAMPP\\htdocs\\.\\shop\\' }), true);
  }
});

test('a symbolic link to the source folder is the same site, found by asking the machine', async (t) => {
  const { root, a, config: base } = await setup(t);
  const link = join(root, 'link-to-local');
  try {
    symlinkSync(a.path, link, 'junction');
  } catch {
    t.skip('this system does not allow links');
    return;
  }
  const config = await loadConfig(writeConfig(root, { local: a, twin: { ...a.config, path: link, database: 'twin_wp' } }));
  assert.equal(sameTarget(config.sites.get('local'), config.sites.get('twin')), false, 'the configuration alone does not show it');
  await assert.rejects(migrate(config, 'local', 'twin', {}), /same folder/);
  assert.deepEqual(runs(base), []);
});

test('restore: the current state is saved first, and a state that cannot be saved needs --no-safety-backup and --confirm', async (t) => {
  const { b, config, log, lines } = await setup(t);
  const { backup } = await migrate(config, 'local', 'live', { overwrite: true });
  const afterMigration = b.dump();
  writeFileSync(join(b.db, 'cut-export'), ''); // the site is now so broken that its export cannot be completed
  const files = () => read(b.path, 'wp-content/themes/shop/style.css');

  const stuck = await restore(config, backup, 'live', { overwrite: true, log }).catch((e) => e);
  assert.match(stuck.message, /could not be saved first/);
  assert.match(stuck.message, /Nothing was changed.*--no-safety-backup --confirm live/s);
  assert.equal(b.dump(), afterMigration);
  assert.equal(files(), 'new style');

  await assert.rejects(restore(config, backup, 'live', { overwrite: true, noSafetyBackup: true }), /--confirm live/);
  await assert.rejects(restore(config, backup, 'live', { overwrite: true, noSafetyBackup: true, confirm: 'local' }), /--confirm live/);
  assert.equal(b.dump(), afterMigration);

  const result = await restore(config, backup, 'live', { overwrite: true, noSafetyBackup: true, confirm: 'live', log });
  assert.equal(result.applied, true);
  assert.equal(result.backup, null);
  assert.notEqual(b.dump(), afterMigration);
  assert.equal(files(), 'old style');
  assert.ok(lines.some((l) => /current state of "live" is not saved/.test(l)));
  assert.ok(!readdirSync(config.backupDir).some((n) => n.endsWith('-live-before-restore')), 'no safety backup was made');
});

test('the backup records what the site was, and a restore warns when the setup has changed', async (t) => {
  const { root, a, b, config } = await setup(t);
  const { backup } = await migrate(config, 'local', 'live', { overwrite: true });
  const manifest = JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.origin, { database: 'live_wp', url: 'https://live.example', path: b.path });

  const same = [];
  await restore(config, backup, 'live', { log: (l) => same.push(l) });
  assert.ok(!same.some((l) => l.startsWith('Warning')), same.join('\n'));

  const changed = await loadConfig(writeConfig(root, {
    local: a, live: { ...b.config, database: 'live_wp2', url: 'https://other.example', path: join(root, 'moved') },
  }));
  const lines = [];
  const result = await restore(changed, backup, 'live', { log: (l) => lines.push(l) });
  assert.equal(result.applied, false);
  for (const key of ['database', 'url', 'path']) assert.ok(lines.some((l) => l.startsWith('Warning') && l.includes(`the ${key} of "live"`)), `${key}: ${lines.join('\n')}`);
});

test('a destination database without WordPress tables is refused unless that is allowed', async (t) => {
  const { b, config } = await setup(t);
  writeFileSync(join(b.db, 'dump.sql'), 'DROP TABLE IF EXISTS `other`;\nCREATE TABLE `other` (`id` int) ENGINE=InnoDB;\n\n-- Dump completed on 2026-12-11 10:00:00\n');
  await assert.rejects(migrate(config, 'local', 'live', { overwrite: true }), /holds no WordPress tables.*--allow-empty-destination/s);
  await assert.rejects(migrate(config, 'local', 'live', {}), /holds no WordPress tables/, 'a dry run says so too');
  assert.equal(imported(b), false);
  const result = await migrate(config, 'local', 'live', { overwrite: true, allowEmptyDestination: true });
  assert.equal(result.applied, true);
  assert.ok(b.dump().includes("'siteurl','https://live.example'"));
});

test('Ctrl+C removes the copies of the source and the half-made backup, and takes its handler away', async (t) => {
  const { config, lines } = await setup(t);
  const listeners = process.listenerCount('SIGINT');
  const exits = [];
  let work;
  let during;
  let after;
  const log = (line) => {
    lines.push(line);
    if (line.startsWith('Backing up "live"')) {
      work = join(config.backupDir, readdirSync(config.backupDir)[0]);
      during = ['source.sql.gz', 'rewritten.sql.gz', 'source-files.tar.gz'].map((n) => existsSync(join(work, n)));
      process.emit('SIGINT');
      after = existsSync(work);
    }
  };
  await migrate(config, 'local', 'live', { overwrite: true, log, deps: { exit: (code) => exits.push(code) } }).catch(() => {});
  assert.deepEqual(during, [true, true, true], 'the copies existed when the interrupt came');
  assert.equal(exits[0], 130);
  assert.equal(after, false, 'everything the run had made was removed at once');
  assert.equal(process.listenerCount('SIGINT'), listeners);
});

test('Ctrl+C during a backup leaves no folder that could be mistaken for one', async (t) => {
  const { config } = await setup(t);
  const { backup } = await migrate(config, 'local', 'live', { overwrite: true });
  const listeners = process.listenerCount('SIGTERM');
  const exits = [];
  let folder;
  let existed;
  let after;
  let fired = false;
  const spawn = (command, args, options) => {
    if (!fired && args.includes('mysqldump')) {
      fired = true;
      folder = join(config.backupDir, readdirSync(config.backupDir).find((n) => n.endsWith('-live-before-restore')));
      existed = existsSync(folder);
      process.emit('SIGTERM');
      after = existsSync(folder);
    }
    return nodeSpawn(command, args, options);
  };
  await restore(config, backup, 'live', { overwrite: true, deps: { spawn, exit: (code) => exits.push(code) } }).catch(() => {});
  assert.equal(existed, true);
  assert.equal(after, false);
  assert.equal(exits[0], 143);
  assert.equal(process.listenerCount('SIGTERM'), listeners);
  assert.ok(!existsSync(folder), 'and nothing is left when the run ends either');
});

test('restore takes MariaDB\'s sandbox line out of a backup before it is read by the server', async (t) => {
  const { b, config } = await setup(t);
  const original = b.dump();
  writeFileSync(join(b.db, 'dump.sql'), `/*M!999999\\- enable the sandbox mode */ \n${original}`);
  const { backup } = await migrate(config, 'local', 'live', { overwrite: true });
  assert.ok(gunzipSync(readFileSync(join(backup, 'db.sql.gz'))).toString().includes('enable the sandbox mode'), 'the backup keeps the dump as it was');
  await restore(config, backup, 'live', { overwrite: true });
  assert.ok(!b.dump().includes('sandbox'), 'the server never sees it');
  assert.ok(b.dump().startsWith('-- MariaDB dump'));
  assert.equal(b.dump(), original);
});
