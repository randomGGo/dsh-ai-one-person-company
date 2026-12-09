import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { queryFollowupInput } from '../src/client/schemas.mjs';

function storeFor({ latestHandoffId, existing = null }) {
  const latestQuery = vi.fn(() => ({ handoff_id: latestHandoffId }));
  const db = { prepare(sql) {
    if (sql.startsWith('SELECT 1 FROM sqlite_schema')) return { get: () => null };
    if (sql.includes('FROM workbench_query_threads')) return { get: () => ({ thread_id: 'thread-1', root_handoff_id: 'root-1', status: 'open', native_authorization_id: 'auth-1' }) };
    if (sql.includes('LEFT JOIN workbench_query_turns')) return { get: () => existing };
    if (sql === 'SELECT card_id FROM workbench_handoffs WHERE id=?') return { get: () => ({ card_id: null }) };
    if (sql.includes('FROM workbench_query_turns')) return { get: latestQuery };
    throw new Error(`unexpected-query:${sql}`);
  } };
  const store = { db, transaction: (operation) => operation(), getHandoff: vi.fn((id) => ({ id })) };
  return { store, latestQuery };
}

describe('query follow-up parent binding', () => {
  it('accepts the optional strict-codec field while preserving old inputs', () => {
    const legacy = { threadId: 'thread-1', requestId: randomUUID(), goal: 'legacy follow-up' };
    expect(queryFollowupInput().parse(legacy)).toEqual(legacy);
    expect(queryFollowupInput().parse({ ...legacy, expectedParentHandoffId: randomUUID() }).expectedParentHandoffId).toBeTruthy();
    expect(() => queryFollowupInput().parse({ ...legacy, unexpected: true })).toThrow();
  });

  it('rejects a new request whose preview parent is behind the latest registered turn', () => {
    const latestHandoffId = randomUUID();
    const { store, latestQuery } = storeFor({ latestHandoffId });
    expect(() => WorkbenchStore.prototype.createQueryFollowup.call(store, {
      threadId: 'thread-1', goal: 'new question', requestId: randomUUID(), expectedParentHandoffId: randomUUID(),
    })).toThrow('query-thread-parent-changed');
    expect(latestQuery).toHaveBeenCalledOnce();
    expect(store.getHandoff).not.toHaveBeenCalled();
  });

  it('returns the original receipt after the thread advances when its registered parent matches', () => {
    const parentHandoffId = randomUUID();
    const existingHandoffId = randomUUID();
    const { store, latestQuery } = storeFor({ latestHandoffId: randomUUID(), existing: {
      id: existingHandoffId, query_thread_id: 'thread-1', goal: 'same question', query_parent_handoff_id: parentHandoffId,
    } });
    expect(WorkbenchStore.prototype.createQueryFollowup.call(store, {
      threadId: 'thread-1', goal: 'same question', requestId: randomUUID(), expectedParentHandoffId: parentHandoffId,
    })).toEqual({ id: existingHandoffId });
    expect(latestQuery).not.toHaveBeenCalled();
  });

  it('rejects a repeated request identifier when its supplied parent conflicts with the registered parent', () => {
    const { store, latestQuery } = storeFor({ latestHandoffId: randomUUID(), existing: {
      id: randomUUID(), query_thread_id: 'thread-1', goal: 'same question', query_parent_handoff_id: randomUUID(),
    } });
    expect(() => WorkbenchStore.prototype.createQueryFollowup.call(store, {
      threadId: 'thread-1', goal: 'same question', requestId: randomUUID(), expectedParentHandoffId: randomUUID(),
    })).toThrow('query-thread-request-id-conflict');
    expect(latestQuery).not.toHaveBeenCalled();
  });
});
