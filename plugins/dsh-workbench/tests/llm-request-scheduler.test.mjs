import { describe, expect, it } from 'vitest';
import {
  createRequestSlotPool,
  installWorkbenchLlmRequestScheduler,
} from '../src/host/llm-request-scheduler.mjs';

function createHarness({ managed = [], initiator = null, pool = createRequestSlotPool(), now, nowIso, isAdditionalManagedAgent,
  authorizeModelRequest, resolveVerifiedModelRoute, storeOverrides = {} } = {}) {
  const managedSessions = new Set(managed);
  const agentsById = new Map();
  if (initiator) agentsById.set(initiator.id, initiator);
  let currentAgent = initiator;
  const agents = {
    currentInitiator: () => currentAgent,
    get: (id) => agentsById.get(id),
  };
  let listener;
  let cleanup;
  const ctx = {
    inject(services, callback) {
      expect(services).toEqual(['llm', 'agents']);
      cleanup = callback({ agents });
      return { async dispose() { cleanup?.(); cleanup = null; } };
    },
    on(event, callback) {
      expect(event).toBe('llm/stream');
      listener = callback;
      return () => { listener = null; };
    },
  };
  const store = { isWorkbenchSession: (sessionId) => managedSessions.has(sessionId), ...storeOverrides };
  const scheduler = installWorkbenchLlmRequestScheduler(ctx, store, { pool, ...(now ? { now } : {}), ...(nowIso ? { nowIso } : {}),
    ...(isAdditionalManagedAgent ? { isAdditionalManagedAgent } : {}), ...(authorizeModelRequest ? { authorizeModelRequest } : {}),
    ...(resolveVerifiedModelRoute ? { resolveVerifiedModelRoute } : {}) });
  return {
    scheduler,
    pool,
    agentsById,
    managedSessions,
    stream(next, requestAgent = initiator, signal, options = {}) {
      currentAgent = requestAgent;
      const stream = listener({ signal, ...options }, next);
      currentAgent = initiator;
      return stream;
    },
  };
}

function agent(id, sessionId, parentSession) {
  return {
    id,
    session: { header: { id: sessionId, ...(parentSession ? { parentSession } : {}) } },
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('Workbench LLM request scheduler', () => {
  it('schedules only the exact registered additional managed Agent session', async () => {
    const receiver = agent('receiver-session', 'receiver-session');
    let predicateCalls = 0;
    const harness = createHarness({ initiator: receiver, isAdditionalManagedAgent: (candidate, sessionId) => {
      predicateCalls += 1;
      return candidate === receiver && sessionId === 'receiver-session';
    } });
    let dispatched = 0;
    const iterator = harness.stream(() => { dispatched += 1; return (async function* () { yield 'synthetic'; })(); })[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ value: 'synthetic', done: false });
    await iterator.return();
    expect(dispatched).toBe(1);
    expect(harness.scheduler.diagnostics().observations).toHaveLength(1);

    const impostor = agent('receiver-session', 'receiver-session');
    let rejectedDispatch = 0;
    harness.agentsById.set(impostor.id, impostor);
    const unmanaged = harness.stream(() => { rejectedDispatch += 1; return (async function* () { yield 'unmanaged'; })(); }, impostor)[Symbol.asyncIterator]();
    expect(await unmanaged.next()).toEqual({ value: 'unmanaged', done: false });
    expect(rejectedDispatch).toBe(1);
    expect(harness.scheduler.diagnostics().observations).toHaveLength(1);

    const mismatched = agent('impostor-id', 'receiver-session');
    harness.agentsById.set(mismatched.session.header.id, mismatched);
    const callsBeforeMismatch = predicateCalls;
    harness.stream(() => (async function* () { yield 'unmanaged'; })(), mismatched);
    expect(predicateCalls).toBe(callsBeforeMismatch);
    await harness.scheduler.dispose();
  });

  it('shares one slot across managed sessions and waits for iterator return before releasing', async () => {
    const owner = agent('session-a', 'session-a');
    const harness = createHarness({ managed: ['session-a', 'session-b'], initiator: owner });
    const other = agent('session-b', 'session-b');
    harness.agentsById.set(other.id, other);
    let firstStarted = false;
    let secondStarted = false;
    let nextCalls = 0;
    const first = harness.stream(() => {
      nextCalls += 1;
      return (async function* () { firstStarted = true; yield 'first'; })();
    })[Symbol.asyncIterator]();
    const second = harness.stream(() => {
      nextCalls += 1;
      return (async function* () { secondStarted = true; yield 'second'; })();
    }, other)[Symbol.asyncIterator]();

    const firstResult = first.next();
    await flush();
    expect(await firstResult).toEqual({ value: 'first', done: false });
    expect(firstStarted).toBe(true);
    const secondResult = second.next();
    await flush();
    expect(secondStarted).toBe(false);
    expect(nextCalls).toBe(1);
    expect(harness.scheduler.status()).toMatchObject({ active: 1, queued: 1, coverage: 'managed-agent-llm-stream' });

    await first.return();
    expect(await secondResult).toEqual({ value: 'second', done: false });
    expect(secondStarted).toBe(true);
    await second.return();
    expect(harness.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
    await harness.scheduler.dispose();
  });

  it('does not dispatch before a slot, and a pending underlying next keeps the slot through cancellation', async () => {
    const owner = agent('session-a', 'session-a');
    const harness = createHarness({ managed: ['session-a'], initiator: owner });
    let finishUnderlying;
    let dispatched = 0;
    const underlying = {
      [Symbol.asyncIterator]() { return this; },
      next() {
        return new Promise((resolve) => { finishUnderlying = () => resolve({ value: 'chunk', done: false }); });
      },
      async return() { return { value: undefined, done: true }; },
    };
    const iterator = harness.stream(() => { dispatched += 1; return underlying; })[Symbol.asyncIterator]();
    const pendingNext = iterator.next();
    await flush();
    expect(dispatched).toBe(1);
    let returned = false;
    const pendingReturn = iterator.return().then((result) => { returned = true; return result; });
    await flush();
    expect(returned).toBe(false);
    expect(harness.scheduler.status()).toMatchObject({ active: 1, queued: 0 });

    finishUnderlying();
    expect(await pendingNext).toEqual({ value: 'chunk', done: false });
    expect(await pendingReturn).toEqual({ value: undefined, done: true });
    expect(harness.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
    await harness.scheduler.dispose();
  });

  it('removes an aborted waiter without dispatching it', async () => {
    const owner = agent('session-a', 'session-a');
    const harness = createHarness({ managed: ['session-a'], initiator: owner });
    let finishFirst;
    const active = harness.stream(() => (async function* () {
      await new Promise((resolve) => { finishFirst = resolve; });
      yield 'active';
    })())[Symbol.asyncIterator]();
    const activeNext = active.next();
    await flush();

    const controller = new AbortController();
    let abortedRequestDispatched = false;
    const waiting = harness.stream(() => {
      abortedRequestDispatched = true;
      return (async function* () { yield 'should-not-run'; })();
    }, owner, controller.signal)[Symbol.asyncIterator]();
    const waitingNext = waiting.next();
    await flush();
    expect(harness.scheduler.status()).toMatchObject({ active: 1, queued: 1 });
    controller.abort(new Error('synthetic-abort'));
    await expect(waitingNext).rejects.toThrow('synthetic-abort');
    expect(abortedRequestDispatched).toBe(false);
    expect(harness.scheduler.status()).toMatchObject({ active: 1, queued: 0 });

    finishFirst();
    await activeNext;
    await active.return();
    await harness.scheduler.dispose();
  });

  it('does not dispatch if disposal wins after a slot resolves but before the generator resumes', async () => {
    const owner = agent('session-a', 'session-a');
    const harness = createHarness({ managed: ['session-a'], initiator: owner });
    let dispatched = false;
    const iterator = harness.stream(() => {
      dispatched = true;
      return (async function* () { yield 'should-not-run'; })();
    })[Symbol.asyncIterator]();
    const result = iterator.next();
    await harness.scheduler.dispose();
    await expect(result).rejects.toThrow('workbench-llm-scheduler-disposed');
    expect(dispatched).toBe(false);
  });

  it('releases after source errors and rechecks a queued Agent before dispatch', async () => {
    const firstOwner = agent('session-a', 'session-a');
    const harness = createHarness({ managed: ['session-a', 'session-b'], initiator: firstOwner });
    const first = harness.stream(() => (async function* () { throw new Error('synthetic-stream-error'); })())[Symbol.asyncIterator]();
    await expect(first.next()).rejects.toThrow('synthetic-stream-error');
    expect(harness.scheduler.status()).toMatchObject({ active: 0, queued: 0 });

    let releaseFirst;
    const held = harness.stream(() => (async function* () {
      await new Promise((resolve) => { releaseFirst = resolve; });
      yield 'held';
    })())[Symbol.asyncIterator]();
    const heldNext = held.next();
    await flush();
    const child = agent('session-b', 'session-b');
    harness.agentsById.set(child.id, child);
    const queued = harness.stream(() => { throw new Error('stale-agent-dispatched'); }, child)[Symbol.asyncIterator]();
    const queuedNext = queued.next();
    await flush();
    harness.agentsById.delete(child.id);
    releaseFirst();
    await heldNext;
    await held.return();
    await expect(queuedNext).rejects.toThrow('workbench-llm-agent-identity-changed');
    expect(harness.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
    await harness.scheduler.dispose();
  });

  it('reports queue wait and held-slot durations from monotonic time with terminal outcomes', async () => {
    const owner = agent('session-a', 'session-a');
    const times = [100, 112, 145];
    const stamps = ['2026-11-11T10:00:00.000Z', '2026-11-11T10:00:00.012Z', '2026-11-11T10:00:00.045Z'];
    const harness = createHarness({ managed: ['session-a'], initiator: owner,
      now: () => times.shift(), nowIso: () => stamps.shift() });
    const iterator = harness.stream(() => (async function* () { yield 'synthetic'; })())[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ value: 'synthetic', done: false });
    await iterator.return();
    expect(harness.scheduler.diagnostics().observations).toEqual([{
      queuedAt: '2026-11-11T10:00:00.000Z', acquiredAt: '2026-11-11T10:00:00.012Z',
      releasedAt: '2026-11-11T10:00:00.045Z', queueWaitMs: 12, streamSlotHeldMs: 33, terminalReason: 'consumer-stopped',
    }]);
    await harness.scheduler.dispose();
  });

  it('reports when an older shared pool cannot record timing samples', async () => {
    const owner = agent('session-a', 'session-a');
    const activePool = createRequestSlotPool();
    const legacyPool = { createScope: () => activePool.createScope(), acquire: (...args) => activePool.acquire(...args),
      disposeScope: (scope) => activePool.disposeScope(scope), status: () => activePool.status() };
    const harness = createHarness({ managed: ['session-a'], initiator: owner, pool: legacyPool });
    expect(harness.scheduler.diagnostics()).toMatchObject({ measurementAvailable: false,
      measurementUnavailableReason: 'shared-pool-observation-unsupported' });
    await harness.scheduler.dispose();
  });

  it('groups samples by a verified frozen model route and exposes live per-route queue and active counts', async () => {
    const owner = agent('session-a', 'session-a');
    const other = agent('session-b', 'session-b');
    const frozenRoutes = new Map([
      [owner.id, { provider: 'provider-a', model: 'model-a' }],
      [other.id, { provider: 'provider-b', model: 'model-b' }],
    ]);
    const harness = createHarness({ managed: ['session-a', 'session-b'], initiator: owner,
      authorizeModelRequest: async ({ options }) => ({ authorized: true, authorizationId: `verified-${options.agent.id}` }),
      resolveVerifiedModelRoute: ({ agent: current }) => ({ ...frozenRoutes.get(current.id), verified: true }) });
    harness.agentsById.set(other.id, other);
    let finishFirst;
    const first = harness.stream(() => (async function* () {
      await new Promise((resolve) => { finishFirst = resolve; });
      yield 'first';
    })(), owner, undefined, { agent: owner, provider: 'provider-a', model: 'model-a' })[Symbol.asyncIterator]();
    const firstNext = first.next();
    await flush();
    expect(harness.scheduler.diagnostics().modelRoutes).toEqual([expect.objectContaining({
      provider: 'provider-a', model: 'model-a', active: 1, queued: 0,
    })]);

    let secondDispatched = false;
    const second = harness.stream(() => {
      secondDispatched = true;
      return (async function* () { yield 'second'; })();
    }, other, undefined, { agent: other, provider: 'provider-b', model: 'model-b' })[Symbol.asyncIterator]();
    const secondNext = second.next();
    await flush();
    const queuedDiagnostics = harness.scheduler.diagnostics();
    expect(secondDispatched).toBe(false);
    expect(queuedDiagnostics.modelRoutes).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'provider-a', model: 'model-a', active: 1, queued: 0 }),
      expect.objectContaining({ provider: 'provider-b', model: 'model-b', active: 0, queued: 1 }),
    ]));

    finishFirst();
    expect(await firstNext).toEqual({ value: 'first', done: false });
    await first.return();
    expect(await secondNext).toEqual({ value: 'second', done: false });
    await second.return();
    const final = harness.scheduler.diagnostics();
    expect(final.observations).toHaveLength(2);
    expect(final.modelRoutes).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'provider-a', model: 'model-a', count: 1, active: 0, queued: 0,
        outcomes: expect.objectContaining({ cancelled: 1 }) }),
      expect.objectContaining({ provider: 'provider-b', model: 'model-b', count: 1, active: 0, queued: 0,
        outcomes: expect.objectContaining({ cancelled: 1 }) }),
    ]));
    expect(final.observationWindowLimit).toBe(100);
    expect(harness.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
    await harness.scheduler.dispose();
  });

  it('does not trust stream provider/model fields without a verified route or authorization receipt', async () => {
    const owner = agent('session-a', 'session-a');
    const harness = createHarness({ managed: ['session-a'], initiator: owner,
      authorizeModelRequest: async () => ({ authorized: true }) });
    const iterator = harness.stream(() => (async function* () { yield 'synthetic'; })(), owner, undefined,
      { agent: owner, provider: 'user-entered-provider', model: 'user-entered-model' })[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return();
    const diagnostics = harness.scheduler.diagnostics();
    expect(diagnostics.modelRoutes).toEqual([]);
    expect(diagnostics.unattributed).toMatchObject({ count: 1, outcomes: { completed: 0, rejected: 0, cancelled: 1, failed: 0 } });
    expect(JSON.stringify(diagnostics)).not.toContain('user-entered-provider');
    await harness.scheduler.dispose();
  });

  it('records authorization rejection without dispatch and releases both live slot counters', async () => {
    const owner = agent('session-a', 'session-a');
    const harness = createHarness({ managed: ['session-a'], initiator: owner,
      resolveVerifiedModelRoute: () => ({ verified: true, provider: 'provider-a', model: 'model-a' }),
      authorizeModelRequest: async () => ({ authorized: false }) });
    let dispatched = false;
    const iterator = harness.stream(() => { dispatched = true; return (async function* () { yield 'never'; })(); }, owner, undefined,
      { provider: 'provider-a', model: 'model-a' })[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow('native-text-model-request-not-authorized');
    expect(dispatched).toBe(false);
    expect(harness.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
    const diagnostics = harness.scheduler.diagnostics();
    expect(diagnostics.observations).toHaveLength(1);
    expect(diagnostics.modelRoutes).toEqual([]);
    expect(diagnostics.unattributed).toMatchObject({ count: 1, outcomes: { completed: 0, rejected: 1, cancelled: 0, failed: 0 }, active: 0, queued: 0 });
    await harness.scheduler.dispose();
  });

  it('records an aborted signal as cancellation when a downstream stream finishes normally', async () => {
    const owner = agent('session-a', 'session-a');
    const harness = createHarness({ managed: ['session-a'], initiator: owner,
      authorizeModelRequest: async ({ options }) => ({ authorized: true, authorizationId: 'verified-route' }),
      resolveVerifiedModelRoute: () => ({ verified: true, provider: 'provider-a', model: 'model-a' }) });
    const controller = new AbortController();
    const iterator = harness.stream(() => (async function* () { yield 'synthetic'; })(), owner, controller.signal,
      { provider: 'provider-a', model: 'model-a' })[Symbol.asyncIterator]();
    await iterator.next();
    controller.abort();
    await iterator.next();
    expect(harness.scheduler.diagnostics().modelRoutes).toEqual([expect.objectContaining({ provider: 'provider-a', model: 'model-a',
      count: 1, outcomes: expect.objectContaining({ cancelled: 1, completed: 0 }) })]);
    await harness.scheduler.dispose();
  });

  it('covers verified child lineage and leaves unrelated or uninitiated requests untouched', async () => {
    const root = agent('session-root', 'session-root');
    const child = agent('session-child', 'session-child', 'session-root');
    const harness = createHarness({ managed: ['session-root'], initiator: child });
    harness.agentsById.set(root.id, root);
    let calls = 0;
    const managed = harness.stream(() => { calls += 1; return (async function* () { yield 'managed'; })(); });
    expect(await managed[Symbol.asyncIterator]().next()).toEqual({ value: 'managed', done: false });
    expect(calls).toBe(1);

    const unrelated = agent('session-other', 'session-other');
    harness.agentsById.set(unrelated.id, unrelated);
    const external = harness.stream(() => { calls += 1; return 'unmodified'; }, unrelated);
    expect(external).toBe('unmodified');

    const noInitiator = createHarness({ managed: ['session-root'] });
    expect(noInitiator.stream(() => 'no-agent-stream')).toBe('no-agent-stream');
    await harness.scheduler.dispose();
    await noInitiator.scheduler.dispose();
  });

  it('releases the parent model request before a child model request starts', async () => {
    const root = agent('session-root', 'session-root');
    const child = agent('session-child', 'session-child', 'session-root');
    const harness = createHarness({ managed: ['session-root'], initiator: root });
    harness.agentsById.set(child.id, child);
    const parent = harness.stream(() => (async function* () { yield 'delegate'; })())[Symbol.asyncIterator]();
    expect(await parent.next()).toEqual({ value: 'delegate', done: false });
    await parent.return();

    const childStream = harness.stream(() => (async function* () { yield 'child-result'; })(), child)[Symbol.asyncIterator]();
    expect(await childStream.next()).toEqual({ value: 'child-result', done: false });
    await childStream.return();
    expect(harness.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
    await harness.scheduler.dispose();
  });

  it('keeps an active lease across scheduler disposal and a replacement scheduler', async () => {
    const owner = agent('session-a', 'session-a');
    const pool = createRequestSlotPool(1);
    const old = createHarness({ managed: ['session-a'], initiator: owner, pool });
    let finish;
    const active = old.stream(() => (async function* () {
      await new Promise((resolve) => { finish = resolve; });
      yield 'done';
    })())[Symbol.asyncIterator]();
    const activeNext = active.next();
    await flush();
    await old.scheduler.dispose();
    expect(pool.status()).toMatchObject({ active: 1, queued: 0 });

    const replacement = createHarness({ managed: ['session-a'], initiator: owner, pool });
    let replacementStarted = false;
    const queued = replacement.stream(() => (async function* () { replacementStarted = true; yield 'replacement'; })())[Symbol.asyncIterator]();
    const queuedNext = queued.next();
    await flush();
    expect(replacementStarted).toBe(false);
    finish();
    await activeNext;
    await active.return();
    expect(await queuedNext).toEqual({ value: 'replacement', done: false });
    expect(replacementStarted).toBe(true);
    await queued.return();
    await replacement.scheduler.dispose();
    expect(pool.status()).toMatchObject({ active: 0, queued: 0 });
  });

  it('settles only still-open usage receipts before the Host closes its store', async () => {
    const owner = agent('session-a', 'session-a');
    const receiptCalls = [];
    const harness = createHarness({ managed: ['session-a'], initiator: owner,
      authorizeModelRequest: async () => ({ authorized: true, modelUsageBinding: {
        handoffId: 'handoff-a', sessionId: 'session-a', requestId: 'request-a', authorizationId: 'native-auth',
        modelRequest: 1, provider: 'provider-a', model: 'model-a' } }),
      storeOverrides: {
        recordNativeModelUsageAttempt: () => true,
        recordNativeModelUsageChunk: () => true,
        finishNativeModelUsageAttempt: (attemptId, result) => { receiptCalls.push({ attemptId, result }); return true; },
      } });
    const usage = { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    const finish = { type: 'finish', reason: { kind: 'stop' } };
    const stream = () => harness.stream(() => (async function* () { yield usage; yield finish; })(), owner,
      undefined, { provider: 'provider-a', model: 'model-a' });
    for await (const _chunk of stream()) { /* Drain the completed stream. */ }
    const unfinished = stream()[Symbol.asyncIterator]();
    expect((await unfinished.next()).value).toBe(usage);
    expect((await unfinished.next()).value).toBe(finish);
    await harness.scheduler.dispose();
    expect(receiptCalls.map(call => call.result.finish)).toEqual(['completed']);
    harness.scheduler.finalizeOpenUsage();
    expect(receiptCalls.map(call => call.result.finish)).toEqual(['completed', 'unknown']);
    expect(receiptCalls[1].attemptId).not.toBe(receiptCalls[0].attemptId);
    expect(receiptCalls[1].result.trackingError).toBe(false);

    await unfinished.return();
    harness.scheduler.finalizeOpenUsage();
    expect(receiptCalls).toHaveLength(2);
    expect(harness.pool.status()).toMatchObject({ active: 0, queued: 0 });
  });

  it('does not dispatch a model stream when authorization returns after scheduler shutdown', async () => {
    const owner = agent('session-a', 'session-a');
    let allow;
    let dispatched = false;
    const harness = createHarness({ managed: ['session-a'], initiator: owner,
      authorizeModelRequest: () => new Promise(resolve => { allow = resolve; }) });
    const iterator = harness.stream(() => {
      dispatched = true;
      return (async function* () {})();
    })[Symbol.asyncIterator]();
    const result = expect(iterator.next()).rejects.toThrow('workbench-llm-scheduler-disposed');
    await flush();
    expect(allow).toBeTypeOf('function');
    await harness.scheduler.dispose();
    harness.scheduler.finalizeOpenUsage();
    allow({ authorized: true });
    await result;
    expect(dispatched).toBe(false);
    expect(harness.pool.status()).toMatchObject({ active: 0, queued: 0 });
  });

  it('passes normalized usage chunks unchanged when best-effort receipt writes fail', async () => {
    const owner = agent('session-a', 'session-a');
    const receiptCalls = [];
    const harness = createHarness({ managed: ['session-a'], initiator: owner,
      authorizeModelRequest: async () => ({ authorized: true, authorizationId: 'native-auth', modelUsageBinding: {
        handoffId: 'handoff-a', sessionId: 'session-a', requestId: 'request-a', authorizationId: 'native-auth',
        modelRequest: 1, provider: 'provider-a', model: 'model-a' } }),
      storeOverrides: {
        recordNativeModelUsageAttempt: () => true,
        recordNativeModelUsageChunk: () => { throw new Error('receipt-write-failed'); },
        finishNativeModelUsageAttempt: (attemptId, result) => { receiptCalls.push({ attemptId, result }); return true; },
      } });
    const usage = { type: 'usage', usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 } };
    const finish = { type: 'finish', reason: { kind: 'stop' } };
    const received = [];
    for await (const chunk of harness.stream(() => (async function* () { yield usage; yield finish; })(), owner,
      undefined, { provider: 'provider-a', model: 'model-a' })) received.push(chunk);
    expect(received).toEqual([usage, finish]);
    expect(received[0]).toBe(usage);
    expect(receiptCalls).toHaveLength(1);
    expect(receiptCalls[0].result).toEqual({ finish: 'completed', trackingError: true });
    await harness.scheduler.dispose();
  });

  it('does not mark a successful finish complete when the iterator errors or is stopped early', async () => {
    const owner = agent('session-a', 'session-a');
    const receiptCalls = [];
    const makeHarness = () => createHarness({ managed: ['session-a'], initiator: owner,
      authorizeModelRequest: async () => ({ authorized: true, authorizationId: 'native-auth', modelUsageBinding: {
        handoffId: 'handoff-a', sessionId: 'session-a', requestId: 'request-a', authorizationId: 'native-auth',
        modelRequest: 1, provider: 'provider-a', model: 'model-a' } }),
      storeOverrides: {
        recordNativeModelUsageAttempt: () => true,
        recordNativeModelUsageChunk: () => true,
        finishNativeModelUsageAttempt: (attemptId, result) => { receiptCalls.push(result); return true; },
      } });
    const errored = makeHarness();
    const erroredStream = (async () => {
      for await (const _chunk of errored.stream(() => (async function* () {
        yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 7 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        throw new Error('stream-ended-with-error');
      })(), owner, undefined, { provider: 'provider-a', model: 'model-a' })) {}
    })();
    await expect(erroredStream).rejects.toThrow('stream-ended-with-error');
    expect(receiptCalls.at(-1)).toEqual({ finish: 'unknown', trackingError: false });
    await errored.scheduler.dispose();

    const stopped = makeHarness();
    const iterator = stopped.stream(() => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 7 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(), owner, undefined, { provider: 'provider-a', model: 'model-a' })[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await iterator.return();
    expect(receiptCalls.at(-1)).toEqual({ finish: 'unknown', trackingError: false });
    await stopped.scheduler.dispose();
  });

  it('keeps usage known but marks SDK error finishes and outer cancellation as non-complete', async () => {
    const owner = agent('session-a', 'session-a');
    const receiptCalls = [];
    const makeHarness = () => createHarness({ managed: ['session-a'], initiator: owner,
      authorizeModelRequest: async () => ({ authorized: true, authorizationId: 'native-auth', modelUsageBinding: {
        handoffId: 'handoff-a', sessionId: 'session-a', requestId: 'request-a', authorizationId: 'native-auth',
        modelRequest: 1, provider: 'provider-a', model: 'model-a' } }),
      storeOverrides: {
        recordNativeModelUsageAttempt: () => true,
        recordNativeModelUsageChunk: () => true,
        finishNativeModelUsageAttempt: (attemptId, result) => { receiptCalls.push(result); return true; },
      } });
    const failed = makeHarness();
    const failedStream = failed.stream(() => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 7 } };
      yield { type: 'finish', reason: { kind: 'error' } };
    })(), owner, undefined, { provider: 'provider-a', model: 'model-a' });
    const failedChunks = [];
    for await (const chunk of failedStream) failedChunks.push(chunk);
    expect(failedChunks).toHaveLength(2);
    expect(receiptCalls.at(-1)).toEqual({ finish: 'error', trackingError: false });
    await failed.scheduler.dispose();

    const cancelled = makeHarness();
    const controller = new AbortController();
    const iterator = cancelled.stream(() => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 7 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(), owner, controller.signal, { provider: 'provider-a', model: 'model-a' })[Symbol.asyncIterator]();
    await iterator.next();
    controller.abort();
    await iterator.next();
    await iterator.next();
    expect(receiptCalls.at(-1)).toEqual({ finish: 'aborted', trackingError: false });
    await cancelled.scheduler.dispose();
  });
});
