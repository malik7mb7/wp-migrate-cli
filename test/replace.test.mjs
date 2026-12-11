import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReplacer, literalPair, pathPairs, urlPairs } from '../src/replace.js';

function run(pairs, input) {
  const replacer = createReplacer(pairs);
  const out = replacer.value(Buffer.from(input), new Set()).toString();
  return { out, ...replacer.stats };
}
const urls = urlPairs('http://old.test', 'https://new.example');

test('plain, other scheme, protocol-relative, JSON and URL-encoded forms', () => {
  const input = 'http://old.test/a https://old.test/b //old.test/c {"u":"http:\\/\\/old.test\\/d"} ?r=http%3A%2F%2Fold.test%2Fe';
  assert.equal(
    run(urls, input).out,
    'https://new.example/a https://new.example/b //new.example/c {"u":"https:\\/\\/new.example\\/d"} ?r=https%3A%2F%2Fnew.example%2Fe',
  );
});

test('a longer host, another port or a longer path segment is not touched', () => {
  const input = 'http://old.test.au http://old.tester http://old.test-2 http://old.test:8080/x';
  assert.deepEqual(run(urls, input), { out: input, replaced: 0, serialized: 0, longerName: 4, ambiguous: 0 });
});

test('a full stop ending a sentence does not block the match', () => {
  assert.equal(run(urls, 'See http://old.test.').out, 'See https://new.example.');
});

test('the new address may contain the old one without being replaced twice', () => {
  const pairs = urlPairs('http://example.com', 'http://example.com/blog');
  assert.equal(run(pairs, 'http://example.com/x').out, 'http://example.com/blog/x');
});

test('moving only from http to https', () => {
  const pairs = urlPairs('http://example.com', 'https://example.com/');
  assert.equal(run(pairs, 'http://example.com/a //example.com/b https://example.com/c').out,
    'https://example.com/a //example.com/b https://example.com/c');
});

test('the same address means no work, and bad addresses are refused', () => {
  assert.deepEqual(urlPairs('http://a.test', 'http://a.test/'), []);
  assert.throws(() => urlPairs('a.test', 'http://b.test'), /not a valid URL|must start/);
  assert.throws(() => urlPairs('ftp://a.test', 'http://b.test'), /http/);
  assert.throws(() => urlPairs('http://u:secret@a.test', 'http://b.test'), (e) => !e.message.includes('secret'));
});

test('Windows folder in every slash style, to a Linux folder', () => {
  const pairs = pathPairs('C:\\xampp\\htdocs\\shop', '/home/u/public_html');
  const input = 'C:\\xampp\\htdocs\\shop\\a C:/xampp/htdocs/shop/b {"p":"C:\\\\xampp\\\\htdocs\\\\shop"} {"q":"C:\\/xampp\\/htdocs\\/shop"}';
  assert.equal(run(pairs, input).out,
    '/home/u/public_html/a /home/u/public_html/b {"p":"/home/u/public_html"} {"q":"\\/home\\/u\\/public_html"}');
});

test('a folder is not matched inside a longer folder name', () => {
  const pairs = pathPairs('/var/www/site', '/srv/new');
  const input = '/var/www/site2 /var/www/site.old /mnt/backup/var/www/site';
  assert.equal(run(pairs, input).out, input);
  assert.equal(run(pairs, 'dir=/var/www/site/wp-content "/var/www/site"').out, 'dir=/srv/new/wp-content "/srv/new"');
});

test('folders that are too short are refused', () => {
  assert.throws(() => pathPairs('/', '/srv/x'), /too short/);
  assert.throws(() => pathPairs('/var/www', 'www'), /too short/);
});

test('text typed by the user is replaced exactly, even inside longer words', () => {
  assert.equal(run([literalPair('shop', 'store')], 'shopping shop').out, 'storeping store');
  assert.throws(() => literalPair('', 'x'), /empty/);
});

test('serialized pieces inside other text are left alone', () => {
  const replacer = createReplacer(urls);
  const issues = new Set();
  const input = Buffer.from('config=s:15:"http://old.test";');
  assert.equal(replacer.value(input, issues), input);
  assert.deepEqual([...issues], ['embedded-serialized']);
});

test('an unchanged value is returned as the same object', () => {
  const input = Buffer.from('nothing here');
  assert.equal(createReplacer(urls).value(input, new Set()), input);
});

test('the rest of a Windows path gets forward slashes, and text around it is not touched', () => {
  const pairs = pathPairs('C:\\xampp\\htdocs\\shop', '/home/u/www');
  assert.equal(run(pairs, 'C:\\xampp\\htdocs\\shop\\wp-content\\uploads\\2026\\صورة.jpg next\\line').out,
    '/home/u/www/wp-content/uploads/2026/صورة.jpg next\\line');
  assert.equal(run(pairs, '{"f":"C:\\\\xampp\\\\htdocs\\\\shop\\\\wp-content\\\\a.css","n":"x\\ny"}').out,
    '{"f":"/home/u/www/wp-content/a.css","n":"x\\ny"}');
  assert.equal(run(pairs, 'C:\\xampp\\htdocs\\shop\\"q"').out, '/home/u/www\\"q"');
});

test('an Arabic comma, a full stop like 。 or Arabic letters right after an address do not block it', () => {
  for (const next of ['،', '。', 'والباقي', '）', '؟']) {
    assert.equal(run(urls, `زر http://old.test${next}`).out, `زر https://new.example${next}`, next);
    assert.equal(run(urls, `http://old.test/a${next}`).out, `https://new.example/a${next}`, next);
  }
  const pairs = pathPairs('/var/www/shop', '/srv/new');
  assert.equal(run(pairs, 'المسار:/var/www/shop،').out, 'المسار:/srv/new،');
  assert.equal(run(pairs, 'ملف/var/www/shop。').out, 'ملف/srv/new。');
  // ASCII letters and digits still make it a different name.
  assert.equal(run(urls, 'http://old.test9').out, 'http://old.test9');
});

test('the scheme and the host match in any letter case, the path does not', () => {
  const pairs = urlPairs('http://localhost/shop', 'https://shop.example');
  assert.equal(run(pairs, 'HTTP://LocalHost/shop/a Http://LOCALHOST/shop').out, 'https://shop.example/a https://shop.example');
  assert.equal(run(pairs, 'http://localhost/SHOP/a').out, 'http://localhost/SHOP/a');
  assert.equal(run(urls, 'https://OLD.Test/Page?x=A').out, 'https://new.example/Page?x=A');
  assert.equal(run(urls, '{"u":"HTTP:\\/\\/Old.test\\/d"}').out, '{"u":"https:\\/\\/new.example\\/d"}');
});

test('URL-encoded addresses match with lowercase or uppercase hex and keep their style', () => {
  const pairs = urlPairs('http://localhost/shop', 'https://shop.example/blog');
  assert.equal(run(pairs, '?r=http%3A%2F%2Flocalhost%2Fshop%2Fa').out, '?r=https%3A%2F%2Fshop.example%2Fblog%2Fa');
  assert.equal(run(pairs, '?r=http%3a%2f%2flocalhost%2fshop%2fa').out, '?r=https%3a%2f%2fshop.example%2fblog%2fa');
  assert.equal(run(urls, '?r=http%3a%2f%2fOLD.test%2fx').out, '?r=https%3a%2f%2fnew.example%2fx');
});

test('a Windows drive letter matches in either letter case, in every slash style', () => {
  const pairs = pathPairs('C:\\xampp\\htdocs\\shop', '/var/www/shop');
  assert.equal(run(pairs, 'c:/xampp/htdocs/shop/a C:/xampp/htdocs/shop/b').out, '/var/www/shop/a /var/www/shop/b');
  assert.equal(run(pairs, 'c:\\xampp\\htdocs\\shop\\uploads\\a.jpg').out, '/var/www/shop/uploads/a.jpg');
  assert.equal(run(pairs, '{"p":"c:\\\\xampp\\\\htdocs\\\\shop\\\\uploads"}').out, '{"p":"/var/www/shop/uploads"}');
  assert.equal(run(pairs, 'c:\\XAMPP\\htdocs\\shop').out, 'c:\\XAMPP\\htdocs\\shop', 'only the drive letter ignores case');
});

test('a folder followed by a literal \\n is not turned into /n...', () => {
  const pairs = pathPairs('C:\\xampp\\htdocs\\shop', '/var/www/shop');
  const text = 'C:\\xampp\\htdocs\\shop\\nNext line, C:\\xampp\\htdocs\\shop\\tab, C:\\xampp\\htdocs\\shop\\u00e9';
  const result = run(pairs, text);
  assert.equal(result.out, '/var/www/shop\\nNext line, /var/www/shop\\tab, /var/www/shop\\u00e9');
  assert.equal(result.ambiguous, 3);
  // Real folders after it are still written with forward slashes.
  assert.equal(run(pairs, 'C:\\xampp\\htdocs\\shop\\uploads\\2026\\a.jpg').out, '/var/www/shop/uploads/2026/a.jpg');
  // In JSON the backslash is doubled, and a line break is a single one.
  assert.equal(run(pairs, '"C:\\\\xampp\\\\htdocs\\\\shop\\n"').out, '"/var/www/shop\\n"');
});

test('the escaped S: form of a serialized string is reported and left as it was', () => {
  const replacer = createReplacer(urls);
  for (const text of ['S:19:"http://old.test/ab\\63";', 'a:1:{i:0;S:19:"http://old.test/ab\\63";}']) {
    const issues = new Set();
    const out = replacer.value(Buffer.from(text), issues).toString();
    assert.equal(out, text);
    assert.deepEqual([...issues], ['escaped-serialized'], text);
  }
  assert.equal(replacer.stats.replaced, 0);
});

const shop = urlPairs('http://localhost/shop', 'https://shop.example');

test('serialized data inside a JSON string gets new lengths that count the unescaped bytes', () => {
  const replacer = createReplacer(shop);
  const issues = new Set();
  const input = '{"k":"a:1:{s:3:\\"url\\";s:27:\\"http:\\/\\/localhost\\/shop\\/a.jpg\\";}"}';
  const out = replacer.value(Buffer.from(input), issues).toString();
  assert.equal(out, '{"k":"a:1:{s:3:\\"url\\";s:26:\\"https:\\/\\/shop.example\\/a.jpg\\";}"}');
  assert.deepEqual([...issues], []);
  // The inner value is valid serialized data again: 26 bytes once the JSON escapes are removed.
  assert.equal(JSON.parse(out).k, 'a:1:{s:3:"url";s:26:"https://shop.example/a.jpg";}');
  assert.equal(replacer.stats.serialized, 1);
});

test('JSON-escaped serialized strings count bytes, not escapes, and keep the JSON style', () => {
  const replacer = createReplacer(shop);
  // Non-ASCII written as \u escapes (PHP json_encode default), slashes not escaped, a nested quote.
  const inner = 's:40:"http://localhost/shop/صورة \\"x\\".jpg";';
  const input = JSON.stringify({ v: inner }).replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const issues = new Set();
  const out = replacer.value(Buffer.from(input), issues).toString();
  assert.deepEqual([...issues], []);
  assert.ok(!/[\u0080-￿]/.test(out), 'non-ASCII stays escaped');
  assert.equal(JSON.parse(out).v, 's:39:"https://shop.example/صورة \\"x\\".jpg";');
});

test('serialized data in JSON that cannot be rewritten safely is left as it was and reported', () => {
  const replacer = createReplacer(shop);
  // Not JSON as a whole (a block comment in post_content): the escaped lengths cannot be fixed safely.
  const comment = '<!-- wp:x {"d":"s:27:\\"http:\\/\\/localhost\\/shop\\/a.jpg\\";"} /-->';
  // JSON in a style this tool cannot write back exactly (PHP's JSON_HEX_TAG: <).
  const hexTag = '{"d":"s:29:\\"http:\\/\\/localhost\\/shop\\/\\u003Cb\\u003E.jpg\\";"}';
  for (const text of [comment, hexTag]) {
    const issues = new Set();
    const input = Buffer.from(text);
    assert.equal(replacer.value(input, issues), input, text);
    assert.deepEqual([...issues], [text === comment ? 'embedded-serialized' : 'json-serialized'], text);
  }
  assert.equal(replacer.stats.replaced, 0);
});
