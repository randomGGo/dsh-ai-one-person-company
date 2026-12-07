import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { returnableWorkflowDeliverySteps } from '../src/shared/workflow-delivery-acceptance.mjs';

const stores = [];
const directories = [];

async function fixture({ signedBefore = false, signedAfter = false, archived = false, fileScope = false } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-goal-workflow-return-delivery-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  const card = store.saveCard({ title: '纯文本返修卡', projectName: '纯文本返修项目', description: '' });
  const executors = [];
  const reviewers = [];
  for (let index = 0; index < 3; index += 1) {
    executors.push(await store.createAgent({ name: `执行者${index + 1}`, projectName: '纯文本返修项目' }));
    reviewers.push(await store.createAgent({ name: `审核者${index + 1}`, projectName: '纯文本返修项目' }));
  }
  store.saveCard({ ...card, responsibleAgentId: executors[0].id });
  const root = store.createHandoff({ requestId: randomUUID(), goal: '完成三步文字交付', cardId: card.id, agentId: executors[0].id });
  const workflow = createGoalWorkflowService(store);
  createGoalWorkflowContinuation({ store, workflow, resolveRoute: async () => null,
    issueNativeAuthorization: async () => null, startHandoff: async () => {} });
  const planned = workflow.update({ handoffId: root.id, action: 'plan', steps: executors.map((executor, index) => ({
    title: `第 ${index + 1} 步`, acceptance: '文字结果可核对', assigneeId: executor.id, reviewerAgentId: reviewers[index].id,
  })) });
  const workflowJson = workflow.get(root.id);
  if (fileScope) workflowJson.steps[0].requiredFiles = ['input.txt'];
  const grantId = randomUUID();
  const policy = { version: 1, rootHandoffId: root.id, plan: planned.steps.map((step, index) => ({
    id: step.id, title: step.title, acceptance: step.acceptance, executionKind: 'local_text',
    assigneeId: executors[index].id, reviewerAgentId: reviewers[index].id,
  })), operations: ['native_text', 'independent_review'], archiveExcerpts: false,
  osFiles: false, terminal: false, network: false, externalSend: false,
  ...(fileScope ? { fileTools: { version: 1, selection: {}, digest: 'f'.repeat(64) } } : {}) };
  const at = new Date().toISOString();
  store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
    (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,reason,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,'complete',NULL,?,?)`).run(grantId, root.id, 'return-delivery-plan', JSON.stringify(policy), Date.now() + 60_000,
    12, 6, 20, 6, at, at);

  for (let index = 0; index < workflowJson.steps.length; index += 1) {
    const step = workflowJson.steps[index];
    const executor = executors[index];
    const reviewer = reviewers[index];
    const child = store.createHandoff({ requestId: randomUUID(), goal: `执行第 ${index + 1} 步`, cardId: card.id, agentId: executor.id });
    const reviewHandoff = store.createHandoff({ requestId: randomUUID(), goal: `复核第 ${index + 1} 步`, cardId: card.id, agentId: reviewer.id });
    const executorSessionId = `executor-session-${index + 1}`;
    const reviewerSessionId = `reviewer-session-${index + 1}`;
    const executorRequestId = `execution-request-${index + 1}`;
    const reviewerRequestId = `review-execution-request-${index + 1}`;
    const executorAuthorizationId = `auth-${child.id}`;
    const reviewerAuthorizationId = `auth-${reviewHandoff.id}`;
    const executorResult = { version: 1, summary: `第 ${index + 1} 步原始正文`, metrics: [] };
    const reviewerResult = { version: 1, summary: JSON.stringify({ decision: 'accept', note: '独立核实通过' }), metrics: [] };
    for (const [handoff, sessionId, result] of [[child, executorSessionId, executorResult], [reviewHandoff, reviewerSessionId, reviewerResult]]) {
      const requestId = handoff.id === child.id ? executorRequestId : reviewerRequestId;
      const authorizationId = handoff.id === child.id ? executorAuthorizationId : reviewerAuthorizationId;
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_session_id=?,execution_request_id=?,
        execution_prompt_intent_at=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=?,execution_prompt_intent_authorization_id=? WHERE id=?`)
        .run(JSON.stringify(result), sessionId, requestId, at, sessionId, requestId, authorizationId, handoff.id);
    }
    const result = { ...executorResult, source: 'workbench_execution', submittedBy: { source: 'workflow-continuation', grantId } };
    const resultDigest = createHash('sha256').update(JSON.stringify(result), 'utf8').digest('hex');
    const priorReview = { decision: 'accept', note: '独立核实通过', reviewedAt: at,
      reviewedBy: { actorId: reviewer.id, source: 'agent', sessionId: reviewerSessionId, taskId: reviewHandoff.id },
      attempt: 1, resultDigest,
      reviewTask: { handoffId: reviewHandoff.id, sessionId: reviewerSessionId, requestId: reviewerRequestId, reviewerAgentId: reviewer.id } };
    Object.assign(step, { status: 'accepted', attempt: 1, assigneeId: executor.id, childHandoffId: child.id,
      executionKind: 'local_text', result, review: priorReview,
      attempts: [{ attempt: 1, assigneeId: executor.id, childHandoffId: child.id, executionKind: 'local_text',
        status: 'accepted', result, resultDigest, review: priorReview }] });
    if (index === 0 && signedBefore || index === 1 && signedAfter) {
      step.attempts[0].deliveryAcceptance = { acceptedAt: at, resultDigest };
    }
    store.db.prepare(`INSERT INTO workbench_goal_workflow_reviews
      (review_handoff_id,root_handoff_id,step_id,attempt,result_digest,reviewer_agent_id,created_at,review_round)
      VALUES(?,?,?,?,?,?,?,1)`).run(reviewHandoff.id, root.id, step.id, 1, resultDigest, reviewer.id, at);
    for (const [handoff, sessionId, role, agentId] of [[child, executorSessionId, 'executor', executor.id],
      [reviewHandoff, reviewerSessionId, 'reviewer', reviewer.id]]) {
      const authorizationId = handoff.id === child.id ? executorAuthorizationId : reviewerAuthorizationId;
      store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks
        (request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,review_round,role,agent_id,authorization_id,session_id,status)
        VALUES(?,?,?,?,?,1,1,?,?,?,?,'completed')`)
        .run(handoff.requestId, handoff.id, root.id, grantId, step.id, role, agentId, authorizationId, sessionId);
    }
  }
  workflowJson.status = archived ? 'archived' : 'complete';
  store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=?,updated_at=? WHERE handoff_id=?')
    .run(JSON.stringify(workflowJson), at, root.id);
  const realGetNative = store.getNativeTextAuthorization.bind(store);
  const realGetHandoff = store.getHandoff.bind(store);
  store.getHandoff = (handoffId, options) => {
    const handoff = realGetHandoff(handoffId, options);
    const proof = store.db.prepare(`SELECT execution_prompt_intent_at,execution_prompt_intent_session_id,
      execution_prompt_intent_request_id,execution_prompt_intent_authorization_id FROM workbench_handoffs WHERE id=?`).get(handoffId);
    if (handoff && proof?.execution_prompt_intent_at) Object.assign(handoff.execution, {
      promptIntentAt: proof.execution_prompt_intent_at,
      promptIntentSessionId: proof.execution_prompt_intent_session_id,
      promptIntentRequestId: proof.execution_prompt_intent_request_id,
      promptIntentAuthorizationId: proof.execution_prompt_intent_authorization_id,
    });
    return handoff;
  };
  store.getNativeTextAuthorization = (handoffId) => {
    const task = store.db.prepare('SELECT authorization_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
    return task ? { ...realGetNative(handoffId), authorizationId: task.authorization_id,
      handoffId, employeeId: store.getHandoff(handoffId)?.agentId, allowDshFileTools: false, allowArchiveExcerpts: false } : realGetNative(handoffId);
  };
  return { store, workflow, root, grantId, steps: workflowJson.steps };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('owner return of an accepted text delivery', () => {
  it('returns the selected step and downstream unsigned steps atomically and replays idempotently', async () => {
    const f = await fixture({ signedBefore: true });
    const selected = f.steps[1];
    const attempt = selected.attempts[0];
    const input = { handoffId: f.root.id, action: 'return-delivery', stepId: selected.id,
      attempt: 1, resultDigest: attempt.resultDigest, note: '第二步沿用了错误的前序结论，请据修正后的上游正文重做。' };
    const priorResults = f.steps.map((step) => step.result);
    const priorChildIds = f.steps.map((step) => step.childHandoffId);

    const returned = f.workflow.update(input);
    expect(returnableWorkflowDeliverySteps(returned, selected.id)).toEqual([]);
    expect(returned).toMatchObject({ status: 'active' });
    expect(returned.steps.map((step) => step.status)).toEqual(['accepted', 'rework', 'rework']);
    expect(returned.steps[0].attempts[0].deliveryAcceptance.resultDigest).toBe(f.steps[0].attempts[0].resultDigest);
    for (const [index, step] of returned.steps.entries()) {
      if (index === 0) continue;
      const review = step.attempts[0].review;
      expect(step.result).toEqual(priorResults[index]);
      expect(step.childHandoffId).toBe(priorChildIds[index]);
      expect(review).toMatchObject({ decision: 'rework', ownerDeliveryReturn: true,
        attempt: 1, resultDigest: step.attempts[0].resultDigest, reviewedBy: { source: 'owner' } });
      expect(review.history?.[0]).toMatchObject({ decision: 'accept', reviewedBy: { source: 'agent' } });
    }
    expect(returned.steps[1].review.note).toBe(input.note);
    expect(returned.steps[2].review.note).toBe(input.note);
    const grant = f.store.db.prepare('SELECT status,reason,dispatches,model_requests FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.grantId);
    expect(grant).toMatchObject({ status: 'paused', reason: 'owner-delivery-returned', dispatches: 6, model_requests: 6 });

    expect(f.workflow.update(input)).toEqual(returned);
    expect(f.store.db.prepare('SELECT dispatches,model_requests FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.grantId))
      .toMatchObject({ dispatches: 6, model_requests: 6 });
  });

  it('rejects stale evidence, unsigned/archived or signed downstream results, and any file-scoped workflow without mutation', async () => {
    const f = await fixture();
    const selected = f.steps[0];
    const attempt = selected.attempts[0];
    const base = { handoffId: f.root.id, action: 'return-delivery', stepId: selected.id, attempt: 1,
      resultDigest: attempt.resultDigest, note: '前序结论错误，请修正。' };
    const original = f.workflow.get(f.root.id);
    expect(() => f.workflow.update({ ...base, resultDigest: '0'.repeat(64) })).toThrow('goal-workflow-delivery-return-binding-changed');
    expect(() => f.workflow.update({ ...base, attempt: 2 })).toThrow('goal-workflow-delivery-return-binding-changed');
    expect(() => f.workflow.update({ ...base, note: '   ' })).toThrow('invalid-goal-workflow-delivery-return');
    expect(() => f.workflow.update({ ...base, extra: true })).toThrow('invalid-goal-workflow-update');
    expect(f.workflow.get(f.root.id)).toEqual(original);
    expect(f.store.db.prepare('SELECT status,reason FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.grantId))
      .toMatchObject({ status: 'complete', reason: null });

    for (const options of [{ signedAfter: true }, { archived: true }, { fileScope: true }]) {
      const blocked = await fixture(options);
      const source = blocked.steps[0];
      const loaded = blocked.workflow.get(blocked.root.id);
      if (options.signedAfter) expect(loaded.steps[1].attempts[0].deliveryAcceptance).toBeTruthy();
      expect(returnableWorkflowDeliverySteps(loaded, source.id)).toEqual([], JSON.stringify(options));
      expect(() => blocked.workflow.update({ handoffId: blocked.root.id, action: 'return-delivery', stepId: source.id,
        attempt: 1, resultDigest: source.attempts[0].resultDigest, note: '原因明确' })).toThrow('goal-workflow-delivery-return-not-eligible');
      expect(blocked.store.db.prepare('SELECT status,reason FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(blocked.grantId))
        .toMatchObject({ status: 'complete', reason: null });
    }
  });

  it('shares returnable step selection with the UI, including a final step, but blocks a later receipt', async () => {
    const f = await fixture({ signedBefore: true });
    const workflow = f.workflow.get(f.root.id);
    expect(returnableWorkflowDeliverySteps(workflow, workflow.steps[2].id).map((step) => step.id)).toEqual([workflow.steps[2].id]);
    expect(returnableWorkflowDeliverySteps(workflow, workflow.steps[1].id).map((step) => step.id))
      .toEqual(workflow.steps.slice(1).map((step) => step.id));
    const signedDownstream = await fixture({ signedAfter: true });
    expect(returnableWorkflowDeliverySteps(signedDownstream.workflow.get(signedDownstream.root.id), signedDownstream.steps[0].id)).toEqual([]);
  });
});
