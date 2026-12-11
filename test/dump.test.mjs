import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { chooseCollations, dropSandboxLine, processDump, wordpressLayout } from '../src/dump.js';
import { createReplacer, urlPairs } from '../src/replace.js';
import { makeDump, ser, lit, tempDir } from './helpers.mjs';

const replacer = () => createReplacer(urlPairs('http://localhost/shop', 'https://shop.example'));

async function rewrite(t, text, options = {}) {
  const dir = tempDir(t);
  const input = join(dir, 'in.sql');
  const output = join(dir, 'out.sql');
  writeFileSync(input, text);
  const report = await processDump(input, output, { replacer: replacer(), ...options });
  return { report, out: readFileSync(output, 'utf8') };
}

test('a whole dump: values rewritten, serialized lengths right, guid kept, everything else identical', async (t) => {
  const { report, out } = await rewrite(t, makeDump());
  const expected = makeDump({ url: 'https://shop.example' })
    .replace(lit('https://shop.example/?p=1'), lit('http://localhost/shop/?p=1'));
  assert.equal(out, expected);
  assert.equal(report.guidSkipped, 1);
  assert.equal(report.complete, true);
  assert.equal(report.issues.size, 0);
  assert.deepEqual([...report.tables].map(([name, t_]) => [name, t_.rows]), [['wp_options', 4], ['wp_posts', 1]]);
});

test('--include-guid rewrites the guid too', async (t) => {
  const { out } = await rewrite(t, makeDump(), { includeGuid: true });
  assert.equal(out, makeDump({ url: 'https://shop.example' }));
});

test('guid is found without column names in the INSERT, from CREATE TABLE', async (t) => {
  const text = makeDump().replace(' (`ID`, `post_content`, `guid`)', '');
  const { out } = await rewrite(t, text);
  assert.ok(out.includes(lit('http://localhost/shop/?p=1')));
});

test('a posts table whose columns cannot be known is refused', async (t) => {
  await assert.rejects(rewrite(t, `INSERT INTO wp_posts VALUES (1,'x');\n`), /guid/);
});

test('gzip in, gzip out, and a damaged gzip file fails without leaving a half file', async (t) => {
  const dir = tempDir(t);
  const input = join(dir, 'in.sql.gz');
  const output = join(dir, 'out.sql.gz');
  writeFileSync(input, gzipSync(makeDump()));
  await processDump(input, output, { replacer: replacer() });
  assert.ok(gunzipSync(readFileSync(output)).toString().includes('https://shop.example/about'));
  writeFileSync(input, gzipSync(makeDump()).subarray(0, 200));
  const other = join(dir, 'other.sql');
  await assert.rejects(processDump(input, other, { replacer: replacer() }));
  assert.ok(!existsSync(other) && !existsSync(`${other}.part`));
});

test('a dump without its end marker is reported as not complete', async (t) => {
  const { report } = await rewrite(t, makeDump().split('-- Dump completed')[0]);
  assert.equal(report.complete, false);
});

test('MariaDB sandbox line is removed', async (t) => {
  const { out } = await rewrite(t, `/*M!999999\\- enable the sandbox mode */ \n${makeDump()}`);
  assert.equal(out.split('\n')[0], '-- MariaDB dump 10.19  Distrib 10.11.6-MariaDB');
});

test('a UTF-8 byte order mark is removed and UTF-16 is refused', async (t) => {
  const { out } = await rewrite(t, `\uFEFF${makeDump()}`);
  assert.ok(out.startsWith('-- MariaDB'));
  await assert.rejects(rewrite(t, Buffer.from(`\uFEFF${makeDump()}`, 'utf16le')), /UTF-16/);
});

test('Windows line endings in the dump are kept and rows still rewritten', async (t) => {
  const { out, report } = await rewrite(t, makeDump().replace(/\n/g, '\r\n'));
  assert.equal(report.complete, true);
  assert.equal(report.guidSkipped, 1);
  assert.ok(out.includes('https://shop.example/about') && out.includes('\r\nLOCK TABLES'));
});

test('collations, character sets and engines are reported, and only the ones asked for are converted', async (t) => {
  const text = makeDump({ collation: 'utf8mb4_0900_ai_ci', note: 'utf8mb4_0900_ai_ci' });
  const plain = await rewrite(t, text);
  assert.deepEqual([...plain.report.collations], ['utf8mb4_0900_ai_ci']);
  assert.deepEqual([...plain.report.charsets].sort(), ['utf8mb4']);
  assert.deepEqual([...plain.report.engines], ['innodb']);
  assert.ok(plain.out.includes('COLLATE=utf8mb4_0900_ai_ci'));
  const converted = await rewrite(t, text, { convertCollations: new Map([['utf8mb4_0900_ai_ci', 'utf8mb4_unicode_520_ci']]) });
  assert.ok(converted.out.includes('COLLATE=utf8mb4_unicode_520_ci'));
  assert.ok(converted.out.includes("(4,'note','utf8mb4_0900_ai_ci')"), 'row data is not touched');
  const other = await rewrite(t, makeDump({ collation: 'utf8mb4_unicode_ci' }), { convertCollations: new Map([['utf8mb4_0900_ai_ci', 'x']]) });
  assert.ok(other.out.includes('COLLATE=utf8mb4_unicode_ci'));
});

test('a server that lists fewer collations gets older ones, or the dump is called unusable', () => {
  const mysql57 = new Set(['utf8mb4_unicode_520_ci', 'utf8mb4_general_ci', 'utf8mb4_bin', 'utf8mb3_general_ci', 'utf8mb3_bin']);
  const all = chooseCollations(['utf8mb4_0900_ai_ci', 'utf8mb4_0900_bin', 'utf8_general_ci', 'utf8mb4_uca1400_ai_ci', 'utf8mb4_mystery_ci'], mysql57);
  assert.deepEqual([...all.replace], [
    ['utf8mb4_0900_ai_ci', 'utf8mb4_unicode_520_ci'], ['utf8mb4_0900_bin', 'utf8mb4_bin'], ['utf8mb4_uca1400_ai_ci', 'utf8mb4_unicode_520_ci'],
  ]);
  assert.deepEqual(all.missing, ['utf8mb4_mystery_ci']);
  const ancient = chooseCollations(['utf8mb4_0900_ai_ci'], new Set(['utf8mb4_general_ci']));
  assert.deepEqual([...ancient.replace], [['utf8mb4_0900_ai_ci', 'utf8mb4_general_ci']]);
  assert.deepEqual(chooseCollations(['utf8mb4_0900_ai_ci'], new Set(['latin1_swedish_ci'])).missing, ['utf8mb4_0900_ai_ci']);
});

test('the sandbox line is dropped from a buffer', () => {
  const text = Buffer.from('/*M!999999\\- enable the sandbox mode */ \n-- dump\n');
  assert.equal(dropSandboxLine(text).toString(), '-- dump\n');
  assert.equal(dropSandboxLine(Buffer.from('-- dump\n')).toString(), '-- dump\n');
});

test('DEFINER is removed from triggers and views, not from rows', async (t) => {
  const text = `DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=\`root\`@\`localhost\`*/ /*!50003 TRIGGER x BEFORE INSERT ON a FOR EACH ROW SET @a=1 */;;
DELIMITER ;
/*!50013 DEFINER=\`root\`@\`%\` SQL SECURITY DEFINER */
;
INSERT INTO a (\`v\`) VALUES ('DEFINER=\`root\`@\`localhost\`');
`;
  const { out } = await rewrite(t, text, { stripDefiner: true });
  assert.equal(out.match(/root/g).length, 1);
});

test('the old address outside inserted rows is reported', async (t) => {
  const { report } = await rewrite(t, "CREATE VIEW v AS SELECT 'http://localhost/shop';\n");
  assert.deepEqual([...report.issues.keys()], ['outside-insert||']);
});

test('warnings name the table and column, never the value', async (t) => {
  const broken = ser(['http://localhost/shop']).replace('s:21', 's:99');
  const { report } = await rewrite(t, makeDump({ note: broken }));
  assert.deepEqual([...report.issues], [['broken-serialized|wp_options|option_value', 1]]);
});

test('WordPress layout: prefixes and multisite', () => {
  assert.deepEqual(wordpressLayout(['wp_options', 'wp_posts', 'other']), { prefixes: ['wp_'], multisite: false });
  assert.equal(wordpressLayout(['wp_options', 'wp_posts', 'wp_blogs', 'wp_site']).multisite, true);
});
