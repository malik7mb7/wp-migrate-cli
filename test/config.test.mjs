import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { EXAMPLE_CONFIG, getSite, parseConfig } from '../src/config.js';

const base = resolve('/work');
const site = { path: '/srv/site', url: 'https://a.example', database: 'db', ssh: 'user@host' };
const parse = (extra) => parseConfig(JSON.stringify({ sites: { a: { ...site, ...extra } } }), base);

test('defaults', () => {
  const s = getSite(parse({}), 'a');
  assert.deepEqual([s.mysql, s.mysqldump, s.sshCommand], [['mysql'], ['mysqldump'], ['ssh']]);
  assert.equal(parse({}).backupDir, resolve(base, 'wp-migrate-backups'));
});

test('the example written by init is accepted', () => {
  const live = JSON.stringify({ sites: { live: EXAMPLE_CONFIG.sites.live } });
  assert.doesNotThrow(() => parseConfig(live, base));
});

test('passwords are refused, and their value is never repeated', () => {
  for (const extra of [{ password: 'hunter2' }, { dbPass: 'hunter2' }, { sshKey: 'hunter2' }, { ssh: 'user:hunter2@host' },
    { url: 'https://user:hunter2@a.example' }]) {
    assert.throws(() => parse(extra), (e) => !e.message.includes('hunter2'), JSON.stringify(extra));
  }
  assert.throws(() => parseConfig('{"password":"hunter2",}', base), (e) => !e.message.includes('hunter2'));
});

test('values that could be read as options or shell tricks are refused', () => {
  for (const extra of [{ ssh: '-oProxyCommand=calc' }, { ssh: 'a b' }, { database: '--help' }, { database: 'a;b' }, { path: 'relative' },
    { path: '/a\nb' }, { port: 'x' }, { defaultsFile: '~/.my.cnf' }, { mysql: [] }, { url: 'file:///x' }, { nonsense: 1 }]) {
    assert.throws(() => parse(extra), undefined, JSON.stringify(extra));
  }
});

test('backups may not be put inside a local site', () => {
  const text = JSON.stringify({ backupDir: 'htdocs/backups', sites: { l: { path: resolve(base, 'htdocs'), url: 'http://l.test', database: 'l' } } });
  assert.throws(() => parseConfig(text, base), /backupDir/);
});

test('unknown site names are listed', () => {
  assert.throws(() => getSite(parse({}), 'zz'), /Known sites: a/);
});

test('a password word in the mysql or mysqldump command is refused, and its value is never repeated', () => {
  const bad = [['mysql', '-phunter2'], ['mysql', '-p'], ['mysql', '--password=hunter2'], ['mysql', '--pass=hunter2'], ['mysql', '-u', 'root', '-phunter2'],
    'mysql -phunter2', 'mysql --password hunter2'];
  for (const value of bad) {
    for (const key of ['mysql', 'mysqldump']) {
      assert.throws(() => parse({ [key]: value }), (e) => /option file/.test(e.message) && !e.message.includes('hunter2'), `${key} ${JSON.stringify(value)}`);
    }
  }
  assert.throws(() => parse({ sshCommand: ['sshpass', '-p', 'hunter2', 'ssh'] }), (e) => /sshpass/.test(e.message) && !e.message.includes('hunter2'));
  // -P is the port, and an option file is how a password is given.
  assert.doesNotThrow(() => parse({ mysql: ['mysql', '-P', '3307', '-u', 'root', '--protocol=tcp'], sshCommand: ['ssh', '-p', '2222'] }));
});
