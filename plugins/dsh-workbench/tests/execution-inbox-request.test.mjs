import { describe, expect, it } from 'vitest';
import { createEventCollector, HandoffExecutor } from '../src/host/execution.mjs';

const requestId = 'synthetic-inbox-request';
const inbox = (ids = [requestId], seq = 3) => ({ type: 'agent/inbox/spliced', seq,
  data: { target: 'next-turn', start: 0, inserted: ids.map((rpcId) => ({ role: 'user', source: { kind: 'user', rpcId }, content: [] })) } });
const start = { type: 'turn/start', seq: 4, data: { turn: 1 } };
const removed = { type: 'agent/inbox/spliced', seq: 5, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } };
const end = (kind = 'error', error = { code: 'UNKNOWN', message: 'native-text-model-request-not-authorized' }) => ({
  type: 'turn/end', seq: 8, data: { turn: 1, reason: { kind, error } },
});
function fixture() {
  const completed = [], failed = [], interrupted = [];
  const collect = createEventCollector({ requestId, snapshot: { card: { metrics: [] } },
    complete: async (...args) => completed.push(args), fail: async (...args) => failed.push(args),
    interrupt: async (...args) => interrupted.push(args) });
  return { collect, completed, failed, interrupted };
}
describe('RC5 inbox request terminal collection', () => {
  it('reports exhausted workflow requests without implying an unusable model route', async () => {
    const f = fixture();
    for (const event of [inbox(), start, removed]) await f.collect(event);
    await f.collect(end('error', { code: 'UNKNOWN', message: 'native-text-model-request-budget-exhausted' }));
    expect(f.failed).toHaveLength(1);
    expect(f.failed[0][0]).toContain('模型请求额度已用尽');
    expect(f.failed[0][0]).not.toContain('授权校验未通过');
    expect(f.failed[0][1].internalNativeError).toBe('native-text-model-request-budget-exhausted');
    expect(f.completed).toEqual([]);
  });

  it('settles the observed pre-user-message route rejection instead of leaving the task running', async () => {
    const f = fixture();
    for (const event of [inbox(), start, removed]) await f.collect(event);
    expect(await f.collect(end())).toBe(true);
    expect(f.failed).toHaveLength(1);
    expect(f.failed[0][0]).toContain('native-text-model-request-not-authorized');
    expect(f.failed[0][1]).toMatchObject({ reasonKind: 'error', code: 'UNKNOWN', internalNativeError: 'native-text-model-request-not-authorized' });
    expect(f.completed).toEqual([]);
  });
  it('shows only allowlisted internal Native errors, never arbitrary provider error text', async () => {
    const f = fixture();
    await f.collect(start);
    await f.collect({ type: 'user/message', seq: 6, data: { source: { kind: 'user', rpcId: requestId } } });
    await f.collect(end('error', { code: 'UPSTREAM', message: 'provider secret response body' }));
    expect(f.failed).toHaveLength(1);
    expect(f.failed[0][0]).toContain('UPSTREAM');
    expect(f.failed[0][0]).not.toContain('provider secret response body');
    expect(f.failed[0][1].internalNativeError).toBeNull();
  });
  it('does not accept assistant output on inbox evidence alone', async () => {
    const f = fixture();
    for (const event of [inbox(), start, removed, { type: 'assistant/message', seq: 7, data: { turn: 1,
      message: { content: [{ type: 'text', text: '{"version":1,"summary":"unbound","metrics":[]}' }] } } }]) await f.collect(event);
    expect(await f.collect(end('completed'))).toBe(true);
    expect(f.completed).toEqual([]);
    expect(f.interrupted).toHaveLength(1);
  });
  it('ignores a different queued request and ambiguous batches', async () => {
    for (const ids of [['other-request'], [requestId, 'other-request']]) {
      const f = fixture();
      for (const event of [inbox(ids), start, removed]) await f.collect(event);
      expect(await f.collect(end())).toBe(false);
      expect(f.failed).toEqual([]);
      expect(f.completed).toEqual([]);
    }
  });
  it('does not claim a request removed before the turn starts', async () => {
    const f = fixture();
    for (const event of [inbox([requestId], 1), { ...removed, seq: 2 }, start]) await f.collect(event);
    expect(await f.collect(end())).toBe(false);
    expect(f.failed).toEqual([]);
  });
  it('does not treat the last of two uncleared inbox inserts as a uniquely bound failure', async () => {
    const f = fixture();
    const first = inbox(['other-request'], 1), second = inbox([requestId], 2);
    first.data.removedCount = 0;
    second.data.removedCount = 0;
    for (const event of [first, second, start, removed]) await f.collect(event);
    expect(await f.collect(end())).toBe(false);
    expect(f.failed).toEqual([]);
  });
  it('keeps the existing matching user-message failure path', async () => {
    const f = fixture();
    await f.collect(start);
    await f.collect({ type: 'user/message', seq: 6, data: { source: { kind: 'user', rpcId: requestId } } });
    expect(await f.collect(end())).toBe(true);
    expect(f.failed).toHaveLength(1);
  });
  it.each([false, true])('pages to the inbox boundary without another prompt, older competing request=%s', async (competing) => {
    const handoff = { id: 'synthetic-task', execution: { status: 'running', sessionId: 'synthetic-session', requestId } };
    let pages = 0, prompts = 0;
    const store = {
      getHandoff: () => handoff,
      getExecutionSourceId: () => null,
      failHandoffExecution: (_id, message, status, diagnostic) => {
        Object.assign(handoff.execution, { status, error: message, diagnostic });
        return handoff;
      },
    };
    const executor = new HandoffExecutor({ store, cwd: 'synthetic', sessionController: {
      async *follow() { yield { type: 'snapshot', cursor: 8, hasMore: true, records: [{ event: end() }] }; },
      async page() {
        pages += 1;
        return pages === 1 ? { records: [...(competing ? [{ event: inbox() }] : []), { event: start }, { event: removed }], hasMore: true }
          : { records: [{ event: competing ? inbox(['other-request'], 2) : inbox() }], hasMore: false };
      },
      async prompt() { prompts += 1; },
    } });
    executor.scheduler.terminal = async () => {};
    executor.notifyHandoffTerminal = async () => {};
    await executor.watch(handoff.id, handoff.execution.sessionId, requestId, { card: { metrics: [] } }, new AbortController().signal);
    expect(pages).toBe(2);
    expect(prompts).toBe(0);
    if (competing) expect(handoff.execution.status).toBe('interrupted');
    else expect(handoff.execution).toMatchObject({ status: 'failed', diagnostic: { reasonKind: 'error' } });
  });
});
