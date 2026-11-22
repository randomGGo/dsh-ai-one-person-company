import { afterEach, expect, it } from 'vitest';
import { createRequestSlotPool, installWorkbenchLlmRequestScheduler } from '../src/host/llm-request-scheduler.mjs';
import { nativeObservedOutputRate } from '../src/shared/task-telemetry.mjs';
import { projectMobileStatusSnapshot } from '../src/host/mobile-status-projection.mjs';

const schedulers = [];
afterEach(async () => { for (const scheduler of schedulers.splice(0)) await scheduler.dispose(); });

function harness({ failUsage = false } = {}) {
  const clock = { ms: 0 };
  const actor = { id: 'synthetic-session', session: { header: { id: 'synthetic-session' } } };
  const receipts = [];
  let listener;
  const ctx = {
    inject: (_services, apply) => {
      const cleanup = apply({ agents: { currentInitiator: () => actor, get: (id) => id === actor.id ? actor : null } });
      return { dispose: async () => cleanup() };
    },
    on: (_event, apply) => { listener = apply; return () => {}; },
  };
  const scheduler = installWorkbenchLlmRequestScheduler(ctx, {
    isWorkbenchSession: () => true,
    recordNativeModelUsageAttempt: () => true,
    recordNativeModelUsageChunk: () => { if (failUsage) throw new Error('synthetic-observer-failure'); return true; },
    finishNativeModelUsageAttempt: (_id, value) => { receipts.push(value); return true; },
  }, { pool: createRequestSlotPool(), now: () => clock.ms,
    authorizeModelRequest: async () => {
      clock.ms = 5000; // Queuing/authorization time must not enter the observed dispatch interval.
      return { authorized: true, modelUsageBinding: { handoffId: 'h', sessionId: actor.id, requestId: 'r',
        authorizationId: 'a', modelRequest: 1, provider: 'synthetic', model: 'synthetic' } };
    } });
  schedulers.push(scheduler);
  return { clock, receipts, stream: (next, signal) => listener({ provider: 'synthetic', model: 'synthetic', signal }, next) };
}

const usageChunk = { type: 'usage', usage: { inputTokens: 12, outputTokens: 30 } };
const finishChunk = { type: 'finish', reason: { kind: 'stop' } };

it('measures dispatch to the first finish, excluding authorization and post-finish consumer delay', async () => {
  const h = harness();
  for await (const chunk of h.stream(() => (async function* () {
    h.clock.ms = 6000;
    yield usageChunk;
    h.clock.ms = 8000;
    yield finishChunk;
  })())) if (chunk === finishChunk) h.clock.ms = 100_000;
  expect(h.receipts).toEqual([{ finish: 'completed', trackingError: false, observedMilliseconds: 3000 }]);
});

it('keeps anomalous, interrupted and unrecorded stream intervals unknown without failing model chunks', async () => {
  for (const scenario of ['missing', 'duplicate', 'post-finish-data', 'backwards', 'zero', 'nan', 'late-error', 'aborted', 'observer-error', 'consumer-stop']) {
    const h = harness({ failUsage: scenario === 'observer-error' });
    const controller = new AbortController();
    const stream = h.stream(() => (async function* () {
      yield usageChunk;
      if (scenario === 'missing') return;
      h.clock.ms = scenario === 'backwards' ? 4000 : scenario === 'zero' ? 5000 : scenario === 'nan' ? NaN : 8000;
      yield finishChunk;
      if (scenario === 'duplicate') yield finishChunk;
      if (scenario === 'post-finish-data') yield { type: 'text-delta', text: 'late synthetic text' };
      if (scenario === 'late-error') throw new Error('synthetic-late-error');
      if (scenario === 'aborted') controller.abort();
    })(), controller.signal);
    const received = [];
    if (scenario === 'consumer-stop') {
      const iterator = stream[Symbol.asyncIterator]();
      received.push((await iterator.next()).value);
      await iterator.next();
      await iterator.return();
    } else {
      try { for await (const chunk of stream) received.push(chunk); }
      catch (error) { expect(scenario).toBe('late-error'); expect(error.message).toBe('synthetic-late-error'); }
    }
    expect(received[0], scenario).toBe(usageChunk);
    expect(h.receipts, scenario).toHaveLength(1);
    expect(h.receipts[0], scenario).not.toHaveProperty('observedMilliseconds');
  }
});

function nativeUsage(overrides = {}) {
  return { version: 1, source: 'dsh-native-llm-stream', scope: 'current-execution-recorded-native-dispatches',
    status: 'complete', attemptCount: 1, knownAttemptCount: 1, usage: { inputTokens: 12, outputTokens: 30 },
    outputRate: { basis: 'dispatch-to-finish-observed', status: 'complete', attemptCount: 1, timedAttemptCount: 1,
      outputTokens: 30, observedMilliseconds: 3000, tokensPerSecond: 999999, provider: 'PRIVATE-provider' }, ...overrides };
}

it('recomputes the rate, preserves zero/partial scope and refuses invalid timing or coverage', () => {
  const native = nativeUsage();
  expect(nativeObservedOutputRate(native)).toMatchObject({ tokensPerSecond: 10 });
  expect(nativeObservedOutputRate(native)).not.toHaveProperty('provider');
  expect(nativeObservedOutputRate(nativeUsage({ usage: { inputTokens: 12, outputTokens: 0 },
    outputRate: { ...native.outputRate, outputTokens: 0 } }))).toMatchObject({ tokensPerSecond: 0 });
  const partial = nativeUsage({ status: 'partial', attemptCount: 3, knownAttemptCount: 2,
    outputRate: { ...native.outputRate, status: 'partial', attemptCount: 3, timedAttemptCount: 1, outputTokens: 10 } });
  expect(nativeObservedOutputRate(partial)).toMatchObject({ status: 'partial', timedAttemptCount: 1, attemptCount: 3 });
  for (const outputRate of [undefined, { ...native.outputRate, observedMilliseconds: 0 },
    { ...native.outputRate, observedMilliseconds: Infinity }, { ...native.outputRate, basis: 'pure-generation' },
    { ...native.outputRate, timedAttemptCount: 2 }, { ...native.outputRate, outputTokens: 31 },
    { ...native.outputRate, status: 'partial', outputTokens: 15 }]) {
    expect(nativeObservedOutputRate(nativeUsage({ outputRate }))).toBeNull();
  }
});

it('keeps only validated aggregate rate fields in the local snapshot', () => {
  const snapshot = projectMobileStatusSnapshot({
    handoffs: [{ execution: { status: 'completed', sessionId: 'PRIVATE-session', requestId: 'PRIVATE-request',
      telemetry: { sessionId: 'PRIVATE-session', requestId: 'PRIVATE-request', nativeModelUsage: nativeUsage() } } }] },
  { asOf: '2026-11-16T00:00:10.000Z' });
  expect(snapshot.tasks[0].usage.outputRate).toEqual({ basis: 'dispatch-to-finish-observed', status: 'complete',
    attemptCount: 1, timedAttemptCount: 1, outputTokens: 30, observedMilliseconds: 3000, tokensPerSecond: 10 });
  expect(JSON.stringify(snapshot)).not.toContain('PRIVATE');
});
