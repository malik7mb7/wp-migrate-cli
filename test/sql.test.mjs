import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StatementSplitter, describe, readString, rewriteValues, writeString } from '../src/sql.js';
import { makeDump } from './helpers.mjs';

function split(text, chunkSize = 1e9) {
  const splitter = new StatementSplitter();
  const input = Buffer.from(text);
  const out = [];
  for (let i = 0; i < input.length; i += chunkSize) out.push(...splitter.push(input.subarray(i, i + chunkSize)));
  out.push(...splitter.end());
  return out.map((b) => b.toString());
}

const TRICKY = `-- a comment; with 'a quote
# another; one
/* block ; ' */
SELECT 'a;b', "c;d", \`e;f\`, 'it''s', 'x\\';y';
/*!50003 SET @x = ';' */;
DELIMITER ;;
/*!50003 CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET @a = 1; SET @b = 2; END */;;
DELIMITER ;
SELECT 2;
-- the end
`;

test('splitting is lossless and the same for every chunk size', () => {
  for (const text of [TRICKY, makeDump()]) {
    const whole = split(text);
    assert.equal(whole.join(''), text);
    for (const size of [1, 2, 3, 7, 16, 41, 64]) assert.deepEqual(split(text, size), whole, `chunk size ${size}`);
  }
});

test('semicolons in strings, comments and trigger bodies do not split', () => {
  const code = split(TRICKY).map((s) => s.trim()).filter(Boolean);
  assert.equal(code.length, 7);
  assert.ok(code[0].includes("'x\\';y'"));
  assert.ok(code[3].includes('SET @a = 1; SET @b = 2;'));
});

test('a cut off dump is refused', () => {
  for (const text of ["INSERT INTO a VALUES (1,'abc", 'INSERT INTO a VALUES (1),', '/* open', 'SELECT 1']) {
    assert.throws(() => split(text), /cut off/, text);
  }
});

test('strings: every escape MySQL knows', () => {
  const read = (literal) => readString(Buffer.from(literal), 0).value.toString('latin1');
  assert.equal(read(`'\\0\\'\\"\\b\\n\\r\\t\\Z\\\\'`), '\0\'"\b\n\r\t\x1a\\');
  assert.equal(read(`'\\%\\_\\q'`), '\\%\\_q');
  assert.equal(read(`'it''s'`), "it's");
  assert.equal(read(`"say ""hi"""`), 'say "hi"');
});

test('strings: writing and reading back any bytes', () => {
  const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const written = writeString(all);
  assert.ok(!written.includes(10) && !written.includes(13) && !written.includes(0));
  assert.deepEqual(readString(written, 0), { value: all, end: written.length });
});

test('describe: inserts, tables and refused statements', () => {
  const d = (s) => describe(Buffer.from(s));
  assert.deepEqual(d('-- x\nINSERT IGNORE INTO `a``b` (`id`, `النص`) VALUES (1,2);').columns, ['id', 'النص']);
  assert.equal(d('INSERT INTO plain VALUES (1);').table, 'plain');
  assert.deepEqual(d('CREATE TABLE IF NOT EXISTS `t` (\n  `a` int,\n  `b` text,\n  KEY `a` (`a`)\n);').columns, ['a', 'b']);
  assert.throws(() => d('USE `other`;'), /one database/);
  assert.throws(() => d('/*!40000 DROP DATABASE IF EXISTS `x`*/;'), /one database/);
  assert.throws(() => d("SET sql_mode='NO_BACKSLASH_ESCAPES';"), /SQL mode/);
  assert.throws(() => d('/*!40101 SET NAMES gbk */;'), /character set/);
  assert.throws(() => d('INSERT INTO t SET a=1;'), /does not read/);
});

test('rewriteValues: columns, several rows, hex and binary values; the rest stays byte for byte', () => {
  const stmt = Buffer.from("INSERT INTO t VALUES (1,'a),(','x',_binary 'x',0x78,X'78',NULL),(2,'keep\\n','x',-1.5e3,0x00,'',b'1');");
  const seen = [];
  const out = rewriteValues(stmt, stmt.indexOf('VALUES') + 6, (value, column) => {
    seen.push(column);
    return value.toString() === 'x' ? Buffer.from('yy') : value;
  });
  assert.equal(out.rows, 2);
  assert.equal(out.stmt.toString(),
    "INSERT INTO t VALUES (1,'a),(','yy',_binary 'yy',0x7979,X'7979',NULL),(2,'keep\\n','yy',-1.5e3,0x00,'',b'1');");
  assert.deepEqual(seen.slice(0, 5), [1, 2, 3, 4, 5]);
});
