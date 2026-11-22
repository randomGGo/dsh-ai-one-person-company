import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canvasBaselineEvidence } from './ui-baseline-evidence.mjs';
test('missing baseline is skipped, never passed', () => {
  const result = canvasBaselineEvidence('new', null);
  assert.equal(result.status, 'skipped'); assert.equal(result.baselineSha256, null); assert.equal(result.elementsCompared, 0);
});
test('identical and newline-only baselines are skipped', () => {
  for (const baseline of ['a\nb', 'a\r\nb']) assert.equal(canvasBaselineEvidence('a\nb', baseline, 'file.css').status, 'skipped');
});
test('independent baseline records exact hashes and stays pending until browser comparison', () => {
  const result = canvasBaselineEvidence('new', 'old', 'file.css');
  assert.equal(result.status, 'pending'); assert.equal(result.source, 'file.css');
  assert.match(result.candidateSha256, /^[a-f0-9]{64}$/); assert.match(result.baselineSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(result.baselineSha256, result.candidateSha256);
});
