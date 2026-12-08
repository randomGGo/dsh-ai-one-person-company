import { describe, expect, it } from 'vitest';
import { collectOperationsAttention, mergeTaskAttentionRecords } from '../src/client/OperationsHome.jsx';

describe('task attention closure view', () => {
  it('records the stable type and source reference for pending task alerts', () => {
    const task = { id: 'task-1', cardId: 'card-1', goal: 'synthetic task', createdAt: '2026-12-09T00:00:00.000Z' };
    const items = collectOperationsAttention({ reviewRequests: [{ id: 'review-1', handoffId: task.id,
      status: 'pending_user', createdAt: task.createdAt }] }, [task]);
    expect(items).toMatchObject([{ id: 'review:review-1', kind: 'review', sourceRef: 'review-1', handoffId: 'task-1' }]);
  });

  it('keeps separate unresolved issue IDs for one original task', () => {
    const task = { id: 'task-1', cardId: 'card-1', goal: 'synthetic task', createdAt: '2026-12-09T00:00:00.000Z' };
    const items = collectOperationsAttention({ reviewRequests: [
      { id: 'review-1', handoffId: task.id, status: 'pending_user', createdAt: task.createdAt },
      { id: 'review-2', handoffId: task.id, status: 'pending_user', createdAt: task.createdAt },
    ] }, [task]);
    expect(items.map(item => item.id)).toEqual(['review:review-1', 'review:review-2']);
  });

  it('keeps a disappeared task alert red until a durable receipt exists', () => {
    const record = { issueId: 'github-upgrade:task-1', kind: 'github-upgrade', handoffId: 'task-1',
      sourceRef: 'task-1', openedAt: '2026-12-09T00:00:00.000Z', status: 'open' };
    const [item] = mergeTaskAttentionRecords([], [record], [{ id: 'task-1', cardId: 'card-1', goal: 'synthetic task' }]);
    expect(item).toMatchObject({ id: record.issueId, severity: 'red', cardId: 'card-1' });
    expect(item.reason).toMatch(/没有找到有效处理回执/);
  });
});
