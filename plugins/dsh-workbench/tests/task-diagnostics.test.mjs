import { expect, it } from 'vitest';
import { buildTaskDiagnostics } from '../src/client/TaskDiagnosticsPanel.jsx';
import { describeTodoActivity } from '../src/client/workspace-navigation.mjs';

it('ties a recorded interruption to the selected request, review round and matching wait', () => {
  const handoff = { id: 'source', execution: { status: 'interrupted', requestId: 'request-2', sessionId: 'session-2',
    diagnostic: { reasonKind: 'completed', code: 'synthetic-result-shape' } } };
  const result = buildTaskDiagnostics({ handoff,
    workflow: { handoffId: 'source', status: 'child', taskRelation: { role: 'reviewer', attempt: 1, reviewRound: 2 } },
    permissions: [{ handoffId: 'unrelated', status: 'recorded_unverified' }, { handoffId: 'source', status: 'recorded_unverified' }],
    reviews: [{ handoffId: 'source', status: 'pending_user', resultBinding: 'stale' }],
    decisions: [
      { decisionId: 'old-request', handoffId: 'source', rootHandoffId: 'root', status: 'pending_user', requestId: 'request-1' },
      { decisionId: 'other-session', handoffId: 'source', rootHandoffId: 'root', status: 'pending_user', sessionId: 'session-1' },
      { decisionId: 'current', handoffId: 'source', rootHandoffId: 'root', status: 'pending_user', requestId: 'request-2',
        sessionId: 'session-2', waitState: 'result-unknown', attempt: 1 },
    ] });
  expect(result).toMatchObject({ requestId: 'request-2', sessionId: 'session-2', relation: { role: 'reviewer', reviewRound: 2 } });
  expect(result.blockers).toMatchObject([
    { key: 'execution', code: 'synthetic-result-shape', target: 'recovery' },
    { key: 'permission', reason: '1 份请求待核对', target: 'permissions' },
    { key: 'current', label: '结果待核对', responsible: '你', action: { handoffId: 'source', section: 'recovery', requestId: 'request-2' } },
  ]);
});

it('shows a workflow-level wait as a step event without assigning its request to the root task', () => {
  const result = buildTaskDiagnostics({ handoff: { id: 'root', execution: { status: 'completed', requestId: 'root-request' } },
    decisions: [{ decisionId: 'external', rootHandoffId: 'root', handoffId: 'child', requestId: 'child-request',
      status: 'pending_user', waitState: 'waiting-external', attempt: 2, question: '核对外部条件' }] });
  expect(result.requestId).toBe('root-request');
  expect(result.blockers).toMatchObject([{ key: 'external', label: '等待外部条件', attempt: 2, action: { handoffId: 'root', section: 'workflow' } }]);
});

it('surfaces a recorded failure condition and routes back to recovery evidence', () => {
  const result = buildTaskDiagnostics({ handoff: { id: 'same-task', execution: {
    status: 'failed', diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT' }, result: null,
  } } });
  expect(result.failureSummary).toMatchObject({ category: 'rate-limit', recoveryCondition: expect.stringContaining('等待频率限制解除') });
});

it('ties the queue readout to an actual admission record and distinguishes full, spare and unobserved capacity', () => {
  const requestedAt = '2026-11-27T01:02:03.000Z';
  const startedAt = '2026-11-27T01:04:03.000Z';
  const execution = { status: 'queued', queue: { requestedAt } };
  const diagnostics = (status = execution, settings) => buildTaskDiagnostics({
    handoff: { id: 'fixture', execution: status }, executionSettings: settings,
  });
  expect(diagnostics(execution, { activeCount: 2, maxConcurrent: 2 }).queueEvidence)
    .toMatchObject({ requestedAt, capacity: expect.stringContaining('已满（2/2）') });
  expect(diagnostics(execution, { activeCount: 1, maxConcurrent: 2 }).queueEvidence.capacity).toContain('有空位（1/2）');
  expect(diagnostics().queueEvidence.capacity).toContain('暂无法判断排队原因');
  expect(diagnostics({ ...execution, status: 'running', startedAt, queue: { ...execution.queue, state: 'claimed' } }).queueEvidence)
    .toEqual({ requestedAt, startedAt, capacity: null });
  expect(diagnostics({ status: 'pending' }).queueEvidence).toBeNull();
});

it('shows only a matching Host check for the current queued head and preserves legacy capacity context otherwise', () => {
  const requestedAt = '2026-11-27T01:02:03.000Z';
  const checkedAt = '2026-11-27T01:02:04.000Z';
  const handoff = { id: 'fixture', execution: { status: 'queued', queue: { state: 'queued', seq: 8, requestedAt } } };
  const wait = { handoffId: 'fixture', queueSeq: 8, requestedAt, checkedAt, reason: 'worker-slot-full' };
  const diagnostics = (task = handoff, evidence = wait) => buildTaskDiagnostics({
    handoff: task, executionQueueWait: evidence, executionSettings: { activeCount: 2, maxConcurrent: 2 },
  }).queueEvidence;

  expect(diagnostics().hostWait).toEqual(wait);
  expect(diagnostics(handoff, { ...wait, reason: 'native-not-ready' }).hostWait.reason).toBe('native-not-ready');
  expect(diagnostics(handoff, { ...wait, handoffId: 'other-task' })).not.toHaveProperty('hostWait');
  expect(diagnostics(handoff, { ...wait, queueSeq: 7 })).not.toHaveProperty('hostWait');
  expect(diagnostics(handoff, { ...wait, requestedAt: '2026-11-27T01:01:00.000Z' })).not.toHaveProperty('hostWait');
  expect(diagnostics(handoff, { ...wait, checkedAt: '2026-11-27T01:02:02.000Z' })).not.toHaveProperty('hostWait');
  expect(diagnostics(handoff, null).capacity).toContain('已满（2/2）');
  expect(diagnostics({ ...handoff, execution: { ...handoff.execution, status: 'running' } })).not.toHaveProperty('hostWait');
  expect(diagnostics({ ...handoff, execution: { ...handoff.execution, status: 'queued_paused', queue: { ...handoff.execution.queue, state: 'queued_paused' } } })).not.toHaveProperty('hostWait');
});

it('explains the matching queue-head wait in the task summary without changing the queue group', () => {
  const requestedAt = '2026-11-27T01:02:03.000Z';
  const checkedAt = '2026-11-27T01:02:04.000Z';
  const head = { id: 'head', execution: { status: 'queued', queue: { state: 'queued', seq: 8, requestedAt } } };
  const wait = { handoffId: 'head', queueSeq: 8, requestedAt, checkedAt, reason: 'worker-slot-full' };
  const describe = (handoff, executionQueueWait = wait) => describeTodoActivity(handoff, { executionQueueWait });
  expect(describe(head)).toMatchObject({ label: '已排队', responsible: '系统', waiting: false,
    reason: '上次调度检查时，执行名额已满。', next: '等待名额释放后刷新任务状态。' });
  expect(describe(head, { ...wait, reason: 'native-not-ready' })).toMatchObject({
    reason: '上次调度检查时，DSH 本机执行条件尚未就绪。', next: '核对本机执行环境，再刷新任务状态。',
  });
  expect(describe({ ...head, id: 'follower' })).toMatchObject({ reason: null, next: '等待系统领取任务' });
  for (const evidence of [{ ...wait, queueSeq: 7 }, { ...wait, reason: 'unknown' }, { ...wait, checkedAt: requestedAt.slice(0, 16) }]) {
    expect(describe(head, evidence)).toMatchObject({ reason: null, next: '等待系统领取任务' });
  }
  expect(describe({ ...head, execution: { ...head.execution, status: 'queued_paused' } }).label).toBe('排队已暂停');
  expect(describeTodoActivity(head, { executionQueueWait: wait, review: { status: 'pending_user' } }).label).toBe('待用户决定');
});
