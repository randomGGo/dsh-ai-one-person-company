import { expect, it } from 'vitest';
import { buildTaskDiagnostics } from '../src/client/TaskDiagnosticsPanel.jsx';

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
