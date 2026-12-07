const PROJECTION_VERSION = 4;
const PROJECTION_KEY = 'dsh-workbench-native-task-request-v' + PROJECTION_VERSION;

function copyState(state, updates) {
  return { ...state, ...updates };
}

function eventSequence(event, state) {
  return Number.isSafeInteger(event?.seq) && event.seq >= 0 && event.seq > state.lastSeq;
}

function validRequestId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 120;
}

function isKnownContextMessage(source) {
  return (source?.kind === 'runtime-context' && source.form === 'snapshot')
    || (source?.kind === 'skill-catalog' && source.form === 'catalog')
    || (source?.kind === 'time-context' && source.form === 'snapshot');
}

export function nativeRequestFromInboxEvent(event) {
  if (event?.type !== 'agent/inbox/spliced' || event.data?.target !== 'next-turn'
    || event.data?.start !== 0 || !Number.isSafeInteger(event.seq) || event.seq < 0
    || !Array.isArray(event.data?.inserted)
    || (event.data?.removedCount !== undefined && (!Number.isSafeInteger(event.data.removedCount) || event.data.removedCount < 0))) return null;
  if (event.data.inserted.length === 0) return null;
  if (event.data.inserted.length !== 1) return { ambiguous: true };
  const inserted = event.data.inserted[0];
  const source = inserted?.source;
  if (inserted?.role !== 'user' || source?.kind !== 'user' || !validRequestId(source.rpcId)) return { ambiguous: true };
  return { requestId: source.rpcId, seq: event.seq };
}

export function createNativeTaskRequestProjection({ z } = {}) {
  if (!z?.object || !z?.number || !z?.string || !z?.boolean) throw new Error('native-task-request-zod-unavailable');
  const stateSchema = z.object({
    version: z.number().int().min(PROJECTION_VERSION).max(PROJECTION_VERSION),
    turn: z.number().int().nonnegative().nullable(),
    turnStartSeq: z.number().int().nonnegative().nullable(),
    latestRequestId: z.string().nullable(),
    userMessageSeq: z.number().int().nonnegative().nullable(),
    requestSource: z.enum(['turn-message', 'inbox-splice']).nullable(),
    requestCount: z.number().int().nonnegative(),
    open: z.boolean(),
    closed: z.boolean(),
    ambiguous: z.boolean(),
    forkInherited: z.boolean(),
    forked: z.boolean(),
    inheritedEventCount: z.number().int().nonnegative(),
    lastSeq: z.number().int().min(-1),
    invalidReason: z.string().nullable(),
  }).strict();

  return Object.freeze({
    key: PROJECTION_KEY,
    stateSchema,
    stateVersion: PROJECTION_VERSION,
    init(_header, inheritedEventCount) {
      const inherited = Number.isSafeInteger(inheritedEventCount) && inheritedEventCount > 0 ? inheritedEventCount : 0;
      return { version: PROJECTION_VERSION, turn: null, turnStartSeq: null, latestRequestId: null, userMessageSeq: null, requestSource: null,
        requestCount: 0, open: false, closed: false, ambiguous: false, forkInherited: inherited > 0,
        forked: false, inheritedEventCount: inherited, lastSeq: -1,
        invalidReason: Number.isSafeInteger(inheritedEventCount) && inheritedEventCount >= 0 ? null : 'inherited-event-count-invalid' };
    },
    apply(state, event) {
      if (!['turn/start', 'turn/end', 'user/message', 'agent/inbox/spliced'].includes(event?.type)) return state;
      if (!eventSequence(event, state)) return copyState(state, { invalidReason: 'event-sequence-invalid' });
      if (event.type === 'agent/inbox/spliced') {
        const candidate = nativeRequestFromInboxEvent(event);
        if (!candidate) {
          if (event.data?.target !== 'next-turn') return state;
          if (event.data.start === 0 && Array.isArray(event.data.inserted) && event.data.inserted.length === 0
            && Number.isSafeInteger(event.data.removedCount) && event.data.removedCount >= 0) {
            if (state.open || event.data.removedCount === 0) return copyState(state, { lastSeq: event.seq });
            if (event.data.removedCount === 1 && state.requestSource === 'inbox-splice'
              && state.requestCount === 1 && !state.ambiguous && state.invalidReason === null) {
              return copyState(state, { lastSeq: event.seq, latestRequestId: null, userMessageSeq: null,
                requestSource: null, requestCount: 0, ambiguous: false });
            }
          }
          return copyState(state, { lastSeq: event.seq, invalidReason: state.invalidReason ?? 'inbox-edit-unverified' });
        }
        if (state.open) return copyState(state, { lastSeq: event.seq, invalidReason: 'inbox-splice-during-turn' });
        if (candidate.ambiguous || state.requestSource === 'inbox-splice') return copyState(state, { lastSeq: event.seq,
          requestCount: 2, ambiguous: true, requestSource: 'inbox-splice', invalidReason: 'inbox-request-ambiguous' });
        return copyState(state, { lastSeq: event.seq, latestRequestId: candidate.requestId, userMessageSeq: event.seq,
          requestSource: 'inbox-splice', requestCount: state.requestCount + 1, ambiguous: state.requestCount + 1 > 1 });
      }
      if (event.type === 'turn/start') {
        if (!Number.isSafeInteger(event.data?.turn) || event.data.turn < 0) return copyState(state, { lastSeq: event.seq, invalidReason: 'turn-start-invalid' });
        if (state.open) return copyState(state, { lastSeq: event.seq, invalidReason: 'turn-overlap' });
        const claimedQueuedRequest = state.requestSource === 'inbox-splice' && state.requestCount === 1 && !state.ambiguous
          && state.invalidReason === null;
        return { ...state, turn: event.data.turn, turnStartSeq: event.seq,
          latestRequestId: claimedQueuedRequest ? state.latestRequestId : null,
          userMessageSeq: claimedQueuedRequest ? state.userMessageSeq : null,
          requestSource: claimedQueuedRequest ? 'inbox-splice' : null,
          requestCount: claimedQueuedRequest ? 1 : 0, open: true, closed: false,
          ambiguous: state.ambiguous, lastSeq: event.seq,
          invalidReason: state.invalidReason ?? (state.ambiguous ? 'inbox-request-ambiguous' : null) };
      }
      if (event.type === 'user/message') {
        const source = event.data?.source;
        if (source?.kind === 'model-selection' && source.form === 'notice') return state;
        if (isKnownContextMessage(source)) return state;
        if (!state.open) return copyState(state, { lastSeq: event.seq, invalidReason: 'user-message-outside-turn' });
        // DSH inserts this notice on the next step of the open turn, without a new user RPC.
        if (state.requestCount === 1 && state.invalidReason === null && event.data?.role === 'user'
          && source?.kind === 'repeat-tool-reminder' && source.form === 'notice' && !Object.hasOwn(source, 'rpcId')
          && typeof source.summary === 'string' && /^[\w.-]+ × [1-9]\d*$/u.test(source.summary)) {
          return copyState(state, { lastSeq: event.seq });
        }
        if (source?.kind !== 'user' || !validRequestId(source.rpcId)) {
          return copyState(state, { lastSeq: event.seq, invalidReason: 'user-request-source-invalid' });
        }
        const requestCount = state.requestCount + 1;
        const queuedMatch = state.requestSource === 'inbox-splice' && state.requestCount === 1
          && state.latestRequestId === source.rpcId;
        return copyState(state, { lastSeq: event.seq, latestRequestId: source.rpcId, userMessageSeq: event.seq,
          requestSource: 'turn-message', requestCount: queuedMatch ? 1 : requestCount,
          ambiguous: queuedMatch ? state.ambiguous : requestCount > 1 });
      }
      if (!state.open || !Number.isSafeInteger(event.data?.turn) || event.data.turn !== state.turn) {
        return copyState(state, { lastSeq: event.seq, invalidReason: 'turn-end-mismatch' });
      }
      return copyState(state, { lastSeq: event.seq, open: false, closed: true,
        latestRequestId: null, userMessageSeq: null, requestSource: null, requestCount: 0, ambiguous: false,
        forked: state.forked || event.data?.reason?.kind === 'forked' });
    },
  });
}

function validProjectionState(state) {
  return state && state.version === PROJECTION_VERSION && Number.isSafeInteger(state.turn) && state.turn >= 0
    && Number.isSafeInteger(state.turnStartSeq) && state.turnStartSeq >= 0
    && (state.latestRequestId === null || validRequestId(state.latestRequestId))
    && (state.requestSource === null || ['turn-message', 'inbox-splice'].includes(state.requestSource))
    && (state.userMessageSeq === null || Number.isSafeInteger(state.userMessageSeq))
    && Number.isSafeInteger(state.requestCount) && state.requestCount >= 0
    && typeof state.open === 'boolean' && typeof state.closed === 'boolean'
    && state.open !== state.closed
    && typeof state.ambiguous === 'boolean' && typeof state.forkInherited === 'boolean'
    && typeof state.forked === 'boolean' && Number.isSafeInteger(state.inheritedEventCount)
    && Number.isSafeInteger(state.lastSeq) && state.lastSeq >= state.turnStartSeq
    && state.ambiguous === (state.requestCount > 1)
    && (state.requestCount === 0 ? state.latestRequestId === null && state.userMessageSeq === null && state.requestSource === null
      : state.latestRequestId !== null && state.userMessageSeq !== null && state.requestSource !== null)
    && state.invalidReason === null;
}

function denied(reason) {
  return { authorized: false, reason };
}

export function authorizeCurrentNativeTaskRequest({ agent, agentRegistry, handoff, sessionId, requestId, promptIntentAt, projectionState } = {}) {
  if (!agent || typeof agentRegistry?.get !== 'function' || agentRegistry.get(sessionId) !== agent
    || agent.id !== sessionId || agent.session?.id !== sessionId) return denied('agent-handle-unregistered');
  const execution = handoff?.execution;
  if (!handoff?.id || !validRequestId(requestId) || !['starting', 'running'].includes(execution?.status)
    || execution.sessionId !== sessionId || execution.requestId !== requestId
    || typeof promptIntentAt !== 'string' || !promptIntentAt || execution.promptIntentAt !== promptIntentAt
    || execution.promptIntentSessionId !== sessionId || execution.promptIntentRequestId !== requestId) {
    return denied('task-request-binding-mismatch');
  }
  if (!validProjectionState(projectionState)) return denied('native-request-projection-invalid');
  if (projectionState.forkInherited || projectionState.forked) return denied('native-request-projection-forked');
  if (!projectionState.open || projectionState.closed) return denied('native-request-turn-not-open');
  if (projectionState.invalidReason !== null || projectionState.ambiguous || projectionState.requestCount > 1) {
    return denied('native-request-turn-ambiguous');
  }
  if (projectionState.requestCount !== 1) return denied('native-request-turn-not-appended');
  if (projectionState.latestRequestId !== requestId || projectionState.userMessageSeq === null
    || (projectionState.requestSource === 'turn-message' && projectionState.userMessageSeq <= projectionState.turnStartSeq)
    || (projectionState.requestSource === 'inbox-splice' && projectionState.userMessageSeq >= projectionState.turnStartSeq)
    || projectionState.userMessageSeq > projectionState.lastSeq) {
    return denied('native-request-turn-mismatch');
  }
  return { authorized: true, turn: projectionState.turn, turnStartSeq: projectionState.turnStartSeq,
    userMessageSeq: projectionState.userMessageSeq, lastSeq: projectionState.lastSeq, requestId };
}
