import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { authorizeCurrentNativeTaskRequest, createNativeTaskRequestProjection, nativeRequestFromInboxEvent } from '../src/host/native-task-request-identity.mjs';

const sessionId = 'native-session-1';
const requestId = 'request-current';
const promptIntentAt = '2026-11-12T03:00:00.000Z';

function fixture({ status = 'starting', inheritedEventCount = 0 } = {}) {
  const projection = createNativeTaskRequestProjection({ z });
  let state = projection.init({ sessionId }, inheritedEventCount);
  const agent = { id: sessionId, session: { id: sessionId } };
  const agentRegistry = { get: (id) => id === sessionId ? agent : null };
  const handoff = { id: 'task-1', execution: { status, sessionId, requestId, promptIntentAt,
    promptIntentSessionId: sessionId, promptIntentRequestId: requestId } };
  const apply = (event) => { state = projection.apply(state, event); return state; };
  const authorize = (overrides = {}) => authorizeCurrentNativeTaskRequest({ agent, agentRegistry, handoff, sessionId,
    requestId, promptIntentAt, projectionState: state, ...overrides });
  const start = (seq = 1, turn = 1) => apply({ type: 'turn/start', seq, data: { turn } });
  const message = (rpcId = requestId, seq = state.lastSeq + 1) => apply({ type: 'user/message', seq,
    data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'synthetic body omitted by projection' }] } });
  return { projection, agent, agentRegistry, handoff, apply, authorize, start, message, get state() { return state; } };
}

describe('native task request identity projection', () => {
  it('does not authorize before the current prompt has appended a request message', () => {
    const f = fixture();
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-projection-invalid' });
    f.start();
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-not-appended' });
  });

  it('authorizes the matching appended request while its first prompt turn remains open', () => {
    const f = fixture();
    f.start();
    f.message(requestId, 2);
    expect(f.authorize()).toEqual({ authorized: true, turn: 1, turnStartSeq: 1,
      userMessageSeq: 2, lastSeq: 2, requestId });
  });

  it('claims the exact queued user RPC when DSH starts its turn after inbox splice', () => {
    const f = fixture();
    const queued = { type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-turn', start: 0,
      inserted: [{ role: 'user', source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'omitted' }] }] } };
    expect(nativeRequestFromInboxEvent(queued)).toEqual({ requestId, seq: 3 });
    expect(nativeRequestFromInboxEvent({ ...queued, data: { ...queued.data, removedCount: '0' } })).toBeNull();
    f.apply(queued);
    f.start(4);
    expect(f.authorize()).toEqual({ authorized: true, turn: 1, turnStartSeq: 4,
      userMessageSeq: 3, lastSeq: 4, requestId });
  });

  it('keeps the request authorized across known DSH context messages before its user event', () => {
    const f = fixture({ status: 'running' });
    f.apply({ type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-turn', start: 0,
      inserted: [{ role: 'user', source: { kind: 'user', rpcId: requestId }, content: [] }] } });
    f.start(4);
    f.apply({ type: 'agent/inbox/spliced', seq: 5, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } });
    f.message(requestId, 8);
    for (const [seq, source] of [
      [9, { kind: 'runtime-context', form: 'snapshot' }],
      [10, { kind: 'skill-catalog', form: 'catalog' }],
      [11, { kind: 'time-context', form: 'snapshot' }],
    ]) f.apply({ type: 'user/message', seq, data: { source, content: [] } });
    expect(f.state.invalidReason).toBeNull();
    expect(f.authorize()).toMatchObject({ authorized: true, requestId });
  });

  it('uses a v4 key and schema so cached v3 projections are rebuilt', () => {
    const f = fixture();
    expect(f.projection.key).toBe('dsh-workbench-native-task-request-v4');
    expect(f.projection.stateVersion).toBe(4);
    expect(f.state.version).toBe(4);
    expect(f.projection.stateSchema.safeParse({ ...f.state, version: 3 }).success).toBe(false);
  });

  it('keeps the exact request open when DSH inserts its repeat-tool notice during a later step', () => {
    const f = fixture({ status: 'running' });
    const source = { kind: 'repeat-tool-reminder', form: 'notice', summary: 'read × 3' };
    f.start();
    f.message(requestId, 2);
    f.apply({ type: 'agent/inbox/spliced', seq: 3,
      data: { target: 'next-step', start: 0, inserted: [{ role: 'user', source }] } });
    f.apply({ type: 'agent/inbox/spliced', seq: 4, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } });
    f.apply({ type: 'user/message', seq: 5, data: { role: 'user', source, content: [] } });
    expect(f.authorize()).toMatchObject({ authorized: true, requestId, userMessageSeq: 2, lastSeq: 5 });
    f.message('another-request', 6);
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-ambiguous' });
  });

  it.each([{ rpcId: 'another-request' }, { rpcId: '' }, { rpcId: null }, { form: 'snapshot' }, { summary: 'unrecognized summary' }])(
    'rejects a repeat-tool message with mismatched source shape %j', (overrides) => {
      const f = fixture({ status: 'running' });
      f.start();
      f.message(requestId, 2);
      f.apply({ type: 'user/message', seq: 3, data: { role: 'user',
        source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'read × 3', ...overrides }, content: [] } });
      expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-projection-invalid' });
    },
  );

  it('does not establish a request from a repeat-tool notice on its own', () => {
    const f = fixture();
    f.start();
    f.apply({ type: 'user/message', seq: 2, data: { role: 'user',
      source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'read × 3' }, content: [] } });
    expect(f.authorize()).toMatchObject({ authorized: false });
  });

  it('rejects a repeat-tool notice replayed at the same event sequence', () => {
    const f = fixture({ status: 'running' });
    f.start();
    f.message(requestId, 2);
    const notice = { type: 'user/message', seq: 3, data: { role: 'user',
      source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'read × 3' }, content: [] } };
    f.apply(notice);
    f.apply(notice);
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-projection-invalid' });
  });

  it('rejects unknown and additional user message sources', () => {
    const unknown = fixture({ status: 'running' });
    unknown.start();
    unknown.message(requestId, 2);
    unknown.apply({ type: 'user/message', seq: 3, data: { source: { kind: 'unrecognized-context' }, content: [] } });
    expect(unknown.authorize()).toMatchObject({ authorized: false, reason: 'native-request-projection-invalid' });

    const extraUser = fixture({ status: 'running' });
    extraUser.start();
    extraUser.message(requestId, 2);
    extraUser.message('request-extra', 3);
    expect(extraUser.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-ambiguous' });
  });

  it('clears a queued candidate when it is removed before turn start', () => {
    const f = fixture();
    f.apply({ type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 0,
      inserted: [{ role: 'user', source: { kind: 'user', rpcId: requestId } }] } });
    f.apply({ type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } });
    f.start(4);
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-not-appended' });
  });

  it('accepts the same request after queue claim and consumption, but rejects repeated user events', () => {
    const f = fixture();
    f.apply({ type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 0,
      inserted: [{ role: 'user', source: { kind: 'user', rpcId: requestId } }] } });
    f.start(3);
    f.apply({ type: 'agent/inbox/spliced', seq: 4, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } });
    f.message(requestId, 5);
    expect(f.authorize()).toMatchObject({ authorized: true, requestId });
    f.message(requestId, 6);
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-ambiguous' });
  });

  it('keeps ambiguous queued requests denied across turn start', () => {
    const f = fixture();
    f.apply({ type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 0, removedCount: 0,
      inserted: [{ role: 'user', source: { kind: 'user', rpcId: requestId } },
        { role: 'user', source: { kind: 'user', rpcId: 'other' } }] } });
    f.start(3);
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-projection-invalid' });
  });

  it('rejects ambiguous inbox inserts and does not carry requests across another turn', () => {
    const ambiguous = fixture();
    const event = { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 0,
      inserted: [{ role: 'user', source: { kind: 'user', rpcId: requestId } }, { role: 'user', source: { kind: 'user', rpcId: 'other' } }] } };
    expect(nativeRequestFromInboxEvent(event)).toEqual({ ambiguous: true });
    ambiguous.apply(event);
    ambiguous.start(3);
    expect(ambiguous.authorize()).toMatchObject({ authorized: false });
    const unrelated = fixture();
    unrelated.apply({ ...event, data: { ...event.data, inserted: [{ role: 'user', source: { kind: 'user', rpcId: requestId } }] } });
    unrelated.start(3);
    unrelated.apply({ type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } });
    unrelated.start(5, 2);
    expect(unrelated.authorize()).toMatchObject({ authorized: false });
  });

  it('keeps the exact open request authorized on a later running step', () => {
    const f = fixture({ status: 'running' });
    f.start();
    f.message(requestId, 2);
    expect(f.authorize()).toMatchObject({ authorized: true, turn: 1, requestId });
  });
  it('does not regain authorization after removing only part of an ambiguous queue', () => {
    const f = fixture();
    const user = (rpcId) => ({ role: 'user', source: { kind: 'user', rpcId } });
    f.apply({ type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, inserted: [user(requestId), user('other')] } });
    f.apply({ type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } });
    f.apply({ type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-turn', start: 0, inserted: [user(requestId)] } });
    f.start(4);
    expect(f.authorize().authorized).toBe(false);
  });
  it.each([{ start: 1 }, { start: 0, removedCount: '0' }])('does not keep a unique claim after unsupported next-turn edit %j', (edit) => {
    const f = fixture();
    const user = (rpcId) => ({ role: 'user', source: { kind: 'user', rpcId } });
    f.apply({ type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, inserted: [user(requestId)] } });
    f.apply({ type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', ...edit, inserted: [user('other')] } });
    f.start(3);
    expect(f.authorize().authorized).toBe(false);
  });

  it('ignores the DSH model-selection notice without treating it as an RPC', () => {
    const f = fixture({ status: 'running' });
    f.start();
    f.message(requestId, 2);
    const beforeNotice = f.state;
    expect(f.apply({ type: 'user/message', seq: 3,
      data: { source: { kind: 'model-selection', form: 'notice', summary: 'model switch' }, content: [] } })).toBe(beforeNotice);
    expect(f.authorize()).toMatchObject({ authorized: true, turn: 1, userMessageSeq: 2, requestId });

    const noticeOnly = fixture({ status: 'starting' });
    noticeOnly.start();
    noticeOnly.apply({ type: 'user/message', seq: 2,
      data: { source: { kind: 'model-selection', form: 'notice' }, content: [] } });
    expect(noticeOnly.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-not-appended' });
  });

  it('rejects a second RPC request mixed into the current turn', () => {
    const f = fixture({ status: 'running' });
    f.start();
    f.message(requestId, 2);
    f.message('request-other', 3);
    expect(f.state.ambiguous).toBe(true);
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-ambiguous' });
  });

  it('rejects a closed turn even when it belongs to the bound request', () => {
    const f = fixture({ status: 'running' });
    f.start();
    f.message(requestId, 2);
    f.apply({ type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } });
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-not-open' });
  });

  it('rejects an old request ID and a changed task/session/request binding', () => {
    const f = fixture({ status: 'running' });
    f.start();
    f.message('request-old', 2);
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-turn-mismatch' });
    f.message(requestId, 3);
    expect(f.authorize({ requestId: 'request-old' })).toMatchObject({ authorized: false, reason: 'task-request-binding-mismatch' });
  });

  it('rejects a lookalike agent that is not the currently registered handle', () => {
    const f = fixture({ status: 'running' });
    f.start();
    f.message(requestId, 2);
    const lookalike = { id: sessionId, session: { id: sessionId } };
    expect(f.authorize({ agent: lookalike })).toMatchObject({ authorized: false, reason: 'agent-handle-unregistered' });
  });

  it('rejects inherited and forked projections', () => {
    const inherited = fixture({ status: 'running', inheritedEventCount: 1 });
    inherited.start();
    inherited.message(requestId, 2);
    expect(inherited.authorize()).toMatchObject({ authorized: false, reason: 'native-request-projection-forked' });

    const forked = fixture({ status: 'running' });
    forked.start();
    forked.message(requestId, 2);
    forked.apply({ type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'forked' } } });
    forked.start(4, 2);
    forked.message(requestId, 5);
    expect(forked.authorize()).toMatchObject({ authorized: false, reason: 'native-request-projection-forked' });
  });

  it('returns the same state object for unrelated events and rejects malformed event order', () => {
    const f = fixture();
    const initial = f.state;
    expect(f.apply({ type: 'assistant/message', seq: 1, data: {} })).toBe(initial);
    f.start(2);
    f.apply({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } });
    expect(f.authorize()).toMatchObject({ authorized: false, reason: 'native-request-projection-invalid' });
  });
});
