import { createHash } from 'node:crypto';

const PROJECTION_KEY = 'dsh-workbench-managed-session-history-v1';
const MAX_HISTORY_EVENTS = 20_000;
const MAX_EVENT_BYTES = 2 * 1024 * 1024;

export function createManagedSessionHistoryProjection({ z } = {}) {
  if (!z?.object || !z?.number || !z?.string) throw new Error('managed-session-history-zod-unavailable');
  const stateSchema = z.object({
    version: z.number().int().min(1).max(1),
    firstSeq: z.number().int().nonnegative().nullable(),
    lastSeq: z.number().int().min(-1),
    eventCount: z.number().int().nonnegative(),
    eventDigest: z.string().nullable(),
    prefixDigests: z.array(z.string()),
    requestIds: z.array(z.string()),
    unattributedUserMessageCount: z.number().int().nonnegative(),
    inheritedEventCount: z.number().int().nonnegative(),
    invalidReason: z.string().nullable(),
  }).strict();
  return Object.freeze({
    key: PROJECTION_KEY,
    stateSchema,
    stateVersion: 1,
    init(_header, inheritedEventCount) {
      const inherited = Number.isSafeInteger(inheritedEventCount) && inheritedEventCount >= 0 ? inheritedEventCount : 0;
      const invalidReason = inherited !== inheritedEventCount ? 'inherited-event-count-invalid'
        : _header?.isSeeded === true ? 'forked-session-history-unsupported'
          : null;
      return { version: 1, firstSeq: null, lastSeq: -1, eventCount: 0, eventDigest: null, prefixDigests: [],
        requestIds: [], unattributedUserMessageCount: 0,
        inheritedEventCount: inherited, invalidReason };
    },
    apply(state, event) {
      const seq = event?.seq;
      const type = event?.type;
      if (!Number.isSafeInteger(seq) || seq < 0 || typeof type !== 'string' || !type
        || seq !== state.lastSeq + 1) return { ...state, invalidReason: 'history-event-sequence-invalid' };
      let serialized;
      try { serialized = JSON.stringify(event); } catch {}
      if (typeof serialized !== 'string') return { ...state, invalidReason: 'history-event-digest-invalid' };
      if (state.eventCount >= MAX_HISTORY_EVENTS || Buffer.byteLength(serialized, 'utf8') > MAX_EVENT_BYTES) {
        return { ...state, invalidReason: 'history-event-limit-exceeded' };
      }
      const eventDigest = createHash('sha256').update(JSON.stringify([state.eventDigest, serialized]), 'utf8').digest('hex');
      let requestIds = state.requestIds;
      let unattributedUserMessageCount = state.unattributedUserMessageCount;
      if (type === 'user/message') {
        const source = event.data?.source;
        if (source?.kind === 'user') {
          const requestId = source.rpcId;
          if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 120 || requestIds.includes(requestId)) {
            return { ...state, invalidReason: 'history-request-id-invalid' };
          }
          requestIds = [...requestIds, requestId];
        } else if (!(source?.kind === 'model-selection' && source.form === 'notice')) {
          unattributedUserMessageCount += 1;
        }
      }
      return { ...state, firstSeq: state.firstSeq ?? seq, lastSeq: seq, eventCount: state.eventCount + 1, eventDigest,
        prefixDigests: [...state.prefixDigests, eventDigest], requestIds, unattributedUserMessageCount };
    },
  });
}

export function managedSessionHistoryBoundary(state) {
  if (!state || state.version !== 1 || state.inheritedEventCount !== 0 || state.invalidReason !== null
    || !Number.isSafeInteger(state.lastSeq) || !Number.isSafeInteger(state.eventCount)
    || !Array.isArray(state.prefixDigests) || state.prefixDigests.length !== state.eventCount
    || !Array.isArray(state.requestIds) || !Number.isSafeInteger(state.unattributedUserMessageCount)
    || state.unattributedUserMessageCount < 0
    || (state.eventCount === 0 ? state.firstSeq !== null || state.lastSeq !== -1 || state.eventDigest !== null
      : state.firstSeq !== 0 || state.lastSeq + 1 !== state.eventCount
        || !/^[a-f0-9]{64}$/.test(state.eventDigest ?? ''))) return null;
  return { version: 1, firstSeq: state.firstSeq, lastSeq: state.lastSeq, eventCount: state.eventCount,
    eventDigest: state.eventDigest, requestIds: state.requestIds, unattributedUserMessageCount: state.unattributedUserMessageCount };
}
