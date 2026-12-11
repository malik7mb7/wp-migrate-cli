import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSerialized, MAX_DEPTH } from '../src/serialized.js';
import { createReplacer, urlPairs } from '../src/replace.js';
import { ser } from './helpers.mjs';

const OLD = 'http://old.test';
const NEW = 'https://a-much-longer-name.example';

function run(input, pairs = urlPairs(OLD, NEW)) {
  const replacer = createReplacer(pairs);
  const issues = new Set();
  const out = replacer.value(Buffer.from(input), issues).toString();
  return { out, issues: [...issues], stats: replacer.stats };
}

test('string lengths are byte lengths', () => {
  assert.equal(run(ser(`${OLD}/a`)).out, ser(`${NEW}/a`));
});

test('multibyte text keeps exact byte lengths', () => {
  const value = { title: 'متجر القهوة ☕ 😀', link: `${OLD}/صفحة` };
  const { out } = run(ser(value));
  assert.equal(out, ser({ title: 'متجر القهوة ☕ 😀', link: `${NEW}/صفحة` }));
  assert.match(out, new RegExp(`s:${Buffer.byteLength(`${NEW}/صفحة`)}:"`));
});

test('nested arrays and mixed scalar types', () => {
  const value = { a: { b: { c: [1, true, null, `${OLD}/x`, ''] } }, n: -5 };
  assert.equal(run(ser(value)).out, ser({ a: { b: { c: [1, true, null, `${NEW}/x`, ''] } }, n: -5 }));
});

test('serialized data inside serialized data, three levels', () => {
  const build = (u) => ser({ outer: ser({ middle: ser([`${u}/deep`]) }) });
  assert.equal(run(build(OLD)).out, build(NEW));
});

test('objects of any class, with private and protected properties, are rewritten without being created', () => {
  const body = (u) => {
    const s = (v) => `s:${Buffer.byteLength(v)}:"${v}";`;
    return `O:16:"Some\\Plugin\\Clas":3:{${s('url')}${s(u)}${s('\0*\0guard')}${s(`${u}/p`)}${s('\0Some\\Plugin\\Clas\0own')}${s(u)}}`;
  };
  assert.equal(run(body(OLD)).out, body(NEW));
});

test('floats, references, enums and special numbers are kept', () => {
  const before = `a:6:{i:0;d:0.5;i:1;d:-INF;i:2;E:8:"Suit:Ace";i:3;r:1;i:4;R:2;i:5;${ser(OLD)}}`;
  assert.equal(run(before).out, before.replace(ser(OLD), ser(NEW)));
});

test('a value that is itself a quote or a semicolon trap is read by length', () => {
  const tricky = `";s:3:"x`;
  assert.equal(run(ser([tricky, OLD])).issues.length, 0);
  assert.equal(run(ser([tricky, OLD])).out, ser([tricky, NEW]));
});

test('surrounding white space is kept', () => {
  assert.equal(run(`\n ${ser([OLD])} \n`).out, `\n ${ser([NEW])} \n`);
});

for (const [name, broken] of [
  ['wrong length', `a:1:{i:0;s:99:"${OLD}";}`],
  ['cut off', ser([OLD, 'x']).slice(0, -6)],
  ['wrong count', `a:2:{i:0;${ser(OLD)}}`],
  ['trailing bytes', `${ser([OLD])}junk`],
  ['unknown type inside', `a:1:{i:0;Z:1:"${OLD}";}`],
  ['absurd length', `s:999999999999999999:"${OLD}";`],
]) {
  test(`broken data is left untouched and reported: ${name}`, () => {
    const { out, issues } = run(broken);
    assert.equal(out, broken);
    assert.deepEqual(issues, ['broken-serialized']);
  });
}

test('a broken value nested inside a good one is left alone, the rest is rewritten', () => {
  const bad = `a:1:{i:0;s:1:"${OLD}";}`;
  const { out, issues } = run(ser([bad, OLD]));
  assert.equal(out, ser([bad, NEW]));
  assert.deepEqual(issues, ['broken-serialized']);
});

test('custom Serializable payloads and array keys are reported, not changed', () => {
  const custom = `C:11:"ArrayObject":${OLD.length}:{${OLD}}`;
  assert.deepEqual(run(custom), { out: custom, issues: ['custom-payload'], stats: { replaced: 0, serialized: 0, longerName: 0, ambiguous: 0 } });
  const keyed = ser({ [OLD]: OLD });
  const result = run(keyed);
  assert.equal(result.out, `a:1:{${ser(OLD)}${ser(NEW)}}`);
  assert.deepEqual(result.issues, ['array-key']);
});

test('nesting beyond the limit is not parsed and does not crash', () => {
  const deep = `${'a:1:{i:0;'.repeat(MAX_DEPTH + 50)}${ser(OLD)}${'}'.repeat(MAX_DEPTH + 50)}`;
  assert.equal(parseSerialized(Buffer.from(deep)), null);
  assert.deepEqual(run(deep).issues, ['broken-serialized']);
  const veryDeep = `${'a:1:{i:0;'.repeat(100000)}${ser(OLD)}${'}'.repeat(100000)}`;
  assert.equal(run(veryDeep).out, veryDeep);
});

test('random input never throws', () => {
  let seed = 7;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const alphabet = ['a', 's', 'O', 'C', 'i', ':', ';', '"', '{', '}', '1', '2', '9', 'x', 'N', 'E', OLD];
  for (let i = 0; i < 5000; i++) {
    const input = Array.from({ length: random(25) }, () => alphabet[random(alphabet.length)]).join('');
    assert.doesNotThrow(() => run(input), input);
  }
});
