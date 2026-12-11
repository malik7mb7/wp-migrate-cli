// The wp-content folder: what is copied, which names are safe, and reading or writing it on this computer.

import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, realpath, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { readTar, writeTar } from './tar.js';

/** Folders directly inside wp-content that hold caches and old backups, not the site. */
export const SKIPPED_FOLDERS = [
  'cache', 'upgrade', 'upgrade-temp-backup', 'updraft', 'ai1wm-backups', 'backup', 'backups', 'backupbuddy_backups', 'wpo-cache',
];
const HOST_DROPINS = ['object-cache.php', 'advanced-cache.php', 'db.php'];

/**
 * Is this path (like wp-content/uploads/a.jpg) left out of every copy and backup?
 * Folders are only left out by name (the cache folders and .git). The other rules are about files:
 * a folder called archive.log is copied, and so is a plugin file called wp-config-file-editor.php.
 */
export function isExcluded(name, isDirectory = false) {
  const parts = name.toLowerCase().split('/').slice(1);
  if (!parts.length) return false;
  const base = parts[parts.length - 1];
  if (SKIPPED_FOLDERS.includes(parts[0])) return true;
  if (parts.includes('.git')) return true;
  if (isDirectory) return false;
  if (parts.length === 1 && HOST_DROPINS.includes(base)) return true;
  // The real configuration file and the copies editors leave beside it (wp-config.php.bak, wp-config.php~).
  if (base.endsWith('.log') || base === '.env' || base.startsWith('.env.') || base === 'wp-config.php' || /^wp-config\.php[.~]/.test(base)) return true;
  // Stray database dumps. Plugins ship their own .sql files, so only look where people drop them.
  return (parts.length === 1 || parts[0] === 'uploads') && /\.sql(\.gz|\.zip)?$/.test(base);
}

/** Return the clean form of an archive entry name, or throw when it could land outside wp-content. */
export function safeName(name) {
  const clean = name.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  const parts = clean.split('/');
  if (parts[0] !== 'wp-content' || clean.includes('\0') || clean.includes('\\')
    || parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`Unsafe file name in the archive: ${JSON.stringify(name)}`);
  }
  return clean;
}

/** Why Windows cannot store this name, or null. */
export function windowsProblem(name) {
  for (const part of name.split('/')) {
    // eslint-disable-next-line no-control-regex
    if (/[<>:"|?*\u0000-\u001f]/.test(part)) return 'has a character Windows does not allow';
    if (/[. ]$/.test(part)) return 'ends with a dot or a space';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(part)) return 'is a reserved name on Windows';
  }
  return null;
}

async function* walkFolder(dir, name, ancestors) {
  const real = await realpath(dir);
  if (ancestors.has(real)) return; // a link that points back up
  ancestors.add(real);
  for (const entry of (await readdir(dir)).sort()) {
    const path = join(dir, entry);
    const child = `${name}/${entry}`;
    let info;
    try {
      info = await stat(path);
    } catch (err) {
      if (err.code === 'ENOENT') continue; // a broken link
      throw err;
    }
    if (isExcluded(child, info.isDirectory())) continue;
    if (info.isDirectory()) yield* walkFolder(path, child, ancestors);
    else if (info.isFile()) yield { name: child, path, size: info.size, mode: info.mode, mtime: info.mtimeMs / 1000 };
  }
  ancestors.delete(real);
}

/** Every file that would be copied from <site>/wp-content. */
export function localFiles(sitePath) {
  return walkFolder(join(sitePath, 'wp-content'), 'wp-content', new Set());
}

/**
 * The permission bits a local file gets in an archive. Linux and macOS keep their own, so a private
 * 0600 file stays private on the host. Windows has no such bits, so its files are stored as 0644.
 */
export function archiveMode(mode, platform = process.platform) {
  return platform === 'win32' ? 0o644 : mode & 0o777;
}

export async function packLocal(sitePath, file) {
  async function* entries() {
    for await (const f of localFiles(sitePath)) {
      yield { name: f.name, size: f.size, mode: archiveMode(f.mode), mtime: f.mtime, content: createReadStream(f.path) };
    }
  }
  await pipeline(Readable.from(writeTar(entries()), { objectMode: false }), createGzip(), createWriteStream(file, { mode: 0o600 }));
}

/** The files of a .tar.gz archive that are to be copied, with safe names. Links are never recreated. */
export async function* archiveFiles(file, skippedLinks = []) {
  const input = createReadStream(file);
  const gunzip = createGunzip();
  input.on('error', (err) => gunzip.destroy(err));
  input.pipe(gunzip);
  try {
    for await (const entry of readTar(gunzip)) {
      if (entry.type === 'directory') continue;
      const name = safeName(entry.name);
      if (isExcluded(name)) continue;
      if (entry.type !== 'file') skippedLinks.push(name);
      else yield { ...entry, name };
    }
  } finally {
    input.destroy();
  }
}

/** Copy a tar stream, keeping only the files this tool copies. Nothing excluded is stored on this computer. */
export async function* filterTar(source) {
  async function* wanted() {
    for await (const entry of readTar(source)) {
      if (entry.type === 'directory') continue;
      const name = safeName(entry.name);
      if (isExcluded(name)) continue;
      if (entry.type !== 'file') throw new Error(`The archive holds a link that cannot be copied: ${name}`);
      yield { ...entry, name };
    }
  }
  yield* writeTar(wanted());
}

/** Read the whole archive once. Throws if it is damaged or unsafe. */
export async function inspectArchive(file) {
  const names = new Set();
  const links = [];
  let bytes = 0;
  for await (const entry of archiveFiles(file, links)) {
    names.add(entry.name);
    bytes += entry.size;
    for await (const chunk of entry.content) void chunk;
  }
  return { names, links, bytes };
}

/** Write the files of an archive into <sitePath>/wp-content, over what is there. Nothing is deleted. */
export async function unpackLocal(file, sitePath) {
  for await (const entry of archiveFiles(file)) {
    const parts = entry.name.split('/');
    const target = join(sitePath, ...parts);
    await mkdir(join(sitePath, ...parts.slice(0, -1)), { recursive: true });
    const part = `${target}.wpm-part`;
    try {
      await pipeline(entry.content, createWriteStream(part));
      await utimes(part, entry.mtime, entry.mtime);
      await rename(part, target);
    } catch (err) {
      await rm(part, { force: true });
      throw err;
    }
  }
}
