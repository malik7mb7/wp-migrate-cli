// Compare with PHP itself. Skipped when PHP is not installed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReplacer, literalPair } from '../src/replace.js';

function php() {
  try {
    execFileSync('php', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('2,000 random values come out exactly as PHP would serialize them', { skip: !php() && 'PHP is not installed' }, () => {
  const script = fileURLToPath(new URL('./fixtures/generate.php', import.meta.url));
  const { old, new: next, cases } = JSON.parse(execFileSync('php', [script, '2000'], { maxBuffer: 64 * 1024 * 1024 }));
  const replacer = createReplacer([literalPair(old, next)]);
  let changed = 0;
  cases.forEach(([before, after], i) => {
    const issues = new Set();
    const out = replacer.value(Buffer.from(before, 'base64'), issues);
    assert.equal(out.toString('base64'), after, `case ${i + 1}`);
    assert.equal(issues.size, 0, `case ${i + 1}`);
    if (before !== after) changed++;
  });
  assert.ok(changed > 500, `only ${changed} cases had something to replace`);
});
