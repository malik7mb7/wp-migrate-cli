// wp-migrate.json: where the sites are. It never holds a password.

import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export const CONFIG_FILE = 'wp-migrate.json';

export const EXAMPLE_CONFIG = {
  backupDir: 'wp-migrate-backups',
  sites: {
    local: {
      path: 'C:/xampp/htdocs/shop',
      url: 'http://localhost/shop',
      database: 'shop',
      defaultsFile: 'C:/Users/me/mysql-shop.cnf',
    },
    live: {
      ssh: 'user@example.com',
      port: 22,
      path: '/home/user/public_html',
      url: 'https://example.com',
      database: 'user_wp',
    },
  },
};

const SITE_KEYS = ['ssh', 'port', 'sshCommand', 'path', 'url', 'database', 'defaultsFile', 'mysql', 'mysqldump'];
const SECRET_KEY = /pass|secret|token|key/i;

const fail = (message) => {
  throw new Error(message);
};

// -p, -psecret, --pass, --password=secret: a password would end up on the command line of a program.
const PASSWORD_WORD = /(?:^|\s)(?:-p|--pas)/;

function command(value, label, fallback, { database = false } = {}) {
  if (value === undefined) return [fallback];
  const list = Array.isArray(value) ? value : [value];
  if (!list.length || list.some((v) => typeof v !== 'string' || !v)) fail(`${label} must be a program name or a list of words`);
  if (database && list.some((w) => PASSWORD_WORD.test(w))) {
    fail(`${label} must not hold a password option. Put the password in a MySQL option file and use "defaultsFile"`);
  }
  if (list.some((w) => /(?:^|[\\/])sshpass(?:\.exe)?$/i.test(w))) fail(`${label} must not use sshpass. Use an SSH key`);
  return list;
}

function checkSite(name, raw, base) {
  const label = `Site "${name}"`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${label} must be an object`);
  for (const key of Object.keys(raw)) {
    if (SITE_KEYS.includes(key)) continue;
    if (SECRET_KEY.test(key)) {
      fail(`${label}: "${key}" is not allowed. Passwords do not belong here: use a MySQL option file (defaultsFile) and SSH keys`);
    }
    fail(`${label}: unknown setting "${key}"`);
  }
  for (const key of ['path', 'url', 'database']) {
    if (typeof raw[key] !== 'string' || !raw[key]) fail(`${label}: "${key}" is required`);
  }
  const { ssh, port, defaultsFile } = raw;
  if (ssh !== undefined) {
    if (typeof ssh !== 'string' || !/^[^-\s]\S*$/.test(ssh)) fail(`${label}: "ssh" must be user@host or a host name`);
    if (/^[^@]*:.*@/.test(ssh)) fail(`${label}: "ssh" must not contain a password. Use an SSH key`);
  }
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) fail(`${label}: bad "port"`);
  if (/[\r\n\0]/.test(raw.path) || !(ssh ? raw.path.startsWith('/') : isAbsolute(raw.path))) {
    fail(`${label}: "path" must be an absolute folder path`);
  }
  let url;
  try {
    url = new URL(raw.url);
  } catch {
    fail(`${label}: "url" is not a valid URL`);
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) fail(`${label}: "url" must be http(s) without a user name`);
  if (!/^[A-Za-z0-9_$][A-Za-z0-9_$-]*$/.test(raw.database)) fail(`${label}: "database" has characters that are not allowed`);
  if (defaultsFile !== undefined && !(typeof defaultsFile === 'string' && (ssh ? defaultsFile.startsWith('/') : isAbsolute(defaultsFile)))) {
    fail(`${label}: "defaultsFile" must be an absolute path to a MySQL option file`);
  }
  return {
    name,
    ssh,
    port,
    sshCommand: command(raw.sshCommand, `${label}: "sshCommand"`, 'ssh'),
    path: ssh ? raw.path.replace(/\/+$/, '') || '/' : resolve(base, raw.path),
    url: raw.url,
    database: raw.database,
    defaultsFile,
    mysql: command(raw.mysql, `${label}: "mysql"`, 'mysql', { database: true }),
    mysqldump: command(raw.mysqldump, `${label}: "mysqldump"`, 'mysqldump', { database: true }),
  };
}

const inside = (child, parent) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

export function parseConfig(text, base) {
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // The parser's own message quotes the file, which could repeat something private.
    fail(`${CONFIG_FILE} is not valid JSON`);
  }
  if (!raw || typeof raw.sites !== 'object' || !raw.sites) fail(`${CONFIG_FILE} needs a "sites" object`);
  const sites = new Map();
  for (const [name, site] of Object.entries(raw.sites)) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) fail(`Site name "${name}" may hold only letters, digits, - and _`);
    sites.set(name, checkSite(name, site, base));
  }
  const backupDir = resolve(base, typeof raw.backupDir === 'string' && raw.backupDir ? raw.backupDir : 'wp-migrate-backups');
  for (const site of sites.values()) {
    if (!site.ssh && inside(backupDir, site.path)) {
      fail(`"backupDir" is inside the folder of site "${site.name}". A web server could hand your database to anyone; move it out`);
    }
  }
  return { sites, backupDir };
}

export async function loadConfig(file = CONFIG_FILE) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    fail(err.code === 'ENOENT' ? `${file} not found. Run "wp-migrate init" to create it` : `Cannot read ${file}: ${err.code}`);
  }
  return parseConfig(text, dirname(resolve(file)));
}

export function getSite(config, name) {
  return config.sites.get(name) ?? fail(`No site called "${name}" in ${CONFIG_FILE}. Known sites: ${[...config.sites.keys()].join(', ')}`);
}
