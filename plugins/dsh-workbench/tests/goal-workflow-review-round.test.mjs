import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { activeWorkflowStep } from '../src/shared/active-workflow-step.mjs';

const stores = [], directories = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'review-round-isolated-'));
  directories.push(directory);
  const store = new WorkbenchStore(directory); stores.push(store);
  const card = store.saveCard({ title: 'synthetic recovery', projectName: 'synthetic' });
  const executor = await store.createAgent({ name: 'executor', projectName: 'synthetic' });
  const reviewer = await store.createAgent({ name: 'reviewer', projectName: 'synthetic' });
  store.saveCard({ ...card, responsibleAgentId: executor.id });
  const root = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic review', cardId: card.id, agentId: executor.id });
  const workflow = createGoalWorkflowService(store, { resolveAgentContext: ({ handoff, parentHandoff, step, reviewAssignment }) => ({
    actorId: reviewer.id, sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
    taskId: handoff.id, role: 'reviewer', handoffId: handoff.id, projectName: 'synthetic', parentHandoffId: parentHandoff.id,
    stepId: step.id, attempt: reviewAssignment.attempt, resultDigest: reviewAssignment.result_digest,
  }) });
  const title = 'deliver';
  const acceptance = '核对合成交付及其证据。'.repeat(50).slice(0, 485) + '。';
  const planned = workflow.update({ handoffId: root.id, action: 'plan', steps: [{ title, acceptance }] });
  const stepId = planned.steps[0].id;
  const dispatched = workflow.update({ handoffId: root.id, action: 'dispatch', stepId }).steps[0];
  expect(store.getHandoff(dispatched.childHandoffId).snapshot.goal).toHaveLength(500);
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_session_id=?,execution_request_id=? WHERE id=?`)
    .run(JSON.stringify({ version: 1, summary: 'synthetic result', metrics: [] }), 'executor-session', 'executor-request', dispatched.childHandoffId);
  workflow.update({ handoffId: root.id, action: 'submit', stepId });
  const assigned = workflow.update({ handoffId: root.id, action: 'assign-review', stepId, reviewerAgentId: reviewer.id });
  const oldId = assigned.reviewHandoffId;
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='failed',execution_session_id=?,execution_request_id=?,execution_error=? WHERE id=?`)
    .run('failed-session', 'failed-request', 'preserved failure', oldId);
  const options = { sourceReviewHandoffId: oldId, expectedResultDigest: workflow.getReviewAssignment(oldId).resultDigest,
    reviewRound: 2, requestId: randomUUID(), reviewerAgentId: reviewer.id, grantId: randomUUID() };
  return { store, workflow, root, stepId, oldId, options, acceptance };
}

describe('independent failed review round reservation', () => {
  it('projects only the review task bound to the current step and result into the workspace summary', async () => {
    const { store, workflow, root, stepId, oldId, options } = await fixture();
    const active = (handoffs = store.listHandoffs()) => workflow.listActiveWorkflowSteps(handoffs).find(step => step.handoffId === root.id);
    const progress = (reviewRound, status) => ({ reviewerAgentId: options.reviewerAgentId, reviewRound, status });
    expect(active()?.reviewProgress).toEqual(progress(1, 'failed'));
    store.db.prepare('UPDATE workbench_handoffs SET execution_diagnostic_json=? WHERE id=?')
      .run(JSON.stringify({ reasonKind: 'completed', code: 'RESULT_TEXT_MISSING', retry: null, maxRetries: null }), oldId);
    expect(active()?.reviewProgress).toEqual({ ...progress(1, 'failed'), resultMissing: true });
    const next = workflow.reserveFailedReviewRound(root.id, stepId, options, () => {});
    expect(active()?.reviewProgress).toEqual(progress(2, 'pending'));
    expect(activeWorkflowStep(workflow.get(root.id))?.reviewProgress).toEqual(progress(2, 'pending'));

    store.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=?").run(next.id);
    expect(active()?.reviewProgress).toEqual(progress(2, 'running'));
    const inconsistent = store.listHandoffs().map(task => task.id === next.id ? { ...task, cardId: 'other-card' } : task);
    expect(active(inconsistent)?.reviewProgress).toBeUndefined();
    const changeReviewer = store.db.prepare('UPDATE workbench_goal_workflow_reviews SET reviewer_agent_id=? WHERE review_handoff_id=?');
    changeReviewer.run('unexpected-reviewer', next.id);
    expect(active()?.reviewProgress).toBeUndefined();
    expect(activeWorkflowStep(workflow.get(root.id))?.reviewProgress).toBeUndefined();
    changeReviewer.run(options.reviewerAgentId, next.id);
    store.db.prepare('UPDATE workbench_goal_workflow_reviews SET result_digest=? WHERE review_handoff_id=?')
      .run('0'.repeat(64), next.id);
    expect(active()?.reviewProgress).toBeUndefined();
    expect(activeWorkflowStep(workflow.get(root.id))?.reviewProgress).toBeUndefined();
  });

  it('preserves history, reserves pending once, rejects the old reviewer and accepts only the new round', async () => {
    const { store, workflow, root, stepId, oldId, options, acceptance } = await fixture();
    const old = store.getHandoff(oldId);
    const oldRow = store.db.prepare('SELECT * FROM workbench_goal_workflow_reviews WHERE review_handoff_id=?').get(oldId);
    const assignment = { handoffId: root.id, action: 'assign-review', stepId, reviewerAgentId: options.reviewerAgentId,
      attempt: 1, resultDigest: options.expectedResultDigest };
    expect(() => workflow.update({ ...assignment, resultDigest: '0'.repeat(64) })).toThrow('goal-workflow-review-binding-changed');
    expect(() => workflow.update({ ...assignment, attempt: 2 })).toThrow('goal-workflow-review-binding-changed');
    expect(workflow.update(assignment).reviewHandoffId).toBe(oldId);
    const callback = vi.fn();
    const next = workflow.reserveFailedReviewRound(root.id, stepId, options, callback);
    expect(next.id).not.toBe(oldId);
    expect(old.snapshot.goal.endsWith(acceptance)).toBe(true);
    expect(next.snapshot.goal).toBe(old.snapshot.goal);
    expect(next.execution.status).toBe('pending');
    expect(next.execution.sessionId).toBeNull();
    expect(store.getNativeTextAuthorization(next.id)).toBeNull();
    expect(workflow.reserveFailedReviewRound(root.id, stepId, options, callback).id).toBe(next.id);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(() => workflow.update(assignment)).toThrow('goal-workflow-review-binding-changed');
    expect(workflow.update({ handoffId: root.id, action: 'assign-review', stepId, reviewerAgentId: options.reviewerAgentId }).reviewHandoffId).toBe(next.id);
    expect(store.getHandoff(oldId)).toEqual(old);
    expect(store.db.prepare('SELECT * FROM workbench_goal_workflow_reviews WHERE review_handoff_id=?').get(oldId)).toEqual(oldRow);
    expect(workflow.getReviewAssignment(oldId)).toMatchObject({ current: false, reviewRound: 1 });
    expect(workflow.getReviewAssignment(next.id)).toMatchObject({ current: true, reviewRound: 2 });
    expect(workflow.get(oldId, { includeAssignedStepTitle: true })).toMatchObject({ parentHandoffId: root.id,
      taskRelation: { role: 'reviewer', stepId, stepTitle: 'deliver', attempt: 1, reviewRound: 1 } });
    expect(workflow.get(next.id, { includeAssignedStepTitle: true })).toMatchObject({ parentHandoffId: root.id,
      taskRelation: { role: 'reviewer', stepId, stepTitle: 'deliver', attempt: 1, reviewRound: 2 } });
    expect(workflow.get(oldId).taskRelation).not.toHaveProperty('stepTitle');
    expect(workflow.get(root.id).steps[0].reviewAssignment).toMatchObject({ handoffId: next.id, reviewRound: 2 });
    const review = { handoffId: root.id, action: 'review', stepId, decision: 'accept', note: 'synthetic checked' };
    expect(() => workflow.updateAsAgent(review, oldId)).toThrow('goal-workflow-agent-context-invalid');
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run('new-review-session', 'new-review-request', next.id);
    expect(workflow.getTaskContextForPrompt({ handoff: next, sessionId: 'new-review-session', requestId: 'new-review-request' })).toContain(acceptance);
    expect(workflow.updateAsAgent(review, next.id).steps[0].status).toBe('accepted');
    store.db.prepare('UPDATE workbench_goal_workflow_reviews SET step_id=? WHERE review_handoff_id=?').run(randomUUID(), oldId);
    expect(workflow.get(oldId, { includeAssignedStepTitle: true }).taskRelation).not.toHaveProperty('stepTitle');
    expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  it('rolls back the pending handoff and assignment when continuation reservation fails', async () => {
    const { store, workflow, root, stepId, oldId, options } = await fixture();
    expect(() => workflow.reserveFailedReviewRound(root.id, stepId, options, () => { throw new Error('reservation-failed'); })).toThrow('reservation-failed');
    expect(store.db.prepare('SELECT 1 FROM workbench_handoffs WHERE request_id=?').get(options.requestId)).toBeUndefined();
    expect(workflow.get(root.id).steps[0].reviewAssignment.handoffId).toBe(oldId);
  });
  it('rejects active source, stale digest, changed reviewer, skipped rounds and reused request identities', async () => {
    const { store, workflow, root, stepId, oldId, options } = await fixture();
    const reserve = (patch = {}) => workflow.reserveFailedReviewRound(root.id, stepId, { ...options, ...patch }, () => {});
    expect(() => reserve({ expectedResultDigest: '0'.repeat(64) })).toThrow('binding-stale');
    expect(() => reserve({ reviewerAgentId: randomUUID() })).toThrow('binding-stale');
    expect(() => reserve({ reviewRound: 3 })).toThrow('binding-stale');
    expect(() => reserve({ requestId: store.getHandoff(oldId).requestId })).toThrow('reservation-conflict');
    const nativeLookup = vi.spyOn(store, 'getNativeTextAuthorization').mockReturnValue({ status: 'active', revokedAt: null });
    expect(() => reserve()).toThrow('source-authorization-active');
    nativeLookup.mockRestore();
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=?").run(oldId);
    expect(() => reserve()).toThrow('binding-stale');
    expect(store.db.prepare('SELECT count(*) AS n FROM workbench_goal_workflow_reviews').get().n).toBe(1);
  });
  it('migrates legacy assignments without losing columns or foreign keys, and is repeatable', async () => {
    const { store, root, stepId, oldId, options } = await fixture();
    const row = store.db.prepare('SELECT * FROM workbench_goal_workflow_reviews WHERE review_handoff_id=?').get(oldId);
    store.db.exec(`DROP TABLE workbench_goal_workflow_reviews;
      CREATE TABLE workbench_goal_workflow_reviews (
        review_handoff_id TEXT PRIMARY KEY REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
        root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,attempt INTEGER NOT NULL,result_digest TEXT NOT NULL,
        reviewer_agent_id TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(root_handoff_id,step_id,attempt)
      ) STRICT;`);
    store.db.prepare('INSERT INTO workbench_goal_workflow_reviews VALUES(?,?,?,?,?,?,?)').run(row.review_handoff_id,
      row.root_handoff_id, row.step_id, row.attempt, row.result_digest, row.reviewer_agent_id, row.created_at);
    const migrated = createGoalWorkflowService(store);
    expect(store.db.prepare('SELECT * FROM workbench_goal_workflow_reviews WHERE review_handoff_id=?').get(oldId)).toEqual(row);
    migrated.reserveFailedReviewRound(root.id, stepId, options, () => {});
    createGoalWorkflowService(store);
    expect(store.db.prepare('SELECT count(*) AS n FROM workbench_goal_workflow_reviews').get().n).toBe(2);
    expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
