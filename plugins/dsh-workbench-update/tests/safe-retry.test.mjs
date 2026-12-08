import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runExplicitLiveUpdateWithSafeRetry } from '../safe-retry.mjs';

const digest = `sha256:${'a'.repeat(64)}`;

test('one explicit request retries only a completed known busy result with the same candidate digest', async () => {
  let time = 0;
  let attempts = 0;
  const seen = [];
  const result = await runExplicitLiveUpdateWithSafeRetry({
    expectedArchiveDigest: digest,
    now: () => time,
    maxWaitMs: 20,
    retryDelayMs: 5,
    wait: async (ms) => { time += ms; },
    attempt: async (requestedDigest) => {
      attempts += 1;
      seen.push(requestedDigest);
      return attempts < 3 ? { status: 'cancelled', reason: 'live-update-queued-handoffs' } : { status: 'accepted' };
    },
  });
  assert.deepEqual(result, { status: 'accepted' });
  assert.equal(attempts, 3);
  assert.deepEqual(seen, [digest, digest, digest]);
});

test('unknown, recovery, automation, and changed-candidate outcomes are never retried', async () => {
  for (const result of [
    { status: 'live-update-recovery-blocked', reason: 'live-update-work-or-host-not-ready' },
    { status: 'cancelled', reason: 'workbench-update-automation-active' },
    { status: 'cancelled', reason: 'live-update-work-or-host-not-ready' },
    { status: 'candidate-digest-mismatch', reason: 'candidate-digest-mismatch' },
    { status: 'cancelled', reason: 'live-update-settling-tasks', recoveryRequired: true },
  ]) {
    let attempts = 0;
    const actual = await runExplicitLiveUpdateWithSafeRetry({ expectedArchiveDigest: digest,
      attempt: async () => { attempts += 1; return result; }, wait: async () => assert.fail('must not wait') });
    assert.equal(actual, result);
    assert.equal(attempts, 1);
  }
});

test('safe retry stops after the explicit request waiting window', async () => {
  let time = 0;
  let attempts = 0;
  const result = await runExplicitLiveUpdateWithSafeRetry({ expectedArchiveDigest: digest,
    now: () => time, maxWaitMs: 8, retryDelayMs: 5,
    wait: async (ms) => { time += ms; },
    attempt: async () => { attempts += 1; return { status: 'cancelled', reason: 'live-update-settling-tasks' }; },
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(attempts, 2);
});
