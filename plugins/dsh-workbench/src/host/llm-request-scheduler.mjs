import { randomUUID } from 'node:crypto';

const SLOT_POOL = Symbol.for('@local/dsh-workbench/llm-request-slots/v1');
const OBSERVATION_LIMIT = 100;
const ROUTE_PART = /^[\p{L}\p{N}._:/+-]{1,128}$/u;

function terminalReason(error, signal, fallback) {
  if (signal?.aborted || error?.name === 'AbortError') return 'aborted';
  if (error?.message === 'native-text-model-request-not-authorized') return 'authorization-denied';
  if (error?.message === 'workbench-llm-scheduler-disposed') return 'scope-disposed';
  if (error?.message === 'workbench-llm-agent-identity-changed') return 'identity-changed';
  if (error?.message === 'workbench-llm-stream-not-async-iterable') return 'stream-invalid';
  return fallback;
}

function finishStatusFromChunk(chunk) {
  const kind = chunk?.reason?.kind;
  if (['stop','tool-calls','max-tokens'].includes(kind)) return 'completed';
  if (kind === 'error') return 'error';
  if (kind === 'aborted') return 'aborted';
  return 'unknown';
}

function verifiedModelRoute(value) {
  if (!value || value.verified !== true) return null;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (!ROUTE_PART.test(provider) || !ROUTE_PART.test(model) || /:\/\//.test(provider) || /:\/\//.test(model)) return null;
  return { provider, model };
}

function authorizedModelRoute(authorization, options) {
  if (typeof authorization?.authorizationId !== 'string' || !authorization.authorizationId) return null;
  return verifiedModelRoute({ verified: true, provider: options?.provider, model: options?.model });
}

function channelKey(route) {
  return route ? JSON.stringify([route.provider, route.model]) : null;
}

function outcomeFor(reason) {
  if (reason === 'completed') return 'completed';
  if (reason === 'authorization-denied') return 'rejected';
  if (['aborted', 'consumer-stopped', 'scope-disposed'].includes(reason)) return 'cancelled';
  return 'failed';
}

function newAggregate(channel = null) {
  return { ...(channel ? { ...channel } : {}), count: 0, outcomes: { completed: 0, rejected: 0, cancelled: 0, failed: 0 },
    queueWaitMs: { count: 0, total: 0, max: 0 }, streamSlotHeldMs: { count: 0, total: 0, max: 0 }, queued: 0, active: 0 };
}

function addLatency(aggregate, key, value) {
  if (!Number.isFinite(value)) return;
  const metric = aggregate[key];
  metric.count += 1;
  metric.total += value;
  metric.max = Math.max(metric.max, value);
}

function finishAggregate(aggregate) {
  return { ...aggregate, queueWaitMs: { ...aggregate.queueWaitMs,
    average: aggregate.queueWaitMs.count ? aggregate.queueWaitMs.total / aggregate.queueWaitMs.count : null },
  streamSlotHeldMs: { ...aggregate.streamSlotHeldMs,
    average: aggregate.streamSlotHeldMs.count ? aggregate.streamSlotHeldMs.total / aggregate.streamSlotHeldMs.count : null } };
}

export function createRequestSlotPool(limit = 1) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid-llm-request-slot-limit');
  let active = 0;
  const waiting = [];
  const observations = [];
  const queuedByChannel = new Map();
  const activeByChannel = new Map();
  let unattributedQueued = 0;

  const changeCount = (map, key, delta) => {
    if (key === null) return;
    const next = (map.get(key)?.count ?? 0) + delta;
    if (next > 0) map.set(key, { ...map.get(key), count: next });
    else map.delete(key);
  };
  const queuedChange = (route, delta) => {
    const key = channelKey(route);
    if (key === null) unattributedQueued = Math.max(0, unattributedQueued + delta);
    else changeCount(queuedByChannel, key, delta);
  };

  const pump = () => {
    while (active < limit && waiting.length) {
      const item = waiting.shift();
      item.signal?.removeEventListener('abort', item.onAbort);
      queuedChange(item.channel, -1);
      if (item.scope.disposed) {
        item.reject(new Error('workbench-llm-scheduler-disposed'));
        continue;
      }
      if (item.signal?.aborted) {
        item.reject(item.signal.reason ?? Object.assign(new Error('llm-request-aborted'), { name: 'AbortError' }));
        continue;
      }
      active += 1;
      let released = false;
      item.resolve(() => {
        if (released) return;
        released = true;
        active -= 1;
        pump();
      });
    }
  };

  return {
    createScope() {
      return { disposed: false };
    },
    acquire(scope, signal, channel = null) {
      if (scope.disposed) return Promise.reject(new Error('workbench-llm-scheduler-disposed'));
      if (signal?.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error('llm-request-aborted'), { name: 'AbortError' }));
      return new Promise((resolve, reject) => {
        const item = { scope, signal, resolve, reject, channel, onAbort: null };
        item.onAbort = () => {
          const index = waiting.indexOf(item);
          if (index < 0) return;
          waiting.splice(index, 1);
          queuedChange(item.channel, -1);
          signal.removeEventListener('abort', item.onAbort);
          reject(signal.reason ?? Object.assign(new Error('llm-request-aborted'), { name: 'AbortError' }));
          pump();
        };
        signal?.addEventListener('abort', item.onAbort, { once: true });
        waiting.push(item);
        queuedChange(item.channel, 1);
        pump();
      });
    },
    disposeScope(scope) {
      if (scope.disposed) return;
      scope.disposed = true;
      for (let index = waiting.length - 1; index >= 0; index -= 1) {
        if (waiting[index].scope !== scope) continue;
        const [item] = waiting.splice(index, 1);
        queuedChange(item.channel, -1);
        item.signal?.removeEventListener('abort', item.onAbort);
        item.reject(new Error('workbench-llm-scheduler-disposed'));
      }
      pump();
    },
    status() {
      return { active, queued: waiting.length, limit };
    },
    recordObservation(observation) {
      observations.push({ ...observation, ...(observation.channel ? { channel: { ...observation.channel } } : {}) });
      if (observations.length > OBSERVATION_LIMIT) observations.splice(0, observations.length - OBSERVATION_LIMIT);
    },
    markChannelActive(channel) {
      const key = channelKey(channel);
      if (key === null) return () => {};
      changeCount(activeByChannel, key, 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        changeCount(activeByChannel, key, -1);
      };
    },
    diagnostics() {
      const routes = new Map();
      const get = (route) => {
        const key = channelKey(route);
        if (!routes.has(key)) routes.set(key, newAggregate(route));
        return routes.get(key);
      };
      const unattributed = newAggregate();
      for (const item of observations) {
        const aggregate = item.channel ? get(item.channel) : unattributed;
        aggregate.count += 1;
        aggregate.outcomes[outcomeFor(item.terminalReason)] += 1;
        addLatency(aggregate, 'queueWaitMs', item.queueWaitMs);
        addLatency(aggregate, 'streamSlotHeldMs', item.streamSlotHeldMs);
      }
      for (const [key, entry] of queuedByChannel) {
        const [provider, model] = JSON.parse(key);
        get({ provider, model }).queued = entry.count;
      }
      for (const [key, entry] of activeByChannel) {
        const [provider, model] = JSON.parse(key);
        get({ provider, model }).active = entry.count;
      }
      const status = this.status();
      for (const aggregate of routes.values()) aggregate.active = aggregate.active || 0;
      unattributed.queued = unattributedQueued;
      unattributed.active = Math.max(0, status.active - [...activeByChannel.values()].reduce((sum, item) => sum + item.count, 0));
      return { ...status, observations: observations.map((item) => ({ ...item, ...(item.channel ? { channel: { ...item.channel } } : {}) })),
        observationWindowLimit: OBSERVATION_LIMIT,
        modelRoutes: [...routes.values()].map(finishAggregate).sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)),
        unattributed: finishAggregate(unattributed) };
    },
  };
}

function sharedPool() {
  globalThis[SLOT_POOL] ??= createRequestSlotPool(1);
  return globalThis[SLOT_POOL];
}

function sessionIdOf(agent) {
  const id = agent?.session?.header?.id;
  return typeof id === 'string' && id ? id : null;
}

function parentSessionIdOf(agent) {
  const id = agent?.session?.header?.parentSession;
  return typeof id === 'string' && id ? id : null;
}

function assertLiveAgent(agents, agent, sessionId) {
  if (!agent || typeof agent.id !== 'string' || agents.get(agent.id) !== agent || sessionIdOf(agent) !== sessionId) {
    throw new Error('workbench-llm-agent-identity-changed');
  }
}

function isWorkbenchAgentOrDescendant(agents, store, agent, isAdditionalManagedAgent = () => false) {
  const seen = new Set();
  let current = agent;
  while (current) {
    const sessionId = sessionIdOf(current);
    if (!sessionId || seen.has(sessionId)) return false;
    seen.add(sessionId);
    if (current === agent && agent.id === sessionId && agents.get(sessionId) === agent
      && isAdditionalManagedAgent(agent, sessionId) === true) return true;
    if (store.isWorkbenchSession(sessionId)) {
      assertLiveAgent(agents, agent, sessionIdOf(agent));
      return true;
    }

    const parentSessionId = parentSessionIdOf(current);
    if (!parentSessionId || seen.has(parentSessionId)) return false;
    if (store.isWorkbenchSession(parentSessionId)) {
      assertLiveAgent(agents, agent, sessionIdOf(agent));
      return true;
    }
    const parent = agents.get(parentSessionId);
    if (!parent) return false;
    assertLiveAgent(agents, parent, parentSessionId);
    current = parent;
  }
  return false;
}

function scheduledStream(next, pool, scope, signal, isClosing, validate, authorizeModelRequest,
  resolveVerifiedModelRoute, options, usageObserver = null, now = () => performance.now(), nowIso = () => new Date().toISOString()) {
  return (async function* () {
    const queuedMono = now();
    const queuedAt = nowIso();
    let channel = null;
    try {
      const expectedRoute = verifiedModelRoute(resolveVerifiedModelRoute?.({ agent: options?.agent, options }));
      if (expectedRoute?.provider === options?.provider && expectedRoute?.model === options?.model) channel = expectedRoute;
    } catch {}
    let release;
    let releaseChannel;
    let acquiredMono = null;
    let acquiredAt = null;
    let reason = 'queue-error';
    try {
      release = await pool.acquire(scope, signal, channel);
    } catch (error) {
      channel = null;
      reason = terminalReason(error, signal, 'queue-error');
      const releasedMono = now();
      pool.recordObservation?.({ queuedAt, acquiredAt, releasedAt: nowIso(), queueWaitMs: Math.max(0, releasedMono - queuedMono),
        streamSlotHeldMs: null, terminalReason: reason, ...(channel ? { channel } : {}) });
      throw error;
    }
    acquiredMono = now();
    acquiredAt = nowIso();
    reason = 'consumer-stopped';
    let authorizationPassed = false;
    let usageAttemptStarted = false;
    let usageTrackingError = false;
    let streamFinishStatus = 'unknown';
    let finishChunks = 0;
    let attemptId = null;
    let dispatchedMono = null;
    let finishObservedMilliseconds = null;
    let postFinishData = false;
    try {
      if (scope.disposed || isClosing()) throw new Error('workbench-llm-scheduler-disposed');
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('llm-request-aborted'), { name: 'AbortError' });
      if (!validate()) throw new Error('workbench-llm-agent-identity-changed');
      attemptId = randomUUID();
      const authorization = await authorizeModelRequest({ agent: options?.agent, options }, attemptId);
      if (scope.disposed || isClosing()) throw new Error('workbench-llm-scheduler-disposed');
      if (authorization?.authorized !== true) {
        channel = null;
        throw new Error('native-text-model-request-not-authorized');
      }
      authorizationPassed = true;
      if (authorization?.modelUsageBinding && usageObserver?.start) {
        try { usageAttemptStarted = usageObserver.start(attemptId, authorization.modelUsageBinding, Math.max(0, acquiredMono - queuedMono)) === true; }
        catch { usageTrackingError = true; }
      }
      if (usageAttemptStarted) {
        usageObserver.track(attemptId, () => usageObserver.finish(attemptId, { finish: 'unknown', trackingError: usageTrackingError }));
      }
      const authorizedRoute = authorizedModelRoute(authorization, options);
      channel = channel && authorizedRoute
        && channel.provider === authorizedRoute.provider && channel.model === authorizedRoute.model
        ? channel : authorizedRoute;
      releaseChannel = pool.markChannelActive?.(channel);
      if (usageAttemptStarted) dispatchedMono = now();
      const stream = next();
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
        throw new Error('workbench-llm-stream-not-async-iterable');
      }
      for await (const chunk of stream) {
        if (finishChunks > 0 && !['usage', 'finish'].includes(chunk?.type)) postFinishData = true;
        if (usageAttemptStarted && chunk?.type === 'usage' && usageObserver?.observe) {
          try {
            if (usageObserver.observe(attemptId, chunk.usage) !== true) usageTrackingError = true;
          } catch { usageTrackingError = true; }
        }
        if (chunk?.type === 'finish') {
          finishChunks += 1;
          streamFinishStatus = finishChunks === 1 ? finishStatusFromChunk(chunk) : 'unknown';
          if (usageAttemptStarted) {
            const elapsed = now() - dispatchedMono;
            finishObservedMilliseconds = finishChunks === 1 && Number.isFinite(elapsed) && elapsed > 0
              && elapsed <= Number.MAX_SAFE_INTEGER ? elapsed : null;
          }
        }
        yield chunk;
      }
      reason = signal?.aborted ? 'aborted' : 'completed';
    } catch (error) {
      if (!authorizationPassed) channel = null;
      reason = terminalReason(error, signal, 'stream-error');
      throw error;
    } finally {
      const releasedMono = now();
      if (usageAttemptStarted && usageObserver?.finish) {
        try {
          const finish = reason === 'completed' ? streamFinishStatus : reason === 'aborted' ? 'aborted' : 'unknown';
          if (usageObserver.finish(attemptId, { finish, trackingError: usageTrackingError,
            ...(finish === 'completed' && !usageTrackingError && !postFinishData && finishObservedMilliseconds !== null
              ? { observedMilliseconds: finishObservedMilliseconds } : {}) }) !== true) {
            usageTrackingError = true;
          }
        } catch {}
      }
      releaseChannel?.();
      release();
      pool.recordObservation?.({ queuedAt, acquiredAt, releasedAt: nowIso(),
        queueWaitMs: Math.max(0, acquiredMono - queuedMono),
        streamSlotHeldMs: Math.max(0, releasedMono - acquiredMono), terminalReason: reason, ...(channel ? { channel } : {}) });
    }
  })();
}

export function installWorkbenchLlmRequestScheduler(ctx, store, { pool = sharedPool(), now = () => performance.now(), nowIso = () => new Date().toISOString(), isAdditionalManagedAgent = () => false,
  authorizeModelRequest = null, resolveVerifiedModelRoute = null } = {}) {
  const hasNativeAuthorizer = typeof authorizeModelRequest === 'function';
  const authorize = authorizeModelRequest ?? (async ({ agent }) => store?.isNativeTextControlledSession?.(agent?.session?.id)
    ? { authorized: false, covered: true } : { authorized: true, covered: false });
  const scope = pool.createScope();
  const openUsage = new Map();
  const usageObserver = {
    start: (attemptId, binding, modelQueueMilliseconds) => store?.recordNativeModelUsageAttempt?.({ attemptId, binding, modelQueueMilliseconds }) ?? false,
    observe: (attemptId, usage) => !openUsage.has(attemptId) || store?.recordNativeModelUsageChunk?.(attemptId, usage) === true,
    track: (attemptId, finalize) => openUsage.set(attemptId, finalize),
    finish(attemptId, result) {
      if (!openUsage.delete(attemptId)) return true;
      return store?.finishNativeModelUsageAttempt?.(attemptId, result) ?? false;
    },
  };
  let closing = false;
  let installed = false;
  const fiber = ctx.inject(['llm', 'agents'], ({ agents }) => {
    let active = true;
    const unregister = ctx.on('llm/stream', (options, next) => {
      if (!active) return next();
      const agent = agents.currentInitiator();
      if (agent === undefined) return next();
      const managed = isWorkbenchAgentOrDescendant(agents, store, agent, isAdditionalManagedAgent);
      if (!managed) return next();
      if (closing || scope.disposed) throw new Error('workbench-llm-scheduler-disposed');
      return scheduledStream(next, pool, scope, options?.signal, () => closing,
        () => isWorkbenchAgentOrDescendant(agents, store, agent, isAdditionalManagedAgent),
        (request, attemptId) => authorize({ agent, options }, attemptId),
        (request) => resolveVerifiedModelRoute?.(request), { ...options, agent }, usageObserver, now, nowIso);
    });
    installed = true;
    return () => {
      active = false;
      installed = false;
      unregister();
    };
  });

  return {
    isReady() { return installed && !closing; },
    isNativeAuthorizationReady() { return installed && hasNativeAuthorizer && !closing; },
    status() {
      return { ...pool.status(), coverage: 'managed-agent-llm-stream' };
    },
    diagnostics() {
      const diagnostics = pool.diagnostics?.() ?? pool.status();
      const measurementAvailable = typeof pool.recordObservation === 'function' && typeof pool.diagnostics === 'function';
      return { ...diagnostics, coverage: 'managed-agent-llm-stream', measurementAvailable,
        ...(measurementAvailable ? {} : { measurementUnavailableReason: 'shared-pool-observation-unsupported' }) };
    },
    async dispose() {
      if (closing) return;
      closing = true;
      pool.disposeScope(scope);
      await fiber.dispose();
    },
    finalizeOpenUsage() {
      // Run before closing SQLite. Only this scheduler's unfinished streams have entries here.
      for (const finalize of openUsage.values()) {
        try { finalize(); } catch {}
      }
    },
  };
}
