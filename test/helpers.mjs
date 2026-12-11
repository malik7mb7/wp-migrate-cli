// Made-up sites and dumps for the tests.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const FAKE_DB = join(here, 'fakes', 'fake-db.mjs');
export const FAKE_SSH = join(here, 'fakes', 'fake-ssh.mjs');

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wpm-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export function write(root, name, content = name) {
  const path = join(root, ...name.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

export const read = (root, name) => readFileSync(join(root, ...name.split('/')), 'utf8');

/** PHP serialize() for plain data: strings, integers, booleans, null, arrays and plain objects as arrays. */
export function ser(value) {
  if (value === null) return 'N;';
  if (typeof value === 'boolean') return `b:${value ? 1 : 0};`;
  if (typeof value === 'number') return `i:${value};`;
  if (typeof value === 'string') return `s:${Buffer.byteLength(value)}:"${value}";`;
  const entries = Array.isArray(value) ? value.map((v, i) => [i, v]) : Object.entries(value);
  return `a:${entries.length}:{${entries.map(([k, v]) => ser(k) + ser(v)).join('')}}`;
}

const escapes = { '\0': '\\0', '\n': '\\n', '\r': '\\r', '\\': '\\\\', "'": "\\'", '"': '\\"', '\x1a': '\\Z' };
/** A string literal the way mysqldump writes it. */
export const lit = (s) => `'${s.replace(/[\0\n\r\\'"\x1a]/g, (c) => escapes[c])}'`;

/** A small dump in the shape mysqldump produces. */
export function makeDump({ url = 'http://localhost/shop', path = '/srv/shop', prefix = 'wp_', collation = 'utf8mb4_unicode_ci', note = '' } = {}) {
  const options = ser({ logo: `${url}/wp-content/uploads/logo.png`, title: 'متجر القهوة', dir: `${path}/wp-content/uploads` });
  return `-- MariaDB dump 10.19  Distrib 10.11.6-MariaDB
--
-- Host: localhost    Database: shop
-- ------------------------------------------------------

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET NAMES utf8mb4 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;

--
-- Table structure for table \`${prefix}options\`
--

DROP TABLE IF EXISTS \`${prefix}options\`;
CREATE TABLE \`${prefix}options\` (
  \`option_id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  \`option_name\` varchar(191) NOT NULL DEFAULT '',
  \`option_value\` longtext NOT NULL,
  PRIMARY KEY (\`option_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${collation};

LOCK TABLES \`${prefix}options\` WRITE;
INSERT INTO \`${prefix}options\` (\`option_id\`, \`option_name\`, \`option_value\`) VALUES (1,'siteurl',${lit(url)}),(2,'home',${lit(url)}),(3,'shop_settings',${lit(options)}),(4,'note',${lit(note)});
UNLOCK TABLES;

--
-- Table structure for table \`${prefix}posts\`
--

DROP TABLE IF EXISTS \`${prefix}posts\`;
CREATE TABLE \`${prefix}posts\` (
  \`ID\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  \`post_content\` longtext NOT NULL,
  \`guid\` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (\`ID\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${collation};

INSERT INTO \`${prefix}posts\` (\`ID\`, \`post_content\`, \`guid\`) VALUES (1,${lit(`<a href="${url}/about">من نحن</a>\nIt's ${url}/ here; (really)`)},${lit(`${url}/?p=1`)});

-- Dump completed on 2026-12-11 10:00:00
`;
}

/** A made-up site: wp-content on disk and a fake database. */
export function makeSite(root, name, dumpOptions = {}, files = {}) {
  const path = join(root, name, 'public');
  const db = join(root, name, 'db');
  mkdirSync(join(path, 'wp-content'), { recursive: true });
  mkdirSync(db, { recursive: true });
  for (const [file, content] of Object.entries(files)) write(path, file, content);
  const url = dumpOptions.url ?? `https://${name}.example`;
  writeFileSync(join(db, 'dump.sql'), makeDump({ path: path.replace(/\\/g, '/'), ...dumpOptions, url }));
  const config = {
    path,
    url,
    database: `${name}_wp`,
    mysql: [process.execPath, FAKE_DB, db, 'mysql'],
    mysqldump: [process.execPath, FAKE_DB, db, 'mysqldump'],
  };
  return { path, db, url, config, dump: () => readFileSync(join(db, 'dump.sql'), 'utf8') };
}

export function writeConfig(root, sites) {
  const file = join(root, 'wp-migrate.json');
  writeFileSync(file, JSON.stringify({ sites: Object.fromEntries(Object.entries(sites).map(([n, s]) => [n, s.config ?? s])) }, null, 2));
  return file;
}

/** Is there a POSIX shell with GNU tar here? */
export function hasGnuShell() {
  try {
    return execFileSync('sh', ['-c', 'PATH=/usr/bin:/bin:$PATH; tar --version'], { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().includes('GNU tar');
  } catch {
    return false;
  }
}

/** C:\a\b -> /c/a/b, which is what an SSH host path looks like. */
export const posixPath = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`);
