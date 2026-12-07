import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { compareWorkflowRunScopes, workflowReviewForAgent } from '../src/shared/workflow-run-reproduction.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { PREVIEW_TASK_WORKFLOW_AGENT_ID } from '../src/host/preview-company-roles.mjs';
import { ensurePreviewCompanyRoles } from '../src/host/preview-company-roles.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { suggestGoalWorkflow } from '../src/shared/goal-workflow-suggestions.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { goalWorkflowAgentContextDigest, goalWorkflowPlanDigest } from '../src/shared/goal-workflow-plan.mjs';
import { goalWorkflowOwnerSaveBinding } from '../src/shared/goal-workflow-owner-save.mjs';

const directories = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-goal-workflow-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return { store, stateDir };
}

async function createRootHandoff(store) {
  let card = store.saveCard({ title: '现有项目卡', projectName: '目标项目', description: '测试用现有卡片' });
  const agent = await store.createAgent({ name: '项目负责人', description: '负责目标项目执行', projectName: '目标项目' });
  card = store.saveCard({ ...card, responsibleAgentId: agent.id });
  return store.createHandoff({ requestId: randomUUID(), goal: '完成一项分阶段工作', cardId: card.id, agentId: agent.id });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('goal workflow lifecycle', () => {
  it('binds desktop result and review saves to the exact current attempt and receipt', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const workflow = createGoalWorkflowService(store);
    const plan = workflow.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized',
      steps: [{ title: '合成步骤', acceptance: '可核验' }] });
    const base = { handoffId: root.id, stepId: plan.steps[0].id };
    const first = workflow.update({ ...base, action: 'dispatch' }).steps[0];
    const submit = { ...base, action: 'submit', summary: '第一轮合成结果',
      ownerSave: { id: randomUUID(), binding: goalWorkflowOwnerSaveBinding(first) } };
    const submitted = workflow.update(submit).steps[0];
    expect(submitted.attempts[0].submissionSaveId).toBe(submit.ownerSave.id);
    expect(submitted.result).not.toHaveProperty('ownerSaveId');
    expect(() => workflow.update(submit)).toThrow('goal-workflow-owner-step-changed');

    const evidence = { ...base, action: 'review', attempt: 1, resultDigest: submitted.attempts[0].resultDigest, note: '合成证据' };
    const check = { itemId: submitted.acceptanceItems[0].id, evidence: evidence.note };
    const pending = { ...evidence, decision: 'pending_verification', checks: [{ ...check, status: 'pending_verification' }],
      ownerSave: { id: randomUUID(), binding: goalWorkflowOwnerSaveBinding(submitted) } };
    const reviewed = workflow.update(pending).steps[0];
    expect(reviewed.review.ownerSaveId).toBe(pending.ownerSave.id);
    expect(reviewed.status).toBe('submitted');
    expect(() => workflow.update({ ...pending, ownerSave: { ...pending.ownerSave, id: randomUUID() } }))
      .toThrow('goal-workflow-owner-step-changed');
    expect(workflow.get(root.id).steps[0].review.history).toBeUndefined();

    workflow.update({ ...evidence, decision: 'rework', checks: [{ ...check, status: 'rework' }],
      ownerSave: { id: randomUUID(), binding: goalWorkflowOwnerSaveBinding(reviewed) } });
    const second = workflow.update({ ...base, action: 'dispatch' }).steps[0];
    expect(second.attempt).toBe(2);
    expect(second.childHandoffId).not.toBe(first.childHandoffId);
    expect(() => workflow.update(submit)).toThrow('goal-workflow-owner-step-changed');
    expect(workflow.get(root.id).steps[0].status).toBe('dispatched');
    const legacy = workflow.update({ ...base, action: 'submit', summary: '旧调用提交第二轮结果' }).steps[0];
    expect(legacy.result.summary).toBe('旧调用提交第二轮结果');
    expect(legacy.attempts[0].submissionSaveId).toBe(submit.ownerSave.id);
  });

  it('resolves an execution link stored with a Unicode escape in the workflow JSON', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const workflow = createGoalWorkflowService(store);
    const planned = workflow.update({ handoffId: root.id, action: 'plan', steps: [{ title: '合成步骤', acceptance: '可核验' }] });
    const stepId = planned.steps[0].id;
    const dispatched = workflow.update({ handoffId: root.id, action: 'dispatch', stepId });
    const childId = dispatched.steps[0].childHandoffId;
    workflow.update({ handoffId: root.id, action: 'submit', stepId, summary: '合成结果' });
    const row = store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(root.id);
    const escapedId = `\\u${childId.charCodeAt(0).toString(16).padStart(4, '0')}${childId.slice(1)}`;
    const escapedJson = row.workflow_json.replaceAll(childId, escapedId);
    expect(escapedJson).not.toContain(JSON.stringify(childId));
    store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(escapedJson, root.id);
    expect(workflow.get(childId)).toMatchObject({ parentHandoffId: root.id, taskRelation: { stepId, attempt: 1, role: 'executor' } });
    expect(workflow.getCompletedSourceOrigin(childId)).toMatchObject({ rootHandoffId: root.id, stepId, attempt: 1 });
  });

  it('binds the optional managed DSH workspace and preset into the Owner preview digest', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '文件工作流审查者', description: '独立审查合成成果', projectName: '目标项目' });
    const workflow = createGoalWorkflowService(store);
    workflow.update({ handoffId: root.id, action: 'plan', steps: [{ title: '合成文件阶段', acceptance: '结果可读取复核' }] });
    const stepId = workflow.get(root.id).steps[0].id;
    const continuation = createGoalWorkflowContinuation({ store, workflow,
      resolveRoute: async () => ({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } }),
      issueNativeAuthorization: async () => ({ authorizationId: 'synthetic-native-id' }), startHandoff: async () => {} });
    const assigned = { assigneeAgentIds: { [stepId]: root.agentId }, reviewerAgentIds: { [stepId]: reviewer.id } };
    const selection = { workspaceId: 'synthetic-workspace', workspacePath: 'C:\\synthetic', workspaceCanonicalPath: 'C:\\synthetic',
      permissionPreset: 'workspace-write', presetSpec: { sandbox: 'workspace-write', approval: 'ask' } };
    const legacy = await continuation.preview(root.id, assigned);
    expect(legacy.fileTools).toBeUndefined();
    const withFiles = await continuation.preview(root.id, { ...assigned, fileTools: selection });
    expect(withFiles.fileTools).toEqual({ version: 1, selection, digest: createHash('sha256').update(JSON.stringify(selection), 'utf8').digest('hex') });
    await expect(continuation.issue({ handoffId: root.id, ...assigned, fileTools: { ...selection, workspaceId: 'changed-workspace' },
      expectedPreviewDigest: withFiles.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 4, maxDispatches: 2 }))
      .rejects.toThrow('goal-workflow-continuation-preview-stale');
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(root.id).count).toBe(0);
  });

  it('returns the issued continuation role and Owner workspace binding from the real store getter', async () => {
    const { store } = openStore();
    store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id, rel_path))');
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '真实stage回读审查者', description: '独立审查', projectName: '目标项目' });
    const workflow = createGoalWorkflowService(store);
    workflow.update({ handoffId: root.id, action: 'plan', steps: [{ title: '绑定文件能力', acceptance: '产物可检查' }] });
    const stepId = workflow.get(root.id).steps[0].id;
    const fileTools = { workspaceId: 'synthetic-workspace', workspacePath: 'C:\\synthetic', workspaceCanonicalPath: 'C:\\synthetic',
      permissionPreset: 'workspace-write', presetSpec: { sandbox: 'workspace-write', approval: 'ask' } };
    const continuation = createGoalWorkflowContinuation({ store, workflow,
      resolveRoute: async () => ({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } }),
      issueNativeAuthorization: async ({ handoff, grant, participant, goalWorkflowStage }) => {
        const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: participant.provider,
          model: participant.model, allowDshFileTools: true, goalWorkflowStage });
        return store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
          provider: participant.provider, model: participant.model, modelSelection: preview.modelSelection,
          expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: true }),
          expiresAt: grant.expiresAt, maxModelRequests: grant.maxModelRequests,
          allowArchiveExcerpts: false, allowDshFileTools: true,
          snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest, goalWorkflowStage });
      },
      startHandoff: async (handoffId) => {
        const task = store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
        store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
          .run('synthetic-stage-session', task.request_id, handoffId);
      } });
    const preview = await continuation.preview(root.id, { assigneeAgentIds: { [stepId]: root.agentId }, reviewerAgentIds: { [stepId]: reviewer.id }, fileTools });
    await continuation.issue({ handoffId: root.id, assigneeAgentIds: { [stepId]: root.agentId }, reviewerAgentIds: { [stepId]: reviewer.id },
      fileTools, expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 4, maxDispatches: 2 });
    const childId = workflow.get(root.id).steps[0].childHandoffId;
    const native = store.getNativeTextAuthorization(childId);
    expect(native.goalWorkflowStage).toMatchObject({ role: 'executor', stepId, fileTools: preview.fileTools });
    expect(store.getManagedSessionExecutionChoice(childId).nativeSessionSettings).toMatchObject({
      workspaceId: fileTools.workspaceId, workspaceCanonicalPath: fileTools.workspaceCanonicalPath,
      permissionPreset: fileTools.permissionPreset, nativeAuthorizationId: native.authorizationId,
    });
    store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET model_requests=max_model_requests,dispatches=max_dispatches
      WHERE grant_id=?`).run(continuation.get(root.id).grantId);
    store.db.prepare(`UPDATE workbench_native_text_authorizations SET model_requests=max_model_requests WHERE handoff_id=?`).run(childId);
    const exhausted = store.getNativeTextAuthorization(childId);
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(childId);
    expect(exhausted.status).toBe('exhausted');
    expect(store.isGoalWorkflowContinuationTaskValid(task, store.getHandoff(childId), exhausted, { allowBudgetExhausted: true })).toBe(true);
    expect(store.isGoalWorkflowContinuationTaskValid(task, store.getHandoff(childId), exhausted)).toBe(false);
  });

  it('offers one explicit continuation attempt for a returned rework step', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '返工复核者', description: '独立复核', projectName: '目标项目' });
    const workflow = createGoalWorkflowService(store);
    const planned = workflow.update({ handoffId: root.id, action: 'plan', steps: [{ title: '待返工阶段', acceptance: '给出可检查的依据。' }] });
    const stepId = planned.steps[0].id;
    workflow.update({ handoffId: root.id, action: 'dispatch', stepId });
    workflow.update({ handoffId: root.id, action: 'submit', stepId, summary: '首轮结果' });
    workflow.update({ handoffId: root.id, action: 'review', stepId, decision: 'rework', note: '补充可核验依据。' });
    const continuation = createGoalWorkflowContinuation({ store, workflow,
      resolveRoute: async () => ({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } }),
      issueNativeAuthorization: async () => ({ authorizationId: 'synthetic-native-id' }),
      startHandoff: async (handoffId) => {
        const task = store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
        store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
          .run('synthetic-rework-session', task.request_id, handoffId);
      } });
    const priorTime = new Date().toISOString();
    store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
      (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,reason,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,'paused','owner-delivery-returned',?,?)`).run('synthetic-prior-rework-grant', root.id, 'synthetic-prior-plan-digest',
      JSON.stringify({ version: 1, plan: [], participants: {}, routineRework: { finalTextReview: true } }),
      Date.now() + 60_000, 4, 4, 8, 6, priorTime, priorTime);
    const preview = await continuation.preview(root.id, { assigneeAgentIds: { [stepId]: root.agentId }, reviewerAgentIds: { [stepId]: reviewer.id } });
    expect(preview.finalTextReview).toBe(true);
    expect(preview.routineRework).toBeUndefined();
    await expect(continuation.resume(root.id)).rejects.toThrow('goal-workflow-continuation-owner-delivery-return-reissue-required');
    expect(preview.plan[0]).toMatchObject({ id: stepId, assigneeId: root.agentId, reviewerAgentId: reviewer.id });
    expect(preview).toMatchObject({ usedDispatches: 4, usedModelRequests: 6, maxDispatches: 6 });
    expect(preview.reworkBindings).toEqual([expect.objectContaining({ stepId, sourceAttempt: 1,
      sourceChildHandoffId: expect.any(String), sourceResultDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      sourceReviewDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })]);
    const issued = await continuation.issue({ handoffId: root.id, assigneeAgentIds: { [stepId]: root.agentId },
      reviewerAgentIds: { [stepId]: reviewer.id }, expectedPreviewDigest: preview.previewDigest,
      expiresAt: Date.now() + 60_000, maxModelRequests: 8, maxDispatches: 6 });
    const attempt2 = workflow.get(root.id).steps[0];
    expect(attempt2).toMatchObject({ status: 'dispatched', attempt: 2,
      attempts: [{ attempt: 1, status: 'rework' }, { attempt: 2, status: 'dispatched' }] });
    const task = store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks
      WHERE root_handoff_id=? AND step_id=? AND attempt=2 AND role='executor'`).get(root.id, stepId);
    expect(task).toMatchObject({ grant_id: issued.grantId, attempt: 2, role: 'executor', status: 'running' });
    expect(store.getHandoff(task.handoff_id).execution.status).toBe('running');
    expect(continuation.get(root.id).dispatches).toBe(5);
    const taskContext = workflow.getTaskContextForPrompt({ handoff: store.getHandoff(task.handoff_id),
      sessionId: 'synthetic-rework-session', requestId: task.request_id });
    expect(taskContext).toContain('补充可核验依据。');
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='pending' WHERE id=?`).run(task.handoff_id);
    workflow.update({ handoffId: root.id, action: 'submit', stepId, summary: '第二轮结果' });
    workflow.update({ handoffId: root.id, action: 'review', stepId, decision: 'rework', note: '仍需补证' });
    store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status='completed' WHERE request_id=?`).run(task.request_id);
    const stopped = await continuation.advance(root.id);
    expect(stopped).toMatchObject({ status: 'paused', reason: 'independent-review-requested-rework' });
    expect(workflow.get(root.id).steps[0].attempt).toBe(2);
  });

  it('invalidates a continuation preview when a participant profile context changes before approval', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '合成审查者', description: '原职责', projectName: '目标项目' });
    const workflow = createGoalWorkflowService(store);
    workflow.update({ handoffId: root.id, action: 'plan', steps: [{ title: '合成阶段', acceptance: '有可核验结果' }] });
    const stepId = workflow.get(root.id).steps[0].id;
    const continuation = createGoalWorkflowContinuation({ store, workflow,
      resolveRoute: async () => ({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } }),
      issueNativeAuthorization: async () => ({ authorizationId: 'synthetic-native-id' }), startHandoff: async () => {} });
    const assigned = { assigneeAgentIds: { [stepId]: root.agentId }, reviewerAgentIds: { [stepId]: reviewer.id } };
    const preview = await continuation.preview(root.id, assigned);
    await store.updateAgent({ id: reviewer.id, description: '已改变的岗位说明' });
    await expect(continuation.issue({ handoffId: root.id, ...assigned, expectedPreviewDigest: preview.previewDigest,
      expiresAt: Date.now() + 60_000, maxModelRequests: 4, maxDispatches: 2 })).rejects.toThrow('goal-workflow-continuation-preview-stale');
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(root.id).count).toBe(0);
  });

  it('does not replace a mother grant cancelled while renewal route resolution is pending', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '异步路由审查者', description: '合成审核', projectName: '目标项目' });
    const workflow = createGoalWorkflowService(store);
    workflow.update({ handoffId: root.id, action: 'plan', steps: [
      { title: '已登记阶段', acceptance: '有可核验结果' }, { title: '尚未派发阶段', acceptance: '继续工作' },
    ] });
    const steps = workflow.get(root.id).steps;
    let blockRoutes = false;
    const routeEntered = deferred();
    const routeRelease = deferred();
    const started = [];
    const continuation = createGoalWorkflowContinuation({ store, workflow,
      resolveRoute: async () => {
        if (blockRoutes) { routeEntered.resolve(); await routeRelease.promise; }
        return { provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } };
      },
      issueNativeAuthorization: async () => ({ authorizationId: randomUUID() }),
      startHandoff: async (handoffId) => {
        started.push(handoffId);
        store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=? WHERE id=?`)
          .run(`${handoffId}-synthetic-session`, `${handoffId}-synthetic-request`, handoffId);
      } });
    const assigned = { assigneeAgentIds: Object.fromEntries(steps.map((step) => [step.id, root.agentId])),
      reviewerAgentIds: Object.fromEntries(steps.map((step) => [step.id, reviewer.id])) };
    const initialPreview = await continuation.preview(root.id, assigned);
    await continuation.issue({ handoffId: root.id, ...assigned, expectedPreviewDigest: initialPreview.previewDigest,
      expiresAt: Date.now() + 60_000, maxModelRequests: 4, maxDispatches: 4 });
    const firstChildId = workflow.get(root.id).steps[0].childHandoffId;
    const firstChild = store.getHandoff(firstChildId);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: 'synthetic collected stage', evidence: ['test-only completed stage'] }), new Date().toISOString(), firstChildId);
    workflow.captureCompletedChild(root.id, steps[0].id, firstChildId, continuation.get(root.id).grantId);
    store.db.prepare("UPDATE workbench_goal_workflow_continuation_tasks SET status='completed' WHERE handoff_id=?").run(firstChildId);
    expect(workflow.get(root.id).steps[0].status).toBe('submitted');
    await continuation.pause(root.id);
    const renewalPreview = await continuation.preview(root.id, assigned);
    blockRoutes = true;
    const renewal = continuation.issue({ handoffId: root.id, ...assigned, expectedPreviewDigest: renewalPreview.previewDigest,
      expiresAt: Date.now() + 60_000, maxModelRequests: 6, maxDispatches: 4 });
    await routeEntered.promise;
    await continuation.cancel(root.id);
    routeRelease.resolve();
    await expect(renewal).rejects.toThrow('goal-workflow-continuation-preview-stale');
    expect(continuation.get(root.id)).toMatchObject({ status: 'cancelled', reason: 'owner-cancelled' });
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(root.id).count).toBe(1);
    expect(store.db.prepare("SELECT count(*) AS count FROM workbench_goal_workflow_continuations WHERE root_handoff_id=? AND status='active'").get(root.id).count).toBe(0);
    expect(started).toHaveLength(1);
  }, 15_000);

  it('allows only one first mother grant from a shared empty-state preview', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '并发审查者', description: '合成审核', projectName: '目标项目' });
    const workflow = createGoalWorkflowService(store);
    workflow.update({ handoffId: root.id, action: 'plan', steps: [{ title: '唯一阶段', acceptance: '有可核验结果' }] });
    const stepId = workflow.get(root.id).steps[0].id;
    const started = [];
    const continuation = createGoalWorkflowContinuation({ store, workflow,
      resolveRoute: async () => ({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } }),
      issueNativeAuthorization: async () => ({ authorizationId: randomUUID() }),
      startHandoff: async (handoffId) => {
        started.push(handoffId);
        store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=? WHERE id=?`)
          .run(`${handoffId}-synthetic-session`, `${handoffId}-synthetic-request`, handoffId);
      } });
    const assigned = { assigneeAgentIds: { [stepId]: root.agentId }, reviewerAgentIds: { [stepId]: reviewer.id } };
    const preview = await continuation.preview(root.id, assigned);
    const input = { handoffId: root.id, ...assigned, expectedPreviewDigest: preview.previewDigest,
      expiresAt: Date.now() + 60_000, maxModelRequests: 4, maxDispatches: 2 };
    const outcomes = await Promise.allSettled([continuation.issue(input), continuation.issue(input)]);
    expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === 'rejected')).toHaveLength(1);
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(root.id).count).toBe(1);
    expect(store.db.prepare("SELECT count(*) AS count FROM workbench_goal_workflow_continuations WHERE root_handoff_id=? AND status='active'").get(root.id).count).toBe(1);
    expect(started).toHaveLength(1);
  });

  it('reopens active continuation paused and waits for Owner resume after a completed child is reconciled', async () => {
    const { store, stateDir } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '重启后审查者', description: '独立核对阶段结果', projectName: '目标项目' });
    const workflow = createGoalWorkflowService(store);
    workflow.update({ handoffId: root.id, action: 'plan', steps: [
      { title: '重启前阶段', acceptance: '阶段结果可核验' },
      { title: '重启后阶段', acceptance: '后续结果可核验' },
    ] });
    const firstStep = workflow.get(root.id).steps[0];
    const assigned = { assigneeAgentIds: { [firstStep.id]: root.agentId },
      reviewerAgentIds: Object.fromEntries(workflow.get(root.id).steps.map((step) => [step.id, reviewer.id])) };
    const started = [];
    let activeStore = store;
    const dependencies = {
      resolveRoute: async () => ({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } }),
      issueNativeAuthorization: async () => ({ authorizationId: randomUUID() }),
      startHandoff: async (handoffId) => {
        started.push(handoffId);
        activeStore.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=? WHERE id=?`)
          .run(`${handoffId}-synthetic-session`, `${handoffId}-synthetic-request`, handoffId);
      },
    };
    let continuation = createGoalWorkflowContinuation({ store, workflow, ...dependencies });
    const preview = await continuation.preview(root.id, assigned);
    await continuation.issue({ handoffId: root.id, ...assigned, expectedPreviewDigest: preview.previewDigest,
      expiresAt: Date.now() + 60_000, maxModelRequests: 4, maxDispatches: 4 });
    const childId = workflow.get(root.id).steps[0].childHandoffId;
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='synthetic-session',
      execution_request_id='synthetic-request' WHERE id=?`).run(childId);
    const originalResult = { version: 1, summary: '重启前已完成的阶段', metrics: [] };
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`)
      .run(JSON.stringify(originalResult), childId);
    expect(started).toEqual([childId]);

    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    activeStore = reopened;
    const reopenedWorkflow = createGoalWorkflowService(reopened);
    continuation = createGoalWorkflowContinuation({ store: reopened, workflow: reopenedWorkflow, ...dependencies });
    expect(continuation.get(root.id)).toMatchObject({ status: 'paused', reason: 'host-restarted' });

    await continuation.onTerminal(childId);
    expect(reopened.getHandoff(childId).execution.result).toEqual(originalResult);
    expect(reopenedWorkflow.get(root.id).steps[0].status).toBe('submitted');
    expect(started).toEqual([childId]);

    await continuation.resume(root.id);
    expect(started).toHaveLength(2);
    expect(reopened.getHandoff(started[1]).agentId).toBe(reviewer.id);
    expect(continuation.get(root.id).modelRequests).toBe(0);
  });

  it('binds independent review tasks to the current result digest and a separate native session', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '独立复核', description: '复核本轮结果', projectName: '目标项目' });
    let context = { actorId: root.agentId, sessionId: 'coordinator-session', taskId: root.id, role: 'coordinator',
      handoffId: root.id, projectName: '目标项目', parentHandoffId: root.id };
    const service = createGoalWorkflowService(store, { resolveAgentContext: () => context });
    const planned = service.updateAsAgent({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized',
      steps: [{ title: '完成工作', acceptance: '结果存在\n依据可检查' }] });
    const step = planned.steps[0];
    const dispatched = service.updateAsAgent({ handoffId: root.id, action: 'dispatch', stepId: step.id }).steps[0];
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_session_id='worker-session',execution_request_id='worker-request' WHERE id=?`)
      .run(JSON.stringify({ version: 1, summary: '完成结果' }), dispatched.childHandoffId);
    context = { actorId: root.agentId, sessionId: 'worker-session', taskId: dispatched.childHandoffId, role: 'executor',
      handoffId: dispatched.childHandoffId, projectName: '目标项目', parentHandoffId: root.id,
      childHandoffId: dispatched.childHandoffId, stepId: step.id, attempt: 1, requestId: 'worker-request' };
    const submitted = service.updateAsAgent({ handoffId: root.id, action: 'submit', stepId: step.id }, dispatched.childHandoffId);
    const current = submitted.steps[0];
    const digest = current.attempts[0].resultDigest;

    context = { actorId: root.agentId, sessionId: 'coordinator-session', taskId: root.id, role: 'coordinator',
      handoffId: root.id, projectName: '目标项目', parentHandoffId: root.id };
    const assignment = service.updateAsAgent({ handoffId: root.id, action: 'assign-review', stepId: step.id, reviewerAgentId: reviewer.id });
    const reviewHandoffId = assignment.reviewHandoffId;
    expect(service.updateAsAgent({ handoffId: root.id, action: 'assign-review', stepId: step.id, reviewerAgentId: reviewer.id }).reviewHandoffId).toBe(reviewHandoffId);
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'assign-review', stepId: step.id, reviewerAgentId: root.agentId })).toThrow('goal-workflow-reviewer-binding-conflict');
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='review-session',execution_request_id='review-request' WHERE id=?`).run(reviewHandoffId);
    context = { actorId: reviewer.id, sessionId: 'review-session', taskId: reviewHandoffId, role: 'task_workflow',
      handoffId: reviewHandoffId, projectName: '目标项目', parentHandoffId: root.id, stepId: step.id, attempt: 1,
      resultDigest: digest, requestId: 'review-request' };
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'accept', note: '不匹配摘要', attempt: 1, resultDigest: 'wrong',
      checks: current.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: '核对完成' })) }, reviewHandoffId)).toThrow('goal-workflow-review-result-binding-required');
    const accepted = service.updateAsAgent({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'accept', note: '独立复核通过', attempt: 1, resultDigest: digest,
      checks: current.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: `核对：${item.criterion}` })) }, reviewHandoffId);
    expect(accepted.steps[0].review.reviewTask).toMatchObject({ handoffId: reviewHandoffId, sessionId: 'review-session', requestId: 'review-request', reviewerAgentId: reviewer.id });
    expect(service.get(root.id).steps[0].reviewAssignment).toMatchObject({ handoffId: reviewHandoffId, reviewerAgentId: reviewer.id, status: 'running' });
    expect(JSON.parse(store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(root.id).workflow_json).steps[0].reviewAssignment).toBeUndefined();
  });

  it('captures discovery review only from a completed, current reviewer result and replays idempotently', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '发现审核者', description: '合成独立审核', projectName: '目标项目' });
    let context = { actorId: root.agentId, sessionId: 'manager-session', taskId: root.id, role: 'coordinator',
      handoffId: root.id, projectName: '目标项目', parentHandoffId: root.id };
    const workflow = createGoalWorkflowService(store, { resolveAgentContext: () => context });
    const step = workflow.updateAsAgent({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized',
      steps: [{ title: '审核建议', acceptance: '建议范围可核验\n来源回执可核验' }] }).steps[0];
    const dispatched = workflow.updateAsAgent({ handoffId: root.id, action: 'dispatch', stepId: step.id }).steps[0];
    const sourceResult = { version: 1, summary: '合成来源任务已完成', metrics: [] };
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_session_id='source-session',execution_request_id='source-request' WHERE id=?`)
      .run(JSON.stringify(sourceResult), dispatched.childHandoffId);
    const sourceEvidence = workflow.captureCompletedExternalResult(root.id, step.id, dispatched.childHandoffId);
    expect(sourceEvidence.resultDigest).toBe(createHash('sha256').update(JSON.stringify(sourceResult)).digest('hex'));
    const assignment = workflow.update({ handoffId: root.id, action: 'assign-review', stepId: step.id, reviewerAgentId: reviewer.id });
    const reviewHandoff = store.getHandoff(assignment.reviewHandoffId);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='review-session',execution_request_id='review-request' WHERE id=?`)
      .run(reviewHandoff.id);
    for (const agentId of [root.agentId, reviewer.id]) {
      const unrelated = store.createHandoff({ requestId: randomUUID(), goal: 'Previously saved workflow', cardId: root.cardId, agentId });
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_session_id=?,
          execution_request_id=?,execution_model_selection_json='{invalid' WHERE id=?`)
        .run('unrelated-session', 'unrelated-request', unrelated.id);
    }
    const packetDigest = 'a'.repeat(64);
    workflow.bindDiscoveryReview(reviewHandoff.id, { subjectId: 'synthetic-subject', packetDigest,
      sourceHandoffId: dispatched.childHandoffId, sourceSessionId: 'source-session', sourceRequestId: 'source-request',
      sourceResultDigest: sourceEvidence.resultDigest });
    const resultDigest = assignment.steps[0].attempts[0].resultDigest;
    context = { actorId: reviewer.id, sessionId: 'review-session', taskId: reviewHandoff.id, role: 'reviewer',
      handoffId: reviewHandoff.id, projectName: '目标项目', parentHandoffId: root.id, stepId: step.id,
      attempt: 1, resultDigest, requestId: 'review-request' };
    expect(() => workflow.updateAsAgent({ handoffId: root.id, action: 'review', stepId: step.id,
      decision: 'accept', note: '不允许运行中审核' }, reviewHandoff.id)).toThrow('goal-workflow-discovery-review-requires-completed-result');
    const reviewOutput = { version: 1, summary: JSON.stringify({ subjectId: 'synthetic-subject', packetDigest,
      decision: 'accept', note: '建议范围及回执均已核验', checks: assignment.steps[0].acceptanceItems.map((item) =>
        ({ itemId: item.id, status: 'passed', evidence: `已核验：${item.criterion}` })) }), metrics: [] };
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`)
      .run(JSON.stringify(reviewOutput), reviewHandoff.id);
    const captured = workflow.captureCompletedDiscoveryReview(reviewHandoff.id);
    expect(captured).toMatchObject({ subjectId: 'synthetic-subject', decision: 'accept', stepStatus: 'accepted' });
    expect(workflow.captureCompletedDiscoveryReview(reviewHandoff.id)).toMatchObject({
      subjectId: 'synthetic-subject', decision: 'accept', stepStatus: 'accepted', resultDigest: captured.resultDigest,
    });
    const staleOutput = { ...reviewOutput, summary: JSON.stringify({ subjectId: 'synthetic-subject', packetDigest: 'b'.repeat(64),
      decision: 'accept', note: '已变更', checks: [] }) };
    store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?').run(JSON.stringify(staleOutput), reviewHandoff.id);
    expect(() => workflow.captureCompletedDiscoveryReview(reviewHandoff.id)).toThrow('goal-workflow-discovery-review-result-stale');
  });

  it.each(['child-failed', 'paused', 'cancelled', 'expired'])('does not resend discovery work after %s or parent grant loss during route resolution', async (mutation) => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const reviewer = await store.createAgent({ name: '续作审核员', description: '合成续作审核', projectName: '目标项目' });
    const workflow = createGoalWorkflowService(store);
    const plan = workflow.update({ handoffId: root.id, action: 'plan', steps: [
      { title: '已批准的采纳工作', acceptance: '按当前CEO任务范围执行', executionKind: 'local_text', assigneeId: root.agentId, reviewerAgentId: reviewer.id },
      { title: '等待预算核验的第二项', acceptance: '第二项必须使用同一明确授权', executionKind: 'local_text', assigneeId: root.agentId, reviewerAgentId: reviewer.id },
    ] }).steps;
    const [step, secondStep] = plan;
    const issued = [];
    const started = [];
    const modelSelection = { source: 'dsh-default', selection: null };
    let blockRoute = false;
    const routeEntered = deferred();
    const routeRelease = deferred();
    const resolveRoute = async () => ({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection });
    let continuation;
    let completeInsideStart = false;
    continuation = createGoalWorkflowContinuation({ store, workflow, resolveRoute: async () => {
      if (blockRoute) { routeEntered.resolve(); await routeRelease.promise; }
      return resolveRoute();
    },
      issueNativeAuthorization: async () => { issued.push('issue'); return { authorizationId: randomUUID() }; },
      startHandoff: async (handoffId) => {
        started.push(handoffId);
        if (completeInsideStart) {
          completeInsideStart = false;
          store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_session_id='fast-worker-session',
            execution_request_id='fast-worker-request',execution_result_json=? WHERE id=?`)
            .run(JSON.stringify({ summary: 'completed before start returned', evidence: ['synthetic fast terminal'] }), handoffId);
          await continuation.onTerminal(handoffId);
        } else store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=? WHERE id=?`)
          .run(`fast-start-${started.length}`, `fast-request-${started.length}`, handoffId);
      } });
    const contextFor = (agentId) => {
      const agent = store.getEnabledAgentProfile(agentId);
      const org = store.getOrganizationCatalog();
      return { id: agent.id, name: agent.name, description: agent.description, projectName: agent.projectName,
        roleLabel: agent.roleLabel ?? null, position: org.positions.find((item) => item.id === agent.positionId) ?? null,
        skills: org.skills.filter((item) => (agent.skillIds ?? []).includes(item.id)) };
    };
    const employee = store.getEnabledAgentProfile(root.agentId);
    const participant = (agentId) => {
      const agent = store.getEnabledAgentProfile(agentId);
      return { agentId, projectName: agent.projectName, instructionsDigest: createHash('sha256').update(agent.instructions ?? '').digest('hex'),
        contextDigest: goalWorkflowAgentContextDigest(contextFor(agentId)), provider: 'synthetic-provider', model: 'synthetic-model',
        modelSelection, roles: agentId === root.agentId ? ['executor'] : ['reviewer'] };
    };
    const snapshotDigest = createHash('sha256').update(JSON.stringify(root.snapshot)).digest('hex');
    const policy = { version: 1, rootHandoffId: root.id, goal: root.goal, cardId: root.cardId, projectName: '目标项目',
      agentId: root.agentId, snapshotDigest, plan: plan.map((item) => ({ id: item.id, title: item.title, acceptance: item.acceptance,
        executionKind: item.executionKind, assigneeId: root.agentId, reviewerAgentId: reviewer.id })),
      participants: { [root.agentId]: participant(root.agentId), [reviewer.id]: participant(reviewer.id) },
      operations: ['native_text', 'independent_review'], archiveExcerpts: false, metrics: false,
      osFiles: false, terminal: false, network: false, externalSend: false };
    const grantId = randomUUID();
    store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
      (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,created_at,updated_at)
      VALUES (?,?,?,?,?,2,0,2,0,'active',?,?)`).run(grantId, root.id, goalWorkflowPlanDigest(workflow.get(root.id)), JSON.stringify(policy),
      Date.now() + 60_000, new Date().toISOString(), new Date().toISOString());
    const pending = await continuation.reservePendingDiscoveryAdoption(root.id, step.id, root.agentId);
    expect(store.getHandoff(pending.handoffId).execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null });
    expect(continuation.get(root.id)).toMatchObject({ dispatches: 1, tasks: [{ handoffId: pending.handoffId, pendingOnly: 1 }] });
    expect(issued).toEqual([]);
    expect(started).toEqual([]);

    const child = store.getHandoff(pending.handoffId);
    if (mutation === 'child-failed') {
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='synthetic-failed-child-session',
        execution_request_id='synthetic-failed-child-request' WHERE id=?`).run(child.id);
      store.failHandoffExecution(child.id, 'synthetic child failure', 'failed');
      await continuation.onTerminal(child.id);
      expect(store.getHandoff(child.id).execution.status).toBe('failed');
      expect(continuation.get(root.id).status).toBe('failed-result');
      expect(continuation.get(root.id).dispatches).toBe(1);
      expect(continuation.get(root.id).tasks).toHaveLength(1);
      expect(started).toEqual([]); expect(issued).toEqual([]);
      return;
    }
    store.db.prepare(`INSERT INTO workbench_native_text_authorizations
      (authorization_id,handoff_id,employee_id,snapshot_digest,instructions_digest,model_selection_json,provider_id,model_id,
       allow_archive_excerpts,max_model_requests,model_requests,expires_at,revoked_at,issued_at)
      VALUES (?,?,?,?,?,?,?, ?,0,1,0,?,?,?)`).run(randomUUID(), child.id, child.agentId, snapshotDigest,
      createHash('sha256').update(employee.instructions ?? '').digest('hex'), JSON.stringify(modelSelection),
      'synthetic-provider', 'synthetic-model', Date.now() + 60_000, new Date().toISOString(), new Date().toISOString());
    await continuation.advance(root.id);
    await continuation.onTerminal(child.id);
    await continuation.pause(root.id);
    await continuation.resume(root.id);
    expect(issued).toEqual([]);
    expect(started).toEqual([]);
    expect(store.getHandoff(child.id).execution.status).toBe('pending');
    expect(continuation.get(root.id).dispatches).toBe(1);
    blockRoute = true;
    const secondReservation = continuation.reservePendingDiscoveryAdoption(root.id, secondStep.id, root.agentId);
    await routeEntered.promise;
    if (mutation === 'cancelled') await continuation.cancel(root.id);
    else if (mutation === 'expired') store.db.prepare('UPDATE workbench_goal_workflow_continuations SET expires_at=? WHERE grant_id=?').run(Date.now() - 1, grantId);
    else await continuation.pause(root.id);
    routeRelease.resolve();
    await expect(secondReservation).rejects.toThrow('goal-workflow-discovery-adoption-authority-unavailable');
    expect(continuation.get(root.id).dispatches).toBe(1);
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=? AND step_id=?')
      .get(root.id, secondStep.id).count).toBe(0);
    expect(started).toEqual([]);
    expect(issued).toEqual([]);
    expect(store.getHandoff(child.id).execution.status).toBe(mutation === 'cancelled' ? 'cancelled' : 'pending');
    if (mutation === 'paused') {
      blockRoute = false;
      await continuation.resume(root.id);
      completeInsideStart = true;
      const fastActivation = await continuation.activatePendingDiscoveryAdoption(root.id, step.id, root.agentId);
      expect(fastActivation).toMatchObject({ handoffId: child.id, status: 'started' });
      expect(store.getHandoff(child.id).execution.status).toBe('completed');
      expect(continuation.get(root.id).tasks.find((task) => task.handoffId === child.id).status).toBe('completed');
    }
  }, 15_000);

  it('collects a completed child in a separately assigned CEO turn before independent rework review', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    ensureDefaultOrganization(store);
    const reviewer = await store.createAgent({ name: '返工复核人', description: '独立复核本轮交付', projectName: '目标项目' });
    let context = { actorId: root.agentId, sessionId: 'plan-session', taskId: root.id, role: 'coordinator',
      handoffId: root.id, projectName: '目标项目', parentHandoffId: root.id };
    const service = createGoalWorkflowService(store, { resolveAgentContext: () => context });
    const step = service.updateAsAgent({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: [{ title: '实际执行', acceptance: '结果可检查' }] }).steps[0];
    const assigned = service.updateAsAgent({ handoffId: root.id, action: 'dispatch', stepId: step.id }).steps[0];
    const original = { summary: '孩子任务完成', evidence: ['执行记录'] };
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_session_id='worker-session',execution_request_id='worker-request' WHERE id=?`)
      .run(JSON.stringify(original), assigned.childHandoffId);
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed' WHERE id=?").run(root.id);
    const collector = service.createCollectionHandoff(root.id, step.id);
    expect(collector.agentId).toBe(DEFAULT_CEO_AGENT_ID);
    expect(service.createCollectionHandoff(root.id, step.id).id).toBe(collector.id);
    const assignment = service.getCollectionAssignment(collector.id);
    expect(assignment).toMatchObject({ rootHandoffId: root.id, stepId: step.id, attempt: 1, current: true });
    expect(service.get(collector.id, { includeAssignedStepTitle: true })).toMatchObject({ parentHandoffId: root.id,
      taskRelation: { role: 'collector', stepId: step.id, stepTitle: '实际执行', attempt: 1 } });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='collector-session',execution_request_id='collector-request' WHERE id=?`).run(collector.id);
    context = { actorId: DEFAULT_CEO_AGENT_ID, sessionId: 'collector-session', taskId: collector.id, role: 'ceo',
      handoffId: collector.id, projectName: '目标项目', parentHandoffId: root.id, stepId: step.id,
      attempt: 1, resultDigest: assignment.resultDigest, requestId: 'collector-request' };
    const collected = service.updateAsAgent({ handoffId: root.id, action: 'collect-results', stepId: step.id }, collector.id);
    expect(collected.steps[0].result).toMatchObject({ ...original, source: 'workbench_execution' });
    expect(service.getCollectionAssignment(collector.id).current).toBe(true);
    const assignedReview = service.updateAsAgent({ handoffId: root.id, action: 'assign-review', stepId: step.id, reviewerAgentId: reviewer.id }, collector.id);
    const reviewTask = store.getHandoff(assignedReview.reviewHandoffId);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='review-session',execution_request_id='review-request' WHERE id=?`).run(reviewTask.id);
    const digest = assignedReview.steps[0].attempts[0].resultDigest;
    context = { actorId: reviewer.id, sessionId: 'review-session', taskId: reviewTask.id, role: 'reviewer',
      handoffId: reviewTask.id, projectName: '目标项目', parentHandoffId: root.id, stepId: step.id,
      attempt: 1, resultDigest: digest, requestId: 'review-request' };
    const rework = service.updateAsAgent({ handoffId: root.id, action: 'review', stepId: step.id,
      decision: 'rework', note: '需补一项证据', attempt: 1, resultDigest: digest,
      checks: assignedReview.steps[0].acceptanceItems.map((item) => ({ itemId: item.id, status: 'rework', evidence: '尚缺：' + item.criterion })) }, reviewTask.id);
    expect(rework.steps[0]).toMatchObject({ status: 'rework', attempts: [{ attempt: 1, review: { decision: 'rework' } }] });
    const second = service.update({ handoffId: root.id, action: 'dispatch', stepId: step.id });
    expect(second.steps[0]).toMatchObject({ status: 'dispatched', attempt: 2 });
    expect(second.steps[0].childHandoffId).not.toBe(assigned.childHandoffId);
  });

  it('persists a real card workflow through dispatch, rework history, acceptance, and archive', async () => {
    const { store, stateDir } = openStore();
    const root = await createRootHandoff(store);
    const handoffCount = Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count);
    const interruptedRequestId = randomUUID();
    expect(() => store.createHandoff({ requestId: interruptedRequestId, goal: '应随回调回滚', cardId: root.cardId, agentId: root.agentId }, () => { throw new Error('callback-failed'); })).toThrow('callback-failed');
    expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count)).toBe(handoffCount);
    let service = createGoalWorkflowService(store);
    expect(service.get(root.id)).toBeNull();
    expect(() => service.update({ handoffId: root.id, action: 'plan', steps: [{ title: '标题'.repeat(100), acceptance: '验收'.repeat(200) }] })).toThrow('goal-workflow-step-exceeds-handoff-limit');
    const planned = service.update({ handoffId: root.id, action: 'plan', steps: [{ title: '核对资料', acceptance: '给出可检查的依据。' }] });
    const stepId = planned.steps[0].id;
    expect(planned.steps[0].acceptanceItems).toBeUndefined();
    const stepSummary = { handoffId: root.id, stepId, title: '核对资料' };
    const activeSteps = () => service.listActiveWorkflowSteps(store.listHandoffs());
    const stage = (status, attempt) => [{
      ...stepSummary, status, attempt,
      recordedAt: store.db.prepare('SELECT updated_at FROM workbench_goal_workflows WHERE handoff_id=?').get(root.id).updated_at,
    }];
    expect(activeSteps()).toEqual(stage('planned', null));
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Remote = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Remote({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, { goalWorkflow: service });
    const overview = () => owner.invokeProductAction({ method: 'getWorkspaceOverview', args: [] }).then(({ value }) => value);
    const detail = () => owner.invokeProductAction({ method: 'getWorkspaceDetail', args: [null] }).then(({ value }) => value);
    expect(owner.getWorkspaceData({ bridge: true }).activeWorkflowSteps).toBeUndefined();

    const dispatched = service.update({ handoffId: root.id, action: 'dispatch', stepId });
    const childStage = (status, attempt = 1) => stage('dispatched', attempt).map(step => ({
      ...step, executionProgress: { assigneeId: root.agentId, status },
    }));
    expect(activeSteps()).toEqual(childStage('pending'));
    const firstChildId = dispatched.steps[0].childHandoffId;
    expect(service.get(firstChildId, { persistedRootOnly: true })).toBeNull();
    expect(service.get(root.id, { persistedRootOnly: true })).toEqual(dispatched);
    expect(store.getHandoff(firstChildId)).toMatchObject({ cardId: root.cardId, agentId: root.agentId });
    expect(service.get(firstChildId)).toMatchObject({ status: 'child', parentHandoffId: root.id,
      taskRelation: { role: 'executor', stepId, attempt: 1, stepTitle: '核对资料' } });
    expect((await overview()).workflowTaskRelations).toEqual([{
      handoffId: firstChildId, parentHandoffId: root.id, stepId, role: 'executor', attempt: 1,
    }]);
    expect(() => service.update({ handoffId: firstChildId, action: 'plan' })).toThrow('goal-workflow-child-cannot-be-root');
    expect(() => service.update({ handoffId: root.id, action: 'dispatch', stepId })).toThrow('goal-workflow-step-not-dispatchable');
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=?").run(firstChildId);
    expect(activeSteps()).toEqual(childStage('running'));
    const wrongExecutor = store.listHandoffs().map(task => task.id === firstChildId ? { ...task, agentId: 'other-agent' } : task);
    expect(service.listActiveWorkflowSteps(wrongExecutor)).toEqual(stage('dispatched', 1));
    expect(() => service.update({ handoffId: root.id, action: 'submit', stepId, summary: '人工结果' })).toThrow('goal-workflow-child-execution-active');
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='pending' WHERE id=?").run(firstChildId);
    expect(service.isCurrentDispatchedChild(firstChildId)).toBe(true);
    expect(service.update({ handoffId: root.id, action: 'submit', stepId, summary: '人工提交：资料已核对。' }).steps[0].result).toMatchObject({ source: 'owner', summary: '人工提交：资料已核对。' });
    expect(service.update({ handoffId: root.id, action: 'review', stepId, decision: 'rework', note: '补充一个来源。' }).steps[0]).toMatchObject({ status: 'rework', attempts: [{ attempt: 1, review: { decision: 'rework', note: '补充一个来源。' } }] });
    expect(activeSteps()).toEqual(stage('rework', 1));
    expect(service.isCurrentDispatchedChild(firstChildId)).toBe(false);

    const staleDispatch = { handoffId: root.id, action: 'dispatch', stepId, attempt: 0 };
    expect(() => service.update(staleDispatch)).toThrow('goal-workflow-dispatch-attempt-changed');
    expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count)).toBe(handoffCount + 1);
    const second = service.update({ ...staleDispatch, attempt: 1 });
    expect(second.steps[0]).toMatchObject({ attempt: 2, status: 'dispatched', attempts: [{ attempt: 1 }, { attempt: 2 }] });
    expect(second.steps[0].childHandoffId).not.toBe(firstChildId);
    expect(service.get(firstChildId).taskRelation).toMatchObject({ role: 'executor', stepId, attempt: 1 });
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
      .run(JSON.stringify({ version: 1, summary: '执行产生的结果', metrics: [] }), second.steps[0].childHandoffId);
    expect((await overview()).activeWorkflowSteps).toEqual(childStage('completed', 2));
    expect((await detail()).activeWorkflowSteps).toEqual(childStage('completed', 2));
    expect(service.listActiveWorkflowSteps(store.listHandoffs().filter(task => task.id !== second.steps[0].childHandoffId)))
      .toEqual(stage('dispatched', 2));
    expect(() => service.update({ handoffId: root.id, action: 'submit', stepId, summary: '人工覆盖结果' })).toThrow('goal-workflow-manual-override-forbidden');
    expect(service.update({ handoffId: root.id, action: 'submit', stepId }).steps[0].result).toMatchObject({ source: 'workbench_execution', summary: '执行产生的结果' });
    expect((await overview()).activeWorkflowSteps).toEqual(stage('submitted', 2));
    expect((await detail()).activeWorkflowSteps).toEqual(stage('submitted', 2));
    const updateExecution = store.db.prepare('UPDATE workbench_handoffs SET execution_status=? WHERE id=?');
    updateExecution.run('completed', root.id);
    expect(activeSteps()).toEqual(stage('submitted', 2));
    updateExecution.run('running', root.id);
    expect(activeSteps()).toEqual([]);
    updateExecution.run('pending', root.id);
    const { binding_json: savedBinding } = store.db.prepare('SELECT binding_json FROM workbench_goal_workflows WHERE handoff_id=?').get(root.id);
    const writeBinding = store.db.prepare('UPDATE workbench_goal_workflows SET binding_json=? WHERE handoff_id=?');
    writeBinding.run('{}', root.id);
    expect(activeSteps()).toEqual([]);
    writeBinding.run(savedBinding, root.id);
    expect(service.listPendingDeliveryAcceptances(store.listHandoffs())).toEqual([]);
    expect(service.listCompletedWorkflowHandoffIds(store.listHandoffs())).toEqual([]);
    expect(service.update({ handoffId: root.id, action: 'review', stepId, decision: 'accept', note: '符合验收条件。' }).status).toBe('complete');
    expect(service.listPendingDeliveryAcceptances(store.listHandoffs())).toEqual([expect.objectContaining({
      handoffId: root.id, stepId, stepTitle: '核对资料', attempt: 2,
    })]);
    const firstOverview = await overview();
    const scope = await detail();
    expect(scope.handoffs).toEqual([]);
    expect(scope.pendingDeliveryAcceptances).toEqual(firstOverview.pendingDeliveryAcceptances);
    expect(scope.completedWorkflowHandoffIds).toEqual([root.id]);
    expect(firstOverview.activeWorkflowSteps).toEqual([]);
    expect(firstOverview.completedWorkflowHandoffIds).toEqual([root.id]);
    expect(firstOverview.overviewHandoffs.find(({ id }) => id === root.id).execution).toMatchObject({ status: 'pending', sessionId: null });
    expect(firstOverview.pendingDeliveryAcceptances[0]).toMatchObject({ handoffId: root.id, stepId, attempt: 2 });
    writeBinding.run('{}', root.id);
    expect(service.listPendingDeliveryAcceptances(store.listHandoffs())).toEqual([]);
    expect((await overview()).pendingDeliveryAcceptances).toEqual([]);
    expect((await overview()).completedWorkflowHandoffIds).toEqual([]);
    writeBinding.run(savedBinding, root.id);
    expect(service.update({ handoffId: root.id, action: 'archive' })).toMatchObject({ status: 'archived', steps: [{ status: 'accepted', attempt: 2, attempts: [{ attempt: 1 }, { attempt: 2 }] }] });
    expect(service.listPendingDeliveryAcceptances(store.listHandoffs())).toEqual([]);
    expect((await overview()).completedWorkflowHandoffIds).toEqual([root.id]);
    updateExecution.run('running', root.id);
    expect((await overview()).completedWorkflowHandoffIds).toEqual([]);
    updateExecution.run('pending', root.id);
    expect(() => service.update({ handoffId: root.id, action: 'archive' })).toThrow('goal-workflow-not-archivable');

    service = null;
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(createGoalWorkflowService(reopened).get(root.id)).toMatchObject({ status: 'archived', steps: [{ childHandoffId: second.steps[0].childHandoffId, attempts: [{ attempt: 1 }, { attempt: 2 }] }] });
  });

  it('skips settled workflows while retaining sorted current attempts with missing or legacy empty receipts', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const service = createGoalWorkflowService(store);
    const write = store.db.prepare('INSERT INTO workbench_goal_workflows VALUES(?,?,?,?)');
    const result = { summary: '合成交付' };
    const resultDigest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    const review = { decision: 'accept', reviewedAt: '2026-11-21T00:00:00.000Z' };
    const receipt = { acceptedAt: review.reviewedAt, resultDigest };
    const attempt = { attempt: 2, result, review, resultDigest };
    const step = { id: 'step', title: '核对当前附件', status: 'accepted', attempt: 2, result, review,
      attempts: [{ ...attempt, attempt: 1, deliveryAcceptance: receipt }, attempt] };
    const withReceipt = (deliveryAcceptance) => ({ ...step,
      attempts: [step.attempts[0], { ...attempt, deliveryAcceptance }] });
    const seed = (minute, steps, { status = 'complete', staleBinding = false, corrupt = false } = {}) => {
      const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic delivery ' + minute, cardId: root.cardId, agentId: root.agentId });
      const binding = { handoffId: handoff.id, goal: handoff.goal, cardId: handoff.cardId, agentId: handoff.agentId, snapshot: handoff.snapshot };
      write.run(handoff.id, staleBinding ? '{}' : JSON.stringify(binding),
        corrupt ? '{invalid-json' : JSON.stringify({ handoffId: handoff.id, status, steps }),
        new Date(Date.UTC(2026, 10, 21, 0, minute)).toISOString());
      return handoff.id;
    };
    const current = seed(1, [null, 'legacy invalid step', step], { status: 'active' });
    const legacy = seed(2, [null, false, 0, ''].map((value, index) => ({ ...withReceipt(value), id: 'legacy-' + index })));
    const mixed = seed(3, [{ ...withReceipt(receipt), id: 'settled-sibling' }, step]);
    const settled = seed(4, [withReceipt(receipt)]);
    seed(5, [step], { status: 'archived' });
    seed(6, [step], { staleBinding: true });
    seed(7, [step], { corrupt: true });
    seed(8, [step].map(item => ({ ...item, status: 'submitted' })));

    const prepare = store.db.prepare.bind(store.db);
    const rowsRead = [];
    const databaseReads = vi.spyOn(store.db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!sql.startsWith('SELECT handoff_id,binding_json,workflow_json FROM workbench_goal_workflows')) return statement;
      return { *iterate() {
        for (const row of statement.iterate()) {
          rowsRead.push(row.handoff_id);
          yield row;
        }
      } };
    });
    const pending = service.listPendingDeliveryAcceptances(store.listHandoffs());
    databaseReads.mockRestore();
    expect(pending.map(({ handoffId, stepId, attempt }) => [handoffId, stepId, attempt])).toEqual([
      [mixed, 'step', 2],
      ...[0, 1, 2, 3].map((index) => [legacy, 'legacy-' + index, 2]),
      [current, 'step', 2],
    ]);
    expect(rowsRead).toHaveLength(4);
    expect(rowsRead).not.toContain(settled);
    expect(service.get(settled).steps[0].attempts.at(-1).deliveryAcceptance).toEqual(receipt);

    const archived = seed(9, [withReceipt(receipt)], { status: 'archived' });
    seed(10, [withReceipt(receipt)], { staleBinding: true });
    seed(11, [withReceipt({ ...receipt, resultDigest: 'f'.repeat(64) })]);
    seed(12, [withReceipt({ ...receipt, acceptedAt: 'unknown' })]);
    seed(13, [withReceipt(true)]);
    seed(14, [{ ...withReceipt(receipt), result: { summary: '另一个结果' } }]);
    expect(service.listCompletedDeliverySummaries(store.listHandoffs())).toEqual(expect.arrayContaining([
      { handoffId: mixed, acceptedSteps: 1, totalSteps: 2, attempt: null, acceptedAt: review.reviewedAt },
      { handoffId: settled, acceptedSteps: 1, totalSteps: 1, attempt: 2, acceptedAt: review.reviewedAt },
      { handoffId: archived, acceptedSteps: 1, totalSteps: 1, attempt: 2, acceptedAt: review.reviewedAt },
    ]));
    expect(service.listCompletedDeliverySummaries(store.listHandoffs())).toHaveLength(3);
  });


  it('enforces host-resolved Agent roles, current assignment, and execution result provenance', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    ensureDefaultOrganization(store);
    const roles = ensurePreviewCompanyRoles(store);
    const reviewerId = roles.taskWorkflow;
    let context = null;
    const service = createGoalWorkflowService(store, { resolveAgentContext: () => context });
    const stepInput = { title: '核对资料', acceptance: '结果可检查', executionKind: 'archive_read' };
    const baseContext = (overrides = {}) => ({ actorId: reviewerId, sessionId: 'session-review', taskId: root.id,
      role: 'task_workflow', handoffId: root.id, projectName: '目标项目', ...overrides });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'plan', steps: [stepInput] })).toThrow('goal-workflow-agent-context-invalid');
    context = baseContext({ sessionId: '' });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'plan', steps: [stepInput] })).toThrow('goal-workflow-agent-context-invalid');
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(reviewerId);
    context = baseContext();
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'plan', steps: [stepInput] })).toThrow('goal-workflow-agent-unavailable');
    store.db.prepare("UPDATE agents SET status='enabled' WHERE id=?").run(reviewerId);
    context = baseContext({ actorId: root.agentId });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'plan', steps: [stepInput] })).toThrow('goal-workflow-agent-context-invalid');
    context = baseContext({ projectName: '伪造项目' });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'plan', steps: [stepInput] })).toThrow('goal-workflow-agent-context-invalid');
    context = baseContext();
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'plan', actorId: reviewerId, steps: [stepInput] })).toThrow('invalid-goal-workflow-update');
    const planned = service.updateAsAgent({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: [stepInput] });
    const stepId = planned.steps[0].id;
    expect(planned.createdBy).toMatchObject({ actorId: reviewerId, source: 'agent' });
    expect(planned.steps[0].executionKind).toBe('archive_read');
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'dispatch', stepId, agentId: 'spoofed-agent' })).toThrow('goal-workflow-agent-context-invalid');
    context = baseContext({ actorId: root.agentId, role: 'coordinator', parentHandoffId: root.id });
    const dispatched = service.updateAsAgent({ handoffId: root.id, action: 'dispatch', stepId });
    const childId = dispatched.steps[0].childHandoffId;
    expect(service.getCurrentDispatchedAttempt(childId)).toMatchObject({ parentHandoffId: root.id, stepId, attempt: 1, agentId: root.agentId, executionKind: 'archive_read' });
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_session_id='executor-session' WHERE id=?")
      .run(JSON.stringify({ version: 1, summary: '子任务真实结果' }), childId);
    context = baseContext({ actorId: root.agentId, role: 'executor', handoffId: childId, taskId: childId, sessionId: 'wrong-session', parentHandoffId: root.id,
      childHandoffId: childId, stepId, attempt: 1 });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'submit', stepId }, childId)).toThrow('goal-workflow-agent-context-invalid');
    context = baseContext({ actorId: root.agentId, role: 'executor', handoffId: childId, taskId: childId, sessionId: 'executor-session', parentHandoffId: root.id,
      childHandoffId: childId, stepId, attempt: 1 });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'submit', stepId, summary: '伪造覆盖' })).toThrow('invalid-goal-workflow-update');
    const submitted = service.updateAsAgent({ handoffId: root.id, action: 'submit', stepId }, childId);
    expect(submitted.steps[0].result).toMatchObject({ source: 'workbench_execution', summary: '子任务真实结果' });
    context = baseContext({ actorId: root.agentId, role: 'coordinator', parentHandoffId: root.id });
    const assignedReview = service.updateAsAgent({ handoffId: root.id, action: 'assign-review', stepId, reviewerAgentId: reviewerId }).reviewHandoffId;
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id='review-session',execution_request_id='review-request' WHERE id=?").run(assignedReview);
    context = baseContext({ actorId: reviewerId, handoffId: assignedReview, role: 'reviewer', taskId: assignedReview,
      sessionId: 'review-session', requestId: 'review-request', parentHandoffId: root.id, stepId, attempt: 1, childHandoffId: childId });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'review', stepId, decision: 'accept', note: '自审' })).toThrow('goal-workflow-agent-context-invalid');
    context = baseContext({ actorId: reviewerId, handoffId: assignedReview, role: 'reviewer', taskId: assignedReview,
      sessionId: 'review-session', requestId: 'review-request', parentHandoffId: root.id, stepId, attempt: 99,
      childHandoffId: childId, resultDigest: submitted.steps[0].attempts[0].resultDigest });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'review', stepId, decision: 'accept', note: '尝试不匹配' }, assignedReview)).toThrow('goal-workflow-agent-context-invalid');
    context = baseContext({ actorId: reviewerId, handoffId: assignedReview, role: 'reviewer', taskId: assignedReview,
      sessionId: 'review-session', requestId: 'review-request', parentHandoffId: root.id, stepId, attempt: 1,
      childHandoffId: childId, resultDigest: submitted.steps[0].attempts[0].resultDigest });
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'review', stepId, decision: 'accept',
      note: '只读角色无法登记实际运行', attempt: 1, resultDigest: submitted.steps[0].attempts[0].resultDigest,
      checks: [{ itemId: submitted.steps[0].acceptanceItems[0].id, status: 'passed', evidence: '合成证据', method: 'run', fileVersion: 'a'.repeat(64) }] },
    assignedReview)).toThrow('invalid-goal-workflow-review-evidence-version');
    const accepted = service.updateAsAgent({ handoffId: root.id, action: 'review', stepId, decision: 'accept', note: '验收通过', attempt: 1,
      resultDigest: submitted.steps[0].attempts[0].resultDigest,
      checks: [{ itemId: submitted.steps[0].acceptanceItems[0].id, status: 'passed', evidence: '子任务结果包含可检查的依据。' }] }, assignedReview);
    expect(accepted.steps[0].attempts[0]).toMatchObject({ executionKind: 'archive_read', status: 'accepted', review: { reviewedBy: { actorId: reviewerId, source: 'agent' } } });
    expect(accepted.steps[0].review.checks).toEqual([{ itemId: submitted.steps[0].acceptanceItems[0].id, criterion: '结果可检查', status: 'passed', evidence: '子任务结果包含可检查的依据。' }]);
    expect(service.getCurrentDispatchedAttempt(childId)).toBeNull();
    store.db.prepare('UPDATE workbench_cards SET project_name=? WHERE id=?').run('卡片归属已变更', root.cardId);
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'review', stepId, decision: 'accept', note: '卡片漂移' }, assignedReview)).toThrow('goal-workflow-card-ownership-changed');
  });

  it('binds each acceptance record to the current attempt and result while keeping pending and failed checks reviewable', async () => {
    const { store } = openStore();
    const root = await createRootHandoff(store);
    const service = createGoalWorkflowService(store);
    const planned = service.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: [
      { title: '实现并核对', acceptance: '功能按约定完成\n结果有可检查证据' },
    ] });
    const step = planned.steps[0];
    expect(step.acceptance).toBe('功能按约定完成\n结果有可检查证据');
    expect(step.acceptanceItems.map((item) => item.criterion)).toEqual(['功能按约定完成', '结果有可检查证据']);
    const dispatched = service.update({ handoffId: root.id, action: 'dispatch', stepId: step.id }).steps[0];
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='pending' WHERE id=?").run(dispatched.childHandoffId);
    let submitted = service.update({ handoffId: root.id, action: 'submit', stepId: step.id, summary: '第一轮交付结果' }).steps[0];
    const firstDigest = submitted.attempts[0].resultDigest;
    const checks = (statuses) => submitted.acceptanceItems.map((item, index) => ({ itemId: item.id, status: statuses[index], evidence: `第1轮证据${index + 1}` }));
    expect(() => service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'accept', note: '过期 payload' })).toThrow('goal-workflow-review-result-binding-required');
    expect(() => service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'accept', note: '错轮次', attempt: 0, resultDigest: firstDigest, checks: checks(['passed', 'passed']) })).toThrow('goal-workflow-review-result-binding-required');
    expect(() => service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'accept', note: '未逐项通过', attempt: 1, resultDigest: firstDigest, checks: checks(['passed', 'pending_verification']) })).toThrow('goal-workflow-review-checks-incomplete');

    let reviewed = service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'pending_verification', note: '第二项待核验，第一项需返工', attempt: 1,
      resultDigest: firstDigest, checks: checks(['rework', 'pending_verification']) }).steps[0];
    expect(reviewed).toMatchObject({ status: 'submitted', review: { decision: 'pending_verification', attempt: 1, resultDigest: firstDigest } });
    expect(() => service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'rework', note: '核验中不能开始返工', attempt: 1,
      resultDigest: firstDigest, checks: checks(['rework', 'pending_verification']) })).toThrow('goal-workflow-review-rework-checks-required');
    reviewed = service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'check_failed', note: '第二项检查未通过', attempt: 1,
      resultDigest: firstDigest, checks: checks(['passed', 'check_failed']) }).steps[0];
    expect(reviewed).toMatchObject({ status: 'submitted', review: { decision: 'check_failed', checks: [{ status: 'passed' }, { status: 'check_failed' }] } });
    expect(() => service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'rework', note: '检查失败需单独处理', attempt: 1,
      resultDigest: firstDigest, checks: checks(['rework', 'check_failed']) })).toThrow('goal-workflow-review-rework-checks-required');
    const returned = service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'rework', note: '按失败项返工', attempt: 1,
      resultDigest: firstDigest, checks: checks(['passed', 'rework']) }).steps[0];
    expect(returned).toMatchObject({ status: 'rework', attempts: [{ status: 'rework', review: { decision: 'rework', checks: [{ status: 'passed' }, { status: 'rework' }] } }] });

    const second = service.update({ handoffId: root.id, action: 'dispatch', stepId: step.id }).steps[0];
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='pending' WHERE id=?").run(second.childHandoffId);
    submitted = service.update({ handoffId: root.id, action: 'submit', stepId: step.id, summary: '第二轮交付结果' }).steps[0];
    const secondDigest = submitted.attempts[1].resultDigest;
    expect(secondDigest).not.toBe(firstDigest);
    const finalChecks = submitted.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: `第2轮证据：${item.criterion}` }));
    finalChecks[0].method = 'static';
    finalChecks[1].method = 'run';
    const fileVersion = 'a'.repeat(64);
    expect(() => service.update({ handoffId: root.id, action: 'review', stepId: step.id, decision: 'accept', note: '用旧轮次审批新结果', attempt: 1, resultDigest: firstDigest, checks: finalChecks })).toThrow('goal-workflow-review-result-binding-required');
    const review = { handoffId: root.id, action: 'review', stepId: step.id, decision: 'accept', note: '第二轮逐项通过', attempt: 2, resultDigest: secondDigest, checks: finalChecks };
    expect(() => service.update(review)).toThrow('invalid-goal-workflow-review-evidence-version');
    finalChecks[1].fileVersion = fileVersion;
    expect(() => service.update(review)).toThrow('invalid-goal-workflow-run-evidence');
    finalChecks[1].runEvidence = { status: 'passed', environment: '合成离线验证', reference: 'logs/check.txt',
      reproduction: { target: 'offline', sourceCommit: fileVersion, runner: 'Vitest 3', configuration: 'vitest.config.mjs，项目根目录',
        command: 'npm --prefix plugins/dsh-workbench test -- goal-workflow', selectedScope: 'goal-workflow.test.mjs\nworkflow-file-delivery.test.mjs',
        discoveredScope: 'goal-workflow.test.mjs' } };
    expect(() => service.update(review)).toThrow('invalid-goal-workflow-run-reproduction');
    finalChecks[1].runEvidence.reproduction.sourceCommit = 'b'.repeat(40);
    expect(() => service.update(review)).toThrow('goal-workflow-run-scope-unverified');
    const pending = service.update({ ...review, decision: 'pending_verification',
      checks: [finalChecks[0], { ...finalChecks[1], status: 'pending_verification' }] });
    expect(compareWorkflowRunScopes(pending.steps[0].review.checks[1].runEvidence.reproduction))
      .toEqual({ missing: ['workflow-file-delivery.test.mjs'], extra: [] });
    finalChecks[1].runEvidence.reproduction.discoveredScope = 'workflow-file-delivery.test.mjs\ngoal-workflow.test.mjs';
    const accepted = service.update(review);
    expect(accepted.status).toBe('complete');
    expect(accepted.steps[0].attempts.map((attempt) => attempt.review.decision)).toEqual(['rework', 'accept']);
    expect(accepted.steps[0].review.checks.every((item) => item.status === 'passed' && item.evidence)).toBe(true);
    expect(service.get(root.id).steps[0].review).toMatchObject({ resultDigest: secondDigest,
      checks: [{ method: 'static' }, { method: 'run', fileVersion }] });
    const ownerReview = service.get(root.id).steps[0].review;
    expect(ownerReview.checks[1].runEvidence).toEqual(finalChecks[1].runEvidence);
    expect(compareWorkflowRunScopes(ownerReview.checks[1].runEvidence.reproduction))
      .toEqual({ missing: [], extra: [] });
    expect(workflowReviewForAgent(ownerReview).checks[1].runEvidence).toEqual({
      status: 'passed', environment: '合成离线验证', reference: 'logs/check.txt',
    });
    expect(accepted.steps[0].attempts[0].review.checks[0]).not.toHaveProperty('method');
  });

  it('does not let an Agent dispatch an unowned card to another global assignee', async () => {
    const { store } = openStore();
    ensureDefaultOrganization(store);
    const roles = ensurePreviewCompanyRoles(store);
    const card = store.saveCard({ title: '未归属项目卡', projectName: null, responsibleAgentId: DEFAULT_CEO_AGENT_ID });
    const root = store.createHandoff({ requestId: randomUUID(), goal: '未归属项目工作', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
    const alternate = await store.createAgent({ name: '另一个全局 Agent', projectName: null });
    let context = null;
    const service = createGoalWorkflowService(store, { resolveAgentContext: () => context });
    context = { actorId: roles.taskWorkflow, sessionId: 'task-session', taskId: root.id, role: 'task_workflow', handoffId: root.id, projectName: null };
    const planned = service.updateAsAgent({ handoffId: root.id, action: 'plan', steps: [{ title: '整理', acceptance: '完成' }] });
    context = { actorId: DEFAULT_CEO_AGENT_ID, sessionId: 'ceo-session', taskId: root.id, role: 'ceo', handoffId: root.id, projectName: null, parentHandoffId: root.id };
    expect(() => service.updateAsAgent({ handoffId: root.id, action: 'dispatch', stepId: planned.steps[0].id, agentId: alternate.id }))
      .toThrow('goal-workflow-agent-context-invalid');
  });

  it('allows workflow writes only through the same-origin preview route and supports default planning', async () => {
    const { stateDir } = openStore();
    const api = await createPreviewApi({ WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir });
    try {
      const workspace = await api.call('getWorkspace', []);
      expect(workspace.agents.some((agent) => agent.id === PREVIEW_TASK_WORKFLOW_AGENT_ID)).toBe(true);
      const card = workspace.cards.find((item) => item.responsibleAgentId && workspace.agents.some((agent) => agent.id === item.responsibleAgentId));
      const agent = workspace.agents.find((item) => item.id === card.responsibleAgentId);
      const root = await api.call('createHandoff', [{ requestId: randomUUID(), goal: '开发一个目标项目管理软件', cardId: card.id, agentId: agent.id }]);
      expect(await api.call('getGoalWorkflow', [root.id])).toBeNull();
      const suggestion = await api.call('getGoalWorkflowSuggestion', [root.id]);
      expect(suggestion.kind).toBe('software');
      expect(suggestion.steps[0].title).toBe('确认实现范围与验收要求');
      await expect(api.call('updateGoalWorkflow', [{ handoffId: root.id, action: 'plan' }])).rejects.toThrow('same-origin-preview-required');
      const workflow = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: root.id, action: 'plan' }]);
      expect(workflow).toMatchObject({ handoffId: root.id, status: 'active', steps: [{ status: 'planned', attempt: 0 }, { status: 'planned', attempt: 0 }, { status: 'planned', attempt: 0 }] });
      expect(await api.call('getGoalWorkflowSuggestion', [root.id])).toEqual({ kind: null, steps: [], agentIds: [] });
    } finally {
      await api.close();
    }
  });

  it('offers both existing video templates and links only matching project roles', () => {
    const script = suggestGoalWorkflow({
      goal: '给新钓场写一期视频脚本和分镜', projectName: '新钓场',
      agents: [
        { id: 'writer', projectName: '新钓场', roleLabel: '编剧', status: 'enabled' },
        { id: 'other-writer', projectName: '其他项目', roleLabel: '编剧', status: 'enabled' },
      ],
    });
    expect(script.kind).toBe('video');
    expect(script.agentIds).toEqual(['writer']);
    expect(script.steps.map((step) => step.title)).toEqual(['确认脚本目标与输入', '编写脚本与逐镜分镜', '独立复核并交接']);
    const footage = suggestGoalWorkflow({ goal: '用已有的新钓场实拍素材剪成片', projectName: '新钓场' });
    expect(footage.kind).toBe('video');
    expect(footage.steps[0].title).toBe('盘点用户列出的素材');
  });
});
