// A backup counts only after it was read back and compared with the site. The manifest is written last.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { processDump } from './dump.js';
import { inspectArchive } from './files.js';

export const DB_FILE = 'db.sql.gz';
export const FILES_FILE = 'files.tar.gz';
const MANIFEST = 'manifest.json';

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** A new folder for dumps and backups, with a .gitignore inside so that none of it gets committed. */
export async function privateFolder(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  return dir;
}

/**
 * Run `cleanup` when the user stops the program with Ctrl+C (or it is asked to stop), then leave.
 * Returns a function that takes the handler away again.
 */
export function onInterrupt(cleanup, exit = (code) => process.exit(code)) {
  const handlers = ['SIGINT', 'SIGTERM'].map((signal) => [signal, () => {
    try {
      cleanup();
    } finally {
      exit(signal === 'SIGINT' ? 130 : 143);
    }
  }]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
}

export function stamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.(\d+)Z$/, '$1');
}

/** Expected files that the archive does not hold. */
export function missingFiles(expected, archive) {
  const links = new Set(archive.links);
  return expected.filter((n) => !archive.names.has(n) && !links.has(n));
}

export async function dumpAndVerify(connection, file) {
  const { name } = connection.site;
  const expected = await connection.tables();
  await connection.dumpDatabase(file);
  const report = await processDump(file, null);
  if (!report.complete) throw new Error(`The export of "${name}" is not complete: the end marker is missing`);
  const missing = expected.filter((t) => !report.tables.get(t)?.created);
  if (missing.length) throw new Error(`The export of "${name}" lacks these tables: ${missing.join(', ')}`);
  return report;
}

export async function archiveAndVerify(connection, file) {
  const { name } = connection.site;
  const expected = await connection.listFiles();
  await connection.saveArchive(file);
  const archive = await inspectArchive(file);
  const missing = missingFiles(expected, archive);
  if (missing.length) {
    throw new Error(`The file archive of "${name}" lacks ${missing.length} file(s), for example ${missing[0]}`);
  }
  if (archive.links.length) throw new Error(`The file archive of "${name}" holds a link that cannot be copied: ${archive.links[0]}`);
  return archive;
}

export async function createBackup(connection, dir, { db = true, files = true, exit } = {}) {
  await privateFolder(dir);
  // A backup that was not finished is of no use, and must not look like one: stopping the program removes it.
  const release = onInterrupt(() => rmSync(dir, { recursive: true, force: true }), exit);
  try {
    const { name, database, url, path: sitePath } = connection.site;
    // origin: what the site was when this backup was made, so that a restore can notice a changed setup.
    const manifest = { tool: 'wp-migrate-cli', format: 1, site: name, created: new Date().toISOString(), origin: { database, url, path: sitePath } };
    if (db) {
      const path = join(dir, DB_FILE);
      const report = await dumpAndVerify(connection, path);
      manifest.db = { sha256: await sha256(path), tables: [...report.tables.keys()] };
    }
    if (files) {
      const path = join(dir, FILES_FILE);
      const archive = await archiveAndVerify(connection, path);
      manifest.files = { sha256: await sha256(path), count: archive.names.size };
    }
    await writeFile(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    return manifest;
  } catch (err) {
    rmSync(dir, { recursive: true, force: true }); // a backup that failed is not left behind half made
    throw err;
  } finally {
    release();
  }
}

/** Read a backup folder again and make sure nothing changed since it was made. */
export async function verifyBackup(dir) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(dir, MANIFEST), 'utf8'));
  } catch {
    throw new Error(`${dir} is not a finished backup: ${MANIFEST} is missing or damaged`);
  }
  if (manifest.tool !== 'wp-migrate-cli' || manifest.format !== 1) throw new Error('This backup was not made by this version');
  const check = async (name, expected) => {
    const path = join(dir, name);
    if (await sha256(path) !== expected) throw new Error(`${name} does not match the backup record. Do not use this backup`);
    return path;
  };
  if (manifest.db) {
    const report = await processDump(await check(DB_FILE, manifest.db.sha256), null);
    if (!report.complete) throw new Error('The database file in the backup is not complete');
  }
  if (manifest.files) await inspectArchive(await check(FILES_FILE, manifest.files.sha256));
  return manifest;
}
