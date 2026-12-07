import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { verifyFailedReviewRecoveryBinding } from '../src/host/failed-review-recovery.mjs';
import { createDshNativeSessionSettings } from '../src/host/dsh-session-settings.mjs';
import { createWorkflowFileDeliveryInspector } from '../src/host/workflow-file-delivery.mjs';
import { HandoffScheduler } from '../src/host/scheduler.mjs';

const directories = [], stores = [], schedulers = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const scheduler of schedulers.splice(0)) { scheduler.close(); await scheduler.idle(); }
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
const route = { provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } };

async function fixture({ splitGrants = false, textOnly = false, remainingStep = false, fileTerminalGrants = false, unrecordedReview = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-review-recovery-'));
  directories.push(directory);
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'result.mjs'), 'export const answer = 42;');
  let store = new WorkbenchStore(path.join(directory, 'state'));
  stores.push(store);
  store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id, rel_path))');
  let card = store.saveCard({ title: '合成恢复卡', projectName: '恢复隔离项目' });
  const worker = await store.createAgent({ name: '合成执行者', projectName: '恢复隔离项目' });
  const reviewer = await store.createAgent({ name: '合成独立审核者', projectName: '恢复隔离项目' });
  card = store.saveCard({ ...card, responsibleAgentId: worker.id });
  const root = store.createHandoff({ requestId: randomUUID(), goal: '合成文件交付', cardId: card.id, agentId: worker.id });
  const makeWorkflow = () => createGoalWorkflowService(store, { inspectFileDelivery: ({ requiredFiles }) => ({ status: 'present',
    files: requiredFiles.map((file) => ({ path: file, status: 'present', size: fs.statSync(path.join(workspace, file)).size })) }),
    resolveAgentContext: ({ handoff, parentHandoff, step }) => ({
    actorId: handoff.agentId, sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
    taskId: handoff.id, handoffId: handoff.id, role: 'reviewer', projectName: '恢复隔离项目',
    parentHandoffId: parentHandoff.id, stepId: step.id, attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest,
  }) });
  let workflow = makeWorkflow();
  const planned = workflow.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: [
    textOnly ? { title: '提交合成文字', acceptance: '正文清晰' } : { title: '提交合成文件', acceptance: '文件可读', requiredFiles: ['result.mjs'] },
    ...(remainingStep ? [{ title: '接手已审正文', acceptance: '说明后续步骤' }] : []),
  ] });
  const stepId = planned.steps[0].id;
  const deps = {
    isOwnerAction: () => true, workspaceMatches: () => true, resolveRoute: vi.fn(async () => route),
    issueNativeAuthorization: vi.fn(async ({ handoff, grant, participant, goalWorkflowStage }) => {
      const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: participant.provider,
        model: participant.model, allowDshFileTools: !textOnly, goalWorkflowStage });
      return store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
        provider: participant.provider, model: participant.model, modelSelection: preview.modelSelection,
        expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: !textOnly }),
        expiresAt: grant.expiresAt, maxModelRequests: grant.maxModelRequests,
        allowArchiveExcerpts: false, allowDshFileTools: !textOnly,
        snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest, goalWorkflowStage });
    }),
    startHandoff: vi.fn(async (id) => {
      const task = store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
        .run(`synthetic-session-${id}`, splitGrants ? randomUUID() : task.request_id, id);
      store.db.prepare('UPDATE workbench_handoffs SET execution_prompt_intent_at=?, execution_prompt_intent_authorization_id=?, execution_prompt_intent_session_id=execution_session_id, execution_prompt_intent_request_id=execution_request_id WHERE id=?').run(new Date().toISOString(), store.getNativeTextAuthorization(id).authorizationId, id);
    }),
  };
  const continuation = createGoalWorkflowContinuation({ store, workflow, ...deps });
  const selection = { workspaceId: 'synthetic-workspace', workspacePath: workspace, workspaceCanonicalPath: fs.realpathSync.native(workspace),
    permissionPreset: 'workspace-write', presetSpec: { sandbox: 'workspace-write', approval: 'ask' } };
  const assigned = { assigneeAgentIds: Object.fromEntries(planned.steps.map(step => [step.id, worker.id])),
    reviewerAgentIds: Object.fromEntries(planned.steps.map(step => [step.id, reviewer.id])),
    ...(textOnly ? {} : { fileTools: selection }) };
  const originalPreview = await continuation.preview(root.id, assigned);
  await continuation.issue({ handoffId: root.id, ...assigned, expectedPreviewDigest: originalPreview.previewDigest,
    expiresAt: Date.now() + 3_600_000, maxModelRequests: splitGrants ? 5 : 16, maxDispatches: splitGrants ? 1 : 2 });
  const childId = workflow.get(root.id).steps[0].childHandoffId;
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`)
    .run(JSON.stringify({ summary: textOnly ? '合成文字已提交' : '合成文件已提交', metrics: [] }), childId);
  const executorGrantId = continuation.get(root.id).grantId;
  if (textOnly) store.db.prepare("UPDATE workbench_goal_workflow_continuations SET policy_json=json_set(policy_json,'$.finalTextReview',json('true')) WHERE grant_id=?")
    .run(executorGrantId);
  if (splitGrants) {
    store.db.prepare('UPDATE workbench_goal_workflow_continuations SET model_requests=5 WHERE grant_id=?').run(executorGrantId);
    await continuation.pause(root.id);
  }
  await continuation.onTerminal(childId, { reliableTerminal: true });
  if (textOnly || fileTerminalGrants) store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'done',?)")
    .run(childId, new Date().toISOString());
  if (splitGrants) {
    const renewal = await continuation.preview(root.id, assigned);
    await continuation.issue({ handoffId: root.id, ...assigned, expectedPreviewDigest: renewal.previewDigest,
      expiresAt: Date.now() + 3_600_000, maxModelRequests: 9, maxDispatches: 2 });
  }
  const oldReviewId = workflow.get(root.id).steps[0].reviewAssignment.handoffId;
  if (unrecordedReview) {
    const review = store.getHandoff(oldReviewId);
    store.db.prepare(`INSERT INTO workbench_execution_queue (handoff_id,state,requested_at,scope_binding_sha256) VALUES (?,'claimed',?,?)`)
      .run(oldReviewId, new Date().toISOString(), 'a'.repeat(64));
    store.completeHandoffExecution(oldReviewId, review.execution.sessionId, { summary: JSON.stringify({ decision: 'accept',
      note: '回复包含清单外条目', checks: [{ itemId: 'original_task', status: 'passed', evidence: '合成证据' }] }), metrics: [] }, review.execution.requestId);
  } else {
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='failed' WHERE id=?`).run(oldReviewId);
    store.db.prepare(`INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'done',?)`).run(oldReviewId, new Date().toISOString());
  }
  await continuation.onTerminal(oldReviewId, { reliableTerminal: true });
  const oldGrantId = continuation.get(root.id).grantId;
  store.db.prepare('UPDATE workbench_goal_workflow_continuations SET model_requests=9,max_dispatches=4 WHERE grant_id=?').run(oldGrantId);
  for (const [id, usage] of [[childId, 5], [oldReviewId, 4]]) {
    store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=? WHERE handoff_id=?').run(usage, id);
    if (!textOnly && !fileTerminalGrants) store.revokeNativeTextAuthorization(id, store.getNativeTextAuthorization(id).authorizationId);
  }
  deps.startHandoff.mockClear(); deps.issueNativeAuthorization.mockClear();
  const recovery = continuation.failedReviewRecovery;
  const input = { handoffId: root.id, stepId };
  const f = { store, workflow, continuation, recovery, deps, input, root, stepId, childId, oldReviewId, oldGrantId, executorGrantId, reviewer, workspace, assigned };
  f.reopen = async () => {
    for (const scheduler of schedulers.splice(0)) { scheduler.close(); await scheduler.idle(); }
    store.close(); stores.splice(stores.indexOf(store), 1);
    store = new WorkbenchStore(path.join(directory, 'state')); stores.push(store);
    workflow = makeWorkflow();
    const next = createGoalWorkflowContinuation({ store, workflow, ...deps });
    Object.assign(f, { store, workflow, continuation: next, recovery: next.failedReviewRecovery });
    deps.startHandoff.mockClear(); deps.issueNativeAuthorization.mockClear();
  };
  return f;
}
const approval = async (f) => {
  const preview = await f.recovery.preview(f.input);
  const input = { ...f.input, expectedPreviewDigest: preview.previewDigest, maxModelRequests: 4, expiresAt: Date.now() + 60_000 };
  return { preview, input, approved: await f.recovery.approve(input) };
};

async function fillSchedulerSlot(f) {
  const blocker = f.store.createHandoff({ requestId: randomUUID(), goal: '占用隔离测试槽位', cardId: f.root.cardId,
    agentId: f.store.getHandoff(f.childId).agentId });
  const native = f.store.previewNativeTextAuthorization({ handoffId: blocker.id, provider: route.provider, model: route.model });
  f.store.issueNativeTextAuthorization({ handoffId: blocker.id, authorizationId: randomUUID(),
    expectedPreviewDigest: native.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: native.snapshotDigest,
    instructionsDigest: native.instructionsDigest, modelSelection: native.modelSelection,
    provider: route.provider, model: route.model, maxModelRequests: 1, expiresAt: Date.now() + 60_000, allowArchiveExcerpts: false });
  const runClaimed = vi.fn(async (handoff) => {
    const { requestId, sessionId } = handoff.execution;
    f.store.setHandoffExecutionModelSelection(handoff.id, requestId, sessionId, route.modelSelection);
    f.store.recordAgentSession({ employeeId: handoff.agentId, taskId: handoff.id, handoffId: handoff.id, sessionId,
      stage: 'active', scopeDigest: createHash('sha256').update(`${handoff.id}:${requestId}`).digest('hex'), modelSelection: route.modelSelection });
    f.store.markHandoffPromptIntent(handoff.id, requestId, sessionId, f.store.getNativeTextAuthorization(handoff.id).authorizationId);
    f.store.markHandoffRunning(handoff.id);
  });
  const scheduler = new HandoffScheduler({ store: f.store, runClaimed });
  schedulers.push(scheduler);
  expect((await scheduler.start(blocker.id)).execution.status).toBe('running');
  expect(f.store.getExecutionSettings()).toMatchObject({ maxConcurrent: 1, activeCount: 1 });
  f.deps.startHandoff.mockImplementation((id) => scheduler.start(id));
  const release = async () => {
    f.store.failHandoffExecution(blocker.id, '合成占槽任务结束', 'failed');
    await scheduler.terminal(blocker.id);
    await scheduler.idle();
  };
  return { scheduler, blocker, runClaimed, release };
}

describe('failed independent review recovery integration (synthetic only)', () => {
  const alternateRoute = { ...route, provider: 'synthetic-account', model: 'synthetic-flash' };

  it('pins a new route to one explicitly approved text review without rewriting its original grant', async () => {
    const f = await fixture({ textOnly: true });
    const prior = f.continuation.get(f.root.id).policy;
    const review = f.store.getHandoff(f.oldReviewId);
    const result = f.workflow.get(f.root.id).steps[0].result;
    const originalPreview = await f.recovery.preview(f.input);
    f.deps.resolveRoute.mockResolvedValue(alternateRoute);
    const expiresAt = Date.now() + 60_000;
    await expect(f.recovery.approve({ ...f.input, expectedPreviewDigest: originalPreview.previewDigest,
      maxModelRequests: 1, expiresAt })).rejects.toThrow('failed-review-recovery-binding-stale');
    const preview = await f.recovery.preview(f.input);
    expect(preview.routeChange).toEqual({ previous: route, next: alternateRoute });
    const approved = await f.recovery.approve({ ...f.input, expectedPreviewDigest: preview.previewDigest, maxModelRequests: 1, expiresAt });
    const policy = f.continuation.get(f.root.id).policy;
    expect(policy.participants[f.reviewer.id]).toMatchObject(alternateRoute);
    expect(policy.failedReviewRecovery.routeChange).toEqual(preview.routeChange);
    expect(() => verifyFailedReviewRecoveryBinding(f.store, { ...policy,
      failedReviewRecovery: { ...policy.failedReviewRecovery, routeChange: undefined } }, approved.handoffId))
      .toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    f.deps.resolveRoute.mockResolvedValue(route);
    await expect(f.recovery.start({ recoveryId: approved.recoveryId })).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    f.deps.resolveRoute.mockResolvedValue(alternateRoute);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started', additionalModelRequests: 1 });
    expect(f.store.getNativeTextAuthorization(approved.handoffId)).toMatchObject({ ...alternateRoute,
      maxModelRequests: 1, allowDshFileTools: false, allowArchiveExcerpts: false });
    const task = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(approved.handoffId);
    expect(f.store.isGoalWorkflowContinuationTaskValid(task, f.store.getHandoff(approved.handoffId))).toBe(true);
    expect(f.deps.startHandoff.mock.calls).toEqual([[approved.handoffId]]);
    expect(f.store.getHandoff(f.oldReviewId)).toEqual(review);
    expect(f.workflow.get(f.root.id).steps[0].result).toEqual(result);
    expect(JSON.parse(f.store.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?')
      .get(f.oldGrantId).policy_json)).toEqual(prior);
  });

  it('reopens only a terminal text review whose reply was not recorded as a decision', async () => {
    const f = await fixture({ textOnly: true, unrecordedReview: true });
    await f.reopen();
    const original = f.store.getHandoff(f.oldReviewId).execution;
    const result = f.workflow.get(f.root.id).steps[0].result;
    expect(original.status).toBe('completed');
    expect(f.continuation.get(f.root.id)).toMatchObject({ status: 'paused', reason: 'independent-review-did-not-accept' });
    const preview = await f.recovery.preview(f.input);
    expect(preview).toMatchObject({ textOnly: true, sourceReviewHandoffId: f.oldReviewId, reviewRound: 2, maxAdditionalModelRequests: 1 });
    const approval = { ...f.input, maxModelRequests: 1, expiresAt: Date.now() + 60_000, expectedPreviewDigest: preview.previewDigest };
    const approved = await f.recovery.approve(approval);
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    await f.reopen();
    const savedReview = f.store.db.prepare('SELECT execution_result_json AS value FROM workbench_handoffs WHERE id=?').get(f.oldReviewId).value;
    const changeReview = f.store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?');
    changeReview.run(JSON.stringify({ ...original.result, summary: '更改原回执' }), f.oldReviewId);
    await expect(f.recovery.start({ recoveryId: approved.recoveryId })).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    changeReview.run(savedReview, f.oldReviewId);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    expect(f.deps.startHandoff.mock.calls).toEqual([[approved.handoffId]]);
    expect(f.store.getHandoff(f.oldReviewId).execution).toEqual(original);
    expect(f.workflow.get(f.root.id).steps[0]).toMatchObject({ attempt: 1, status: 'submitted', result });
    expect(f.store.getNativeTextAuthorization(approved.handoffId)).toMatchObject({ maxModelRequests: 1,
      allowDshFileTools: false, allowArchiveExcerpts: false, goalWorkflowStage: { role: 'reviewer', finalTextReview: true } });
  });

  it('keeps terminal reviews with unrecorded file replies out of the text recovery path', async () => {
    const f = await fixture({ unrecordedReview: true });
    await expect(f.recovery.preview(f.input)).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });

  it.each([false, true])('renews only a terminal pure-text return on the original step, including legacy unrevoked receipt=%s', async (legacy) => {
    const f = await fixture({ textOnly: true });
    const expiresAt = Date.now() + 60_000;
    f.deps.resolveRoute.mockResolvedValue(alternateRoute);
    const recoveryPreview = await f.recovery.preview(f.input);
    const { handoffId, recoveryId } = await f.recovery.approve({ ...f.input, expectedPreviewDigest: recoveryPreview.previewDigest,
      maxModelRequests: 1, expiresAt });
    await f.recovery.start({ recoveryId });
    const step = f.workflow.get(f.root.id).steps[0];
    const returned = { decision: 'rework', note: '补上恢复分支',
      checks: step.acceptanceItems.map(item => ({ itemId: item.id, status: 'rework', evidence: '缺少恢复操作' })) };
    const { sessionId, requestId } = f.store.getHandoff(handoffId).execution;
    f.store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'claimed',?)")
      .run(handoffId, new Date().toISOString());
    f.store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=1 WHERE handoff_id=?').run(handoffId);
    f.continuation.completeNativeExecutionResult(handoffId, sessionId, { summary: JSON.stringify(returned), metrics: [] }, requestId);
    await f.continuation.onTerminal(handoffId, { reliableTerminal: true });
    expect(f.store.getNativeTextAuthorization(handoffId).revokedAt).toBeTruthy();
    const prior = f.continuation.get(f.root.id);
    expect(prior).toMatchObject({ status: 'paused', reason: 'independent-review-did-not-accept' });
    if (legacy) {
      f.store.db.prepare('UPDATE workbench_native_text_authorizations SET revoked_at=NULL WHERE handoff_id=?').run(handoffId);
      await f.reopen();
    }
    await expect(f.continuation.preview(f.root.id, { ...f.assigned, reviewerAgentIds: { [step.id]: 'other-reviewer' } }))
      .rejects.toThrow('failed-review-recovery-explicit-scope-required');
    await expect(f.continuation.preview(f.root.id, { ...f.assigned, fileTools: {} }))
      .rejects.toThrow('failed-review-recovery-explicit-scope-required');
    const oldExecution = f.store.getHandoff(handoffId).execution;
    const renewal = await f.continuation.preview(f.root.id, f.assigned);
    expect(renewal).toMatchObject({ finalTextReview: true, archiveExcerpts: false, terminal: false, network: false,
      maxDispatches: prior.dispatches + 2,
      participants: { [step.assigneeId]: alternateRoute, [f.reviewer.id]: alternateRoute },
      recoveredTextRework: { stepId: step.id, handoffId }, reworkBindings: [{ stepId: step.id, sourceAttempt: step.attempt }] });
    expect(renewal.fileTools).toBeUndefined();
    const input = { handoffId: f.root.id, ...f.assigned, expectedPreviewDigest: renewal.previewDigest, expiresAt,
      maxModelRequests: renewal.usedModelRequests + 2, maxDispatches: renewal.maxDispatches };
    f.store.db.prepare("UPDATE workbench_goal_workflow_continuation_tasks SET session_id='stale' WHERE handoff_id=?").run(handoffId);
    await expect(f.continuation.issue(input)).rejects.toThrow('failed-review-recovery-explicit-scope-required');
    f.store.db.prepare('UPDATE workbench_goal_workflow_continuation_tasks SET session_id=? WHERE handoff_id=?').run(sessionId, handoffId);
    await f.continuation.issue(input);
    const revised = f.workflow.get(f.root.id).steps[0];
    expect(revised).toMatchObject({ status: 'dispatched', attempt: step.attempt + 1 });
    expect(revised.childHandoffId).not.toBe(step.childHandoffId);
    expect(revised.attempts[0].review).toMatchObject({ decision: 'rework', note: returned.note });
    expect(f.store.getHandoff(handoffId).execution).toEqual(oldExecution);
    expect(f.store.getNativeTextAuthorization(handoffId).revokedAt).toBeTruthy();
    expect(f.store.getNativeTextAuthorization(revised.childHandoffId)).toMatchObject({ ...alternateRoute,
      allowDshFileTools: false, allowArchiveExcerpts: false, goalWorkflowStage: { recoveredTextRework: true } });
    expect(f.deps.startHandoff.mock.calls.at(-1)).toEqual([revised.childHandoffId]);
  });

  it('keeps a file review bound to the original route', async () => {
    const f = await fixture();
    f.deps.resolveRoute.mockResolvedValue(alternateRoute);
    await expect(f.recovery.preview(f.input)).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });

  it('keeps a text review with an Agent-specific model override on its original route', async () => {
    const f = await fixture({ textOnly: true });
    f.deps.resolveRoute.mockResolvedValue({ ...alternateRoute, modelSelection: { source: 'agent',
      selection: { provider: alternateRoute.provider, model: alternateRoute.model } } });
    await expect(f.recovery.preview(f.input)).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });

  it.each([false, true])('reopens exact pure text using one request with subsequent step=%s', async (remainingStep) => {
    const f = await fixture({ textOnly: true, remainingStep });
    const result = f.workflow.get(f.root.id).steps[0].result;
    const originalPolicy = f.continuation.get(f.root.id).policy;
    const preview = await f.recovery.preview(f.input);
    expect(preview).toMatchObject({ textOnly: true, maxAdditionalModelRequests: 1, usedModelRequests: 9,
      sourceHandoffId: f.childId, sourceReviewHandoffId: f.oldReviewId, reviewRound: 2 });
    expect(preview.files).toBeUndefined();
    const input = { ...f.input, expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000 };
    await expect(f.recovery.approve({ ...input, maxModelRequests: 2 })).rejects.toThrow('failed-review-recovery-bounds-invalid');
    expect(f.store.getNativeTextAuthorization(f.oldReviewId).revokedAt).toBeNull();
    const approved = await f.recovery.approve({ ...input, maxModelRequests: 1 });
    expect(f.store.getNativeTextAuthorization(f.oldReviewId).revokedAt).toBeTruthy();
    expect(f.store.getNativeTextAuthorization(f.childId).revokedAt).toBeTruthy();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.store.getNativeTextAuthorization(approved.handoffId)).toBeNull();
    await f.reopen();
    const start = () => f.recovery.start({ recoveryId: approved.recoveryId });
    expect(await start()).toMatchObject({ status: 'started', textOnly: true, additionalModelRequests: 1 });
    expect(await start()).toMatchObject({ status: 'started' });
    expect(f.deps.startHandoff.mock.calls).toEqual([[approved.handoffId]]);
    expect(f.store.getNativeTextAuthorization(approved.handoffId)).toMatchObject({ maxModelRequests: 1,
      allowDshFileTools: false, allowArchiveExcerpts: false, goalWorkflowStage: { finalTextReview: true } });
    const policy = f.continuation.get(f.root.id).policy;
    expect(verifyFailedReviewRecoveryBinding(f.store, policy, approved.handoffId)).toBe(true);
    expect(f.workflow.get(f.root.id).steps[0].result).toEqual(result);
    expect(f.store.getHandoff(f.oldReviewId).execution.status).toBe('failed');
    expect(JSON.parse(f.store.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?')
      .get(f.oldGrantId).policy_json)).toEqual(originalPolicy);
    const step = f.workflow.get(f.root.id).steps[0];
    const review = { decision: 'accept', note: '正文清晰',
      checks: step.acceptanceItems.map(item => ({ itemId: item.id, status: 'passed', evidence: '正文可读' })) };
    f.store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'claimed',?)")
      .run(approved.handoffId, new Date().toISOString());
    f.store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=1 WHERE handoff_id=?').run(approved.handoffId);
    const { sessionId, requestId } = f.store.getHandoff(approved.handoffId).execution;
    f.continuation.completeNativeExecutionResult(approved.handoffId, sessionId, { summary: JSON.stringify(review), metrics: [] }, requestId);
    await f.continuation.onTerminal(approved.handoffId, { reliableTerminal: true });
    expect(f.workflow.get(f.root.id).steps[0]).toMatchObject({ status: 'accepted', review: { decision: 'accept' } });
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
    if (!remainingStep) {
      expect(f.continuation.get(f.root.id)).toMatchObject({ status: 'complete', reason: null });
      const accepted = f.workflow.get(f.root.id).steps[0];
      const previousReview = f.store.getHandoff(approved.handoffId).execution;
      const feedback = '请区分插件版本和 DSH 兼容版本。';
      const action = { handoffId: f.root.id, action: 'return-delivery', stepId: f.stepId, attempt: accepted.attempt,
        resultDigest: accepted.attempts.at(-1).resultDigest, note: feedback };
      const returned = f.workflow.update(action);
      expect(f.workflow.update(action)).toEqual(returned);
      expect(returned.steps[0]).toMatchObject({ status: 'rework', review: { ownerDeliveryReturn: true, note: feedback } });
      expect(returned.steps[0].review.history.at(-1)).toMatchObject({ decision: 'accept', reviewTask: { handoffId: approved.handoffId } });
      expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
      const saved = f.store.db.prepare('SELECT workflow_json AS value FROM workbench_goal_workflows WHERE handoff_id=?').get(f.root.id).value;
      const write = f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?');
      const drifted = JSON.parse(saved);
      drifted.steps[0].review.history.at(-1).resultDigest = 'a'.repeat(64);
      write.run(JSON.stringify(drifted), f.root.id);
      await expect(f.continuation.preview(f.root.id, f.assigned)).rejects.toThrow('failed-review-recovery-explicit-scope-required');
      write.run(saved, f.root.id);
      const renewal = await f.continuation.preview(f.root.id, f.assigned);
      expect(renewal).toMatchObject({ ownerReturnedTextSteps: [f.stepId], recoveredTextRework: { handoffId: approved.handoffId } });
      await f.continuation.issue({ handoffId: f.root.id, ...f.assigned, expectedPreviewDigest: renewal.previewDigest,
        expiresAt: Date.now() + 60_000, maxModelRequests: 14, maxDispatches: renewal.maxDispatches });
      const activated = f.workflow.get(f.root.id).steps[0];
      expect(activated).toMatchObject({ status: 'dispatched', attempt: accepted.attempt + 1 });
      expect(f.deps.startHandoff.mock.calls).toEqual([[approved.handoffId], [activated.childHandoffId]]);
      expect(f.store.getHandoff(approved.handoffId).execution).toEqual(previousReview);
      expect(f.store.getNativeTextAuthorization(activated.childHandoffId)).toMatchObject({ allowDshFileTools: false,
        allowArchiveExcerpts: false, goalWorkflowStage: { recoveredTextRework: true } });
      return;
    }
    expect(f.continuation.get(f.root.id)).toMatchObject({ status: 'paused', reason: 'failed-review-recovery-finished' });
    expect(f.workflow.get(f.root.id).steps[1].status).toBe('planned');
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeTruthy();
    const extension = await f.continuation.preview(f.root.id, f.assigned);
    expect(extension).toMatchObject({ finalTextReview: true, usedDispatches: 3 });
    await f.continuation.issue({ handoffId: f.root.id, ...f.assigned, expectedPreviewDigest: extension.previewDigest,
      expiresAt: Date.now() + 60_000, maxModelRequests: 13, maxDispatches: extension.maxDispatches });
    const later = f.workflow.get(f.root.id).steps[1];
    expect(later.status).toBe('dispatched');
    expect(f.deps.startHandoff.mock.calls).toEqual([[approved.handoffId], [later.childHandoffId]]);
    const laterChild = f.store.getHandoff(later.childHandoffId);
    expect(laterChild.snapshot.workflowContext.precedingStep).toMatchObject({ status: 'accepted', summary: '合成文字已提交',
      resultDigest: step.attempts.at(-1).resultDigest });
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
      .run(JSON.stringify({ summary: '后续步骤已写', metrics: [] }), laterChild.id);
    await f.continuation.onTerminal(laterChild.id, { reliableTerminal: true });
    const laterReview = f.store.getHandoff(f.workflow.get(f.root.id).steps[1].reviewAssignment.handoffId);
    const getReviewPrompt = () => f.workflow.getTaskContextForPrompt({ handoff: laterReview,
      sessionId: laterReview.execution.sessionId, requestId: laterReview.execution.requestId });
    const packet = JSON.parse(getReviewPrompt().split('\n').find(line => line.startsWith('{')));
    expect(packet.precedingStep).toMatchObject({ summary: '合成文字已提交', separateExecutionSession: true });
    f.store.db.prepare("UPDATE workbench_goal_workflow_continuation_tasks SET session_id='changed-proof' WHERE handoff_id=?").run(approved.handoffId);
    expect(getReviewPrompt).toThrow('goal-workflow-predecessor-grant-changed');
    f.store.db.prepare('UPDATE workbench_goal_workflow_continuation_tasks SET session_id=? WHERE handoff_id=?').run(sessionId, approved.handoffId);
    const returned = { decision: 'rework', note: '后续正文需要修订',
      checks: later.acceptanceItems.map(item => ({ itemId: item.id, status: 'rework', evidence: '步骤不完整' })) };
    f.store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'claimed',?)")
      .run(laterReview.id, new Date().toISOString());
    f.store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=1 WHERE handoff_id=?').run(laterReview.id);
    f.continuation.completeNativeExecutionResult(laterReview.id, laterReview.execution.sessionId,
      { summary: JSON.stringify(returned), metrics: [] }, laterReview.execution.requestId);
    await f.continuation.onTerminal(laterReview.id, { reliableTerminal: true });
    expect(f.workflow.get(f.root.id).steps[1].status).toBe('rework');
    expect(f.continuation.get(f.root.id).reason).toBe('independent-review-did-not-accept');
    expect(await f.continuation.preview(f.root.id, f.assigned)).toMatchObject({ finalTextReview: true });
  });
  it('reopens only the failed review when its grant renews the completed executor grant', async () => {
    const f = await fixture({ splitGrants: true });
    expect(f.executorGrantId).not.toBe(f.oldGrantId);
    const historical = () => f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id IN (?,?) ORDER BY rowid')
      .all(f.executorGrantId, f.oldGrantId);
    const before = historical();
    const { preview, approved } = await approval(f);
    expect(preview).toMatchObject({ sourceExecutorGrantId: f.executorGrantId, sourceGrantId: f.oldGrantId,
      usedModelRequests: 9, usedDispatches: 2, sourceReviewHandoffId: f.oldReviewId });
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect((await f.recovery.start({ recoveryId: approved.recoveryId })).status).toBe('started');
    expect(f.deps.startHandoff.mock.calls).toEqual([[approved.handoffId]]);
    expect(verifyFailedReviewRecoveryBinding(f.store, f.continuation.get(f.root.id).policy, approved.handoffId)).toBe(true);
    expect(historical()).toEqual(before);
  });

  it('rejects split grants when the review grant does not pin the executor grant and its carried usage', async () => {
    const f = await fixture({ splitGrants: true });
    const parent = f.store.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.oldGrantId);
    const policy = JSON.parse(parent.policy_json);
    policy.previousGrant.modelRequests -= 1;
    f.store.db.prepare('UPDATE workbench_goal_workflow_continuations SET policy_json=? WHERE grant_id=?').run(JSON.stringify(policy), f.oldGrantId);
    await expect(f.recovery.preview(f.input)).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });

  it('rejects split grants when the failed reviewer prompt and terminal request do not match', async () => {
    const f = await fixture({ splitGrants: true });
    f.store.db.prepare('UPDATE workbench_handoffs SET execution_prompt_intent_request_id=? WHERE id=?').run(randomUUID(), f.oldReviewId);
    await expect(f.recovery.preview(f.input)).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });

  it.each(['executor terminal request', 'old review round'])('rejects split grants with changed %s evidence', async (evidence) => {
    const f = await fixture({ splitGrants: true });
    if (evidence === 'executor terminal request') {
      f.store.db.prepare("UPDATE workbench_goal_workflow_continuation_events SET event_json=json_set(event_json, '$.sourceExecutionRequestId', ?) WHERE task_handoff_id=? AND event_type='task-terminal-completed'")
        .run(randomUUID(), f.childId);
    } else {
      f.store.db.prepare('UPDATE workbench_goal_workflow_continuation_tasks SET review_round=3 WHERE handoff_id=?').run(f.oldReviewId);
    }
    await expect(f.recovery.preview(f.input)).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });

  it('reopens the actual Store with an unstarted approval and requires one explicit start', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    await f.reopen(); await f.continuation.advance(f.root.id);
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.store.getHandoff(approved.handoffId).execution.status).toBe('pending');
    const results = await Promise.all([f.recovery.start({ recoveryId: approved.recoveryId }), f.recovery.start({ recoveryId: approved.recoveryId })]);
    expect(results.some((result) => result.status === 'started')).toBe(true);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    expect(f.deps.issueNativeAuthorization).toHaveBeenCalledTimes(1);
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
  });
  it.each(['live', 'revoked', 'expired', 'cancelled'])('reopens queued recovery with %s grant without automatic or repeated dispatch', async (state) => {
    const f = await fixture(); const { approved } = await approval(f);
    await fillSchedulerSlot(f);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'queued' });
    const grant = f.store.getNativeTextAuthorization(approved.handoffId);
    if (state === 'revoked') f.store.revokeNativeTextAuthorization(approved.handoffId, grant.authorizationId);
    if (state === 'expired') f.store.db.prepare('UPDATE workbench_native_text_authorizations SET expires_at=? WHERE handoff_id=?').run(Date.now() - 1, approved.handoffId);
    if (state === 'cancelled') await f.continuation.cancel(f.root.id);
    await f.reopen();
    const runClaimed = vi.fn(); const scheduler = new HandoffScheduler({ store: f.store, runClaimed }); schedulers.push(scheduler);
    await scheduler.pump(); await scheduler.idle(); await f.continuation.advance(f.root.id);
    expect(runClaimed).not.toHaveBeenCalled();
    expect(f.store.getHandoff(approved.handoffId).execution.sessionId).toBeNull();
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: state === 'cancelled' ? 'cancelled' : 'blocked' });
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.store.getNativeTextAuthorization(approved.handoffId).authorizationId).toBe(grant.authorizationId);
    if (state === 'revoked' || state === 'cancelled') expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeTruthy();
    if (state === 'expired') expect(f.store.getNativeTextAuthorization(approved.handoffId).expiresAt).toBeLessThan(Date.now());
  });
  it('reopens an uncertain claimed activation without replaying issuance or dispatch', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    // Persist the transaction boundary immediately before external authorization issuance.
    f.store.db.prepare("UPDATE workbench_goal_workflow_continuation_tasks SET activation_state='claimed',activation_claim_id=? WHERE handoff_id=?").run(approved.recoveryId, approved.handoffId);
    f.store.db.prepare("UPDATE workbench_goal_workflow_continuations SET status='active',reason='failed-review-recovery-starting',dispatches=dispatches+1 WHERE grant_id=?").run(f.continuation.get(f.root.id).grantId);
    f.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_events
      (event_key,root_handoff_id,grant_id,task_handoff_id,task_request_id,event_type,event_json,created_at)
      VALUES (?,?,?,?,?,'failed-review-recovery-start-claimed',?,?)`).run(`${approved.recoveryId}:start-claimed`, f.root.id,
      f.continuation.get(f.root.id).grantId, approved.handoffId,
      f.store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(approved.handoffId).request_id,
      JSON.stringify({ recoveryId: approved.recoveryId, additionalModelRequests: 4, additionalDispatches: 1 }), new Date().toISOString());
    await f.reopen(); await f.continuation.advance(f.root.id);
    expect(f.store.db.prepare('SELECT activation_state,activation_claim_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(approved.handoffId))
      .toEqual({ activation_state: 'unknown', activation_claim_id: approved.recoveryId });
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'blocked' });
    const counters = f.continuation.get(f.root.id);
    await f.reopen(); await f.continuation.advance(f.root.id);
    expect(f.store.db.prepare('SELECT activation_state,activation_claim_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(approved.handoffId))
      .toEqual({ activation_state: 'unknown', activation_claim_id: approved.recoveryId });
    expect(f.continuation.get(f.root.id)).toMatchObject({ dispatches: counters.dispatches, modelRequests: counters.modelRequests });
    expect(f.store.db.prepare("SELECT count(*) AS n FROM workbench_goal_workflow_continuation_events WHERE task_handoff_id=? AND event_type='failed-review-recovery-restart-unknown'").get(approved.handoffId).n).toBe(1);
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.store.getHandoff(approved.handoffId).execution.sessionId).toBeNull();
  });
  it('revokes an already issued grant at an uncertain pre-dispatch restart boundary without replay', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    await fillSchedulerSlot(f);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'queued' });
    const grant = f.store.getNativeTextAuthorization(approved.handoffId);
    // Retain the real issued grant, but persist the earlier boundary before enqueue.
    f.store.db.prepare('DELETE FROM workbench_execution_queue WHERE handoff_id=?').run(approved.handoffId);
    f.store.db.prepare("UPDATE workbench_goal_workflow_continuation_tasks SET activation_state='claimed',pending_only=1,status='queued' WHERE handoff_id=?").run(approved.handoffId);
    const counters = f.continuation.get(f.root.id);
    await f.reopen();
    expect(f.store.getNativeTextAuthorization(approved.handoffId).authorizationId).toBe(grant.authorizationId);
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeTruthy();
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'blocked' });
    await f.reopen(); await f.continuation.advance(f.root.id);
    expect(f.store.db.prepare('SELECT activation_state,activation_claim_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(approved.handoffId))
      .toEqual({ activation_state: 'unknown', activation_claim_id: approved.recoveryId });
    expect(f.continuation.get(f.root.id)).toMatchObject({ dispatches: counters.dispatches, modelRequests: counters.modelRequests });
    expect(f.store.db.prepare("SELECT count(*) AS n FROM workbench_goal_workflow_continuation_events WHERE task_handoff_id=? AND event_type='failed-review-recovery-restart-unknown'").get(approved.handoffId).n).toBe(1);
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('reports an interrupted started recovery as blocked after actual Store reopen and preserves execution identity and counters', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    const execution = f.store.getHandoff(approved.handoffId).execution;
    const before = f.continuation.get(f.root.id);
    await f.reopen(); await f.continuation.advance(f.root.id);
    expect(f.store.getHandoff(approved.handoffId).execution).toMatchObject({ status: 'interrupted', sessionId: execution.sessionId, requestId: execution.requestId });
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'blocked' });
    expect(f.continuation.get(f.root.id)).toMatchObject({ dispatches: before.dispatches, modelRequests: before.modelRequests });
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('rejects an expired unstarted approval after actual Store reopen', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    f.store.db.prepare('UPDATE workbench_goal_workflow_continuations SET expires_at=? WHERE grant_id=?').run(Date.now() - 1, f.continuation.get(f.root.id).grantId);
    await f.reopen(); await f.continuation.advance(f.root.id);
    await expect(f.recovery.start({ recoveryId: approved.recoveryId })).rejects.toThrow();
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });

  it('previews and approves a separate pending round without spending or rewriting old evidence', async () => {
    const f = await fixture();
    const before = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.oldGrantId);
    const oldSource = f.store.getHandoff(f.childId), oldReview = f.store.getHandoff(f.oldReviewId);
    const { input, approved } = await approval(f);
    expect(approved.status).toBe('approved');
    expect(approved.handoffId).not.toBe(f.oldReviewId);
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.store.getHandoff(approved.handoffId).execution.status).toBe('pending');
    expect(f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.oldGrantId)).toEqual(before);
    expect(f.store.getHandoff(f.childId)).toEqual(oldSource);
    expect(f.store.getHandoff(f.oldReviewId)).toEqual(oldReview);
    const current = f.continuation.get(f.root.id);
    expect(current).toMatchObject({ modelRequests: 9, maxModelRequests: 13, dispatches: 2, maxDispatches: 3 });
    expect(await f.recovery.approve(input)).toEqual(approved);
    expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_goal_workflow_reviews').get().n).toBe(2);
    expect(f.workflow.getReviewAssignment(f.oldReviewId).current).toBe(false);
    await f.continuation.advance(f.root.id);
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('starts only the new reviewer once with a fresh four-request grant', async () => {
    const f = await fixture();
    const { approved } = await approval(f);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
    expect(f.deps.startHandoff).toHaveBeenCalledWith(approved.handoffId);
    expect(f.store.getNativeTextAuthorization(approved.handoffId)).toMatchObject({ maxModelRequests: 4, modelRequests: 0, allowArchiveExcerpts: false });
    expect(f.continuation.get(f.root.id)).toMatchObject({ dispatches: 3, modelRequests: 9 });
    expect(f.store.getNativeTextAuthorization(f.oldReviewId).revokedAt).toBeTruthy();
    expect(f.store.db.prepare("SELECT event_type FROM workbench_goal_workflow_continuation_events WHERE event_key LIKE ? ORDER BY rowid").all(`${approved.recoveryId}%`).map((row) => row.event_type))
      .toEqual(['failed-review-recovery-approved','failed-review-recovery-start-claimed','failed-review-recovery-started']);
  });
  it('concurrent starts cannot dispatch twice', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    await Promise.allSettled([f.recovery.start({ recoveryId: approved.recoveryId }), f.recovery.start({ recoveryId: approved.recoveryId })]);
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
    expect(f.deps.issueNativeAuthorization).toHaveBeenCalledTimes(1);
    expect(f.continuation.get(f.root.id).dispatches).toBe(3);
  });
  it('rejects changed bytes between preview and approval', async () => {
    const f = await fixture(); const preview = await f.recovery.preview(f.input);
    fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed');
    await expect(f.recovery.approve({ ...f.input, expectedPreviewDigest: preview.previewDigest, maxModelRequests: 4, expiresAt: Date.now() + 60_000 })).rejects.toThrow();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('rejects file changes after approval before any new grant is issued', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed');
    await expect(f.recovery.start({ recoveryId: approved.recoveryId })).rejects.toThrow();
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('rejects changed source workspace choice evidence after approval', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    const original = f.store.getManagedSessionExecutionChoice.bind(f.store);
    vi.spyOn(f.store, 'getManagedSessionExecutionChoice').mockImplementation((id) => {
      const choice = original(id);
      return id === f.childId ? { ...choice, chosenAt: 'changed-source-choice' } : choice;
    });
    await expect(f.recovery.start({ recoveryId: approved.recoveryId })).rejects.toThrow('binding-stale');
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('rejects reviewer profile changes after approval', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    await f.store.updateAgent({ id: f.reviewer.id, instructions: 'new instructions' });
    await expect(f.recovery.start({ recoveryId: approved.recoveryId })).rejects.toThrow();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it.each(['running', 'completed', 'interrupted'])('rejects a source reviewer which is %s instead of failed', async (status) => {
    const f = await fixture();
    f.store.db.prepare('UPDATE workbench_handoffs SET execution_status=? WHERE id=?').run(status, f.oldReviewId);
    await expect(f.recovery.preview(f.input)).rejects.toThrow();
  });
  it('does not replay an approved or already started recovery on service recreation', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    let restarted = createGoalWorkflowContinuation({ store: f.store, workflow: f.workflow, ...f.deps });
    await restarted.advance(f.root.id);
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    await restarted.failedReviewRecovery.start({ recoveryId: approved.recoveryId });
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
    restarted = createGoalWorkflowContinuation({ store: f.store, workflow: f.workflow, ...f.deps });
    await restarted.advance(f.root.id);
    await restarted.failedReviewRecovery.start({ recoveryId: approved.recoveryId });
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
  });
  it('keeps file validation in the trusted recovery binding after start', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    await f.recovery.start({ recoveryId: approved.recoveryId });
    const policy = f.continuation.get(f.root.id).policy;
    expect(verifyFailedReviewRecoveryBinding(f.store, policy, approved.handoffId)).toBe(true);
    fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed after start');
    expect(() => verifyFailedReviewRecoveryBinding(f.store, policy, approved.handoffId)).toThrow();
  });
  it.each(['pending_verification', 'check_failed', 'accept', 'rework'])('permits valid %s review finalization without launching more work', async (decision) => {
    const f = await fixture(); const { approved } = await approval(f);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    const step = f.workflow.get(f.root.id).steps[0];
    f.workflow.updateAsAgent({ handoffId: f.root.id, stepId: step.id, action: 'review', decision,
      note: '合成审核未通过', attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest,
      checks: step.acceptanceItems.map((item) => ({ itemId: item.id, status: decision === 'accept' ? 'passed' : decision, evidence: '合成证据' })),
    }, approved.handoffId);
    const policy = f.continuation.get(f.root.id).policy;
    expect(verifyFailedReviewRecoveryBinding(f.store, policy, approved.handoffId, { allowDecided: true })).toBe(true);
    const task = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(approved.handoffId);
    expect(f.store.isGoalWorkflowContinuationTaskValid(task, f.store.getHandoff(approved.handoffId), f.store.getNativeTextAuthorization(approved.handoffId))).toBe(true);
    f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`)
      .run(JSON.stringify({ summary: '合成审核已收口', metrics: [] }), approved.handoffId);
    await f.continuation.onTerminal(approved.handoffId, { reliableTerminal: true });
    expect(f.continuation.get(f.root.id).status).toBe('paused');
    expect(f.workflow.get(f.root.id).steps[0].review.decision).toBe(decision);
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('keeps recovered file rework blocked from ordinary renewal, including after reopen=%s', async (reopen) => {
    const f = await fixture(); const { approved } = await approval(f);
    await f.recovery.start({ recoveryId: approved.recoveryId });
    const step = f.workflow.get(f.root.id).steps[0];
    const reviewInput = { handoffId: f.root.id, stepId: step.id, action: 'review', decision: 'rework',
      note: 'Synthetic only: revise result.mjs before a new independent review',
      attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest,
      checks: step.acceptanceItems.map((item) => ({ itemId: item.id, status: 'rework', evidence: 'Synthetic revision requirement' })) };
    f.workflow.updateAsAgent(reviewInput, approved.handoffId);
    f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`)
      .run(JSON.stringify({ version: 1, summary: 'Synthetic rework decision', metrics: [] }), approved.handoffId);
    await f.continuation.onTerminal(approved.handoffId, { reliableTerminal: true });
    const grant = f.store.getNativeTextAuthorization(approved.handoffId);
    f.store.revokeNativeTextAuthorization(approved.handoffId, grant.authorizationId);
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeTruthy();
    const snapshot = () => ({
      parent: f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.continuation.get(f.root.id).grantId),
      tasks: f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks ORDER BY request_id').all(),
      grants: f.store.db.prepare('SELECT * FROM workbench_native_text_authorizations ORDER BY handoff_id').all(),
      plan: f.workflow.get(f.root.id), file: fs.readFileSync(path.join(f.workspace, 'result.mjs'), 'utf8'),
    });
    const before = snapshot();
    expect(before.parent).toMatchObject({ status: 'paused', reason: 'independent-review-did-not-accept', dispatches: 3 });
    expect(before.plan.steps[0]).toMatchObject({ status: 'rework', attempt: 1, review: { decision: 'rework' } });
    if (reopen) await f.reopen();
    f.deps.startHandoff.mockClear(); f.deps.issueNativeAuthorization.mockClear();
    await f.continuation.advance(f.root.id);
    await expect(f.continuation.resume(f.root.id)).rejects.toThrow('failed-review-recovery-explicit-start-required');
    expect(() => f.workflow.update({ handoffId: f.root.id, stepId: f.stepId, action: 'dispatch' }))
      .toThrow('goal-workflow-continuation-owns-dispatch');
    await expect(f.continuation.preview(f.root.id)).rejects.toThrow('failed-review-recovery-explicit-scope-required');
    await expect(f.continuation.issue({ handoffId: f.root.id, expectedPreviewDigest: '0'.repeat(64),
      maxModelRequests: 20, maxDispatches: 5, expiresAt: Date.now() + 60_000 }))
      .rejects.toThrow('failed-review-recovery-explicit-scope-required');
    // Neither replaying a terminal receipt nor retrying the old activation can authorize rework.
    await f.continuation.onTerminal(approved.handoffId, { reliableTerminal: true });
    await f.recovery.start({ recoveryId: approved.recoveryId });
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    expect(f.store.db.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    expect(f.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    // Public cancellation is the cleanup boundary; no real model, Host or formal database participates.
    await f.continuation.cancel(f.root.id);
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeTruthy();
  });
  it('rejects unapproved model budgets and expired approvals', async () => {
    const f = await fixture(); const preview = await f.recovery.preview(f.input);
    for (const maxModelRequests of [0, 5, -1, 1.5]) {
      await expect(f.recovery.approve({ ...f.input, expectedPreviewDigest: preview.previewDigest, maxModelRequests,
        expiresAt: Date.now() + 60_000 })).rejects.toThrow('bounds-invalid');
    }
    await expect(f.recovery.approve({ ...f.input, expectedPreviewDigest: preview.previewDigest, maxModelRequests: 4,
      expiresAt: Date.now() - 1 })).rejects.toThrow('bounds-invalid');
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_goal_workflow_reviews').get().n).toBe(1);
  });
  it('requires an Owner for preview, approval and start', async () => {
    const f = await fixture(); const { approved, input } = await approval(f);
    const unauthorized = createGoalWorkflowContinuation({ store: f.store, workflow: f.workflow, ...f.deps, isOwnerAction: () => false }).failedReviewRecovery;
    await expect(unauthorized.preview(f.input)).rejects.toThrow('owner-required');
    await expect(unauthorized.approve(input)).rejects.toThrow('owner-required');
    await expect(unauthorized.start({ recoveryId: approved.recoveryId })).rejects.toThrow('owner-required');
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('does not start a cancelled approval', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    await f.continuation.cancel(f.root.id);
    await expect(f.recovery.start({ recoveryId: approved.recoveryId })).rejects.toThrow();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled();
  });
  it('does not retry an uncertain start and revokes its new grant', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    f.deps.startHandoff.mockRejectedValueOnce(new Error('synthetic interrupted transport'));
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'blocked' });
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'blocked' });
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeTruthy();
    const restarted = createGoalWorkflowContinuation({ store: f.store, workflow: f.workflow, ...f.deps });
    await restarted.advance(f.root.id);
    await restarted.failedReviewRecovery.start({ recoveryId: approved.recoveryId });
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
  });
  it('rejects a failed reviewer without a reliable terminal receipt', async () => {
    const f = await fixture();
    f.store.db.prepare("DELETE FROM workbench_goal_workflow_continuation_events WHERE event_type='task-terminal-failed'").run();
    await expect(f.recovery.preview(f.input)).rejects.toThrow();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('rejects an unrevoked old reviewer grant without a terminal executor queue receipt', async () => {
    const f = await fixture();
    f.store.db.prepare('UPDATE workbench_native_text_authorizations SET revoked_at=NULL WHERE handoff_id=?').run(f.oldReviewId);
    await expect(f.recovery.preview(f.input)).rejects.toThrow();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('retires fully bound terminal file grants only when the owner approves a replacement review', async () => {
    const f = await fixture({ fileTerminalGrants: true });
    const originalFile = fs.readFileSync(path.join(f.workspace, 'result.mjs'));
    const preview = await f.recovery.preview(f.input);
    expect(preview.files.files.map(file => file.path)).toEqual(['result.mjs']);
    expect(f.store.getNativeTextAuthorization(f.oldReviewId).revokedAt).toBeNull();
    expect(f.store.getNativeTextAuthorization(f.childId).revokedAt).toBeNull();
    const approved = await f.recovery.approve({ ...f.input, expectedPreviewDigest: preview.previewDigest,
      maxModelRequests: 4, expiresAt: Date.now() + 60_000 });
    expect(f.store.getNativeTextAuthorization(f.oldReviewId).revokedAt).toBeTruthy();
    expect(f.store.getNativeTextAuthorization(f.childId).revokedAt).toBeTruthy();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    expect(f.deps.startHandoff).toHaveBeenCalledExactlyOnceWith(approved.handoffId);
    expect(f.store.getNativeTextAuthorization(approved.handoffId).goalWorkflowStage.role).toBe('reviewer');
    expect(f.store.getManagedSessionExecutionChoice(approved.handoffId).nativeSessionSettings)
      .toMatchObject({ ...f.assigned.fileTools, permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' } });
    expect(fs.readFileSync(path.join(f.workspace, 'result.mjs'))).toEqual(originalFile);
  });
  it('does not retire a terminal file grant if the exact executor event is missing', async () => {
    const f = await fixture({ fileTerminalGrants: true });
    f.store.db.prepare("DELETE FROM workbench_goal_workflow_continuation_events WHERE task_handoff_id=? AND event_type='task-terminal-completed'")
      .run(f.childId);
    await expect(f.recovery.preview(f.input)).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.store.getNativeTextAuthorization(f.oldReviewId).revokedAt).toBeNull();
    expect(f.store.getNativeTextAuthorization(f.childId).revokedAt).toBeNull();
  });
  it('rolls back terminal file grant retirement if the second revocation cannot be verified', async () => {
    const f = await fixture({ fileTerminalGrants: true });
    const preview = await f.recovery.preview(f.input);
    const revoke = f.store.revokeNativeTextAuthorization.bind(f.store);
    vi.spyOn(f.store, 'revokeNativeTextAuthorization').mockImplementation((id, authorizationId) =>
      id === f.oldReviewId ? { revoked: false } : revoke(id, authorizationId));
    await expect(f.recovery.approve({ ...f.input, expectedPreviewDigest: preview.previewDigest,
      maxModelRequests: 4, expiresAt: Date.now() + 60_000 })).rejects.toThrow('failed-review-recovery-binding-stale');
    expect(f.store.getNativeTextAuthorization(f.oldReviewId).revokedAt).toBeNull();
    expect(f.store.getNativeTextAuthorization(f.childId).revokedAt).toBeNull();
    expect(f.workflow.get(f.root.id).steps[0].reviewAssignment.handoffId).toBe(f.oldReviewId);
  });
  it('returns the same recovery for simultaneous identical approvals', async () => {
    const f = await fixture(); const preview = await f.recovery.preview(f.input);
    const input = { ...f.input, expectedPreviewDigest: preview.previewDigest, maxModelRequests: 4, expiresAt: Date.now() + 60_000 };
    const [first, second] = await Promise.all([f.recovery.approve(input), f.recovery.approve(input)]);
    expect(first).toEqual(second);
    expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_goal_workflow_reviews').get().n).toBe(2);
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('permits exactly four new model dispatch authorizations and preserves the original spent counters', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    const original = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.oldGrantId);
    f.deps.startHandoff.mockImplementationOnce(async (id) => {
      f.store.queueHandoffExecution(id);
      const requestId = randomUUID(), sessionId = randomUUID();
      const claimed = f.store.claimNextQueuedExecution(requestId, sessionId, id);
      expect(claimed?.execution.status).toBe('starting');
      f.store.setHandoffExecutionModelSelection(id, requestId, sessionId, route.modelSelection);
      f.store.recordAgentSession({ employeeId: f.reviewer.id, taskId: id, handoffId: id, sessionId,
        stage: 'active', scopeDigest: createHash('sha256').update(`${id}:${requestId}`).digest('hex'), modelSelection: route.modelSelection });
      f.store.markHandoffPromptIntent(id, requestId, sessionId, f.store.getNativeTextAuthorization(id).authorizationId);
    });
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    const handoff = f.store.getHandoff(approved.handoffId);
    const input = { sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId, provider: route.provider, model: route.model };
    for (let modelRequest = 1; modelRequest <= 4; modelRequest += 1) {
      expect(f.store.authorizeNativeModelRequest({ ...input, attemptId: randomUUID() })).toMatchObject({ authorized: true, modelRequest, maxModelRequests: 4 });
    }
    expect(f.store.authorizeNativeModelRequest({ ...input, attemptId: randomUUID() })).toMatchObject({ authorized: false });
    expect(f.store.getNativeTextAuthorization(approved.handoffId).modelRequests).toBe(4);
    expect(f.continuation.get(f.root.id).modelRequests).toBe(13);
    expect(f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(f.oldGrantId)).toEqual(original);
  });
  it('retains a reliable queued recovery at full capacity and launches it once when the real scheduler frees a slot', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    const { runClaimed, release } = await fillSchedulerSlot(f);
    const first = await f.recovery.start({ recoveryId: approved.recoveryId });
    expect(first).toMatchObject({ status: 'queued' });
    const queued = f.store.getHandoff(approved.handoffId);
    expect(queued.execution).toMatchObject({ status: 'queued', sessionId: null, requestId: null, queue: { state: 'queued' } });
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeNull();
    expect(f.store.db.prepare('SELECT activation_state,pending_only,status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(approved.handoffId))
      .toEqual({ activation_state: 'queued', pending_only: 0, status: 'queued' });
    const repeated = await Promise.all([f.recovery.start({ recoveryId: approved.recoveryId }), f.recovery.start({ recoveryId: approved.recoveryId })]);
    expect(repeated.every((result) => result.status === 'queued')).toBe(true);
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
    expect(f.deps.issueNativeAuthorization).toHaveBeenCalledTimes(1);
    expect(runClaimed).toHaveBeenCalledTimes(1); // Only the unrelated blocker.
    await release();
    expect(f.store.getHandoff(approved.handoffId).execution.status).toBe('running');
    expect(f.store.db.prepare('SELECT session_id,activation_state,status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(approved.handoffId))
      .toEqual({ session_id: f.store.getHandoff(approved.handoffId).execution.sessionId, activation_state: 'started', status: 'running' });
    expect(runClaimed).toHaveBeenCalledTimes(2);
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeNull();
    expect(f.continuation.get(f.root.id).dispatches).toBe(3);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'started' });
    expect(runClaimed).toHaveBeenCalledTimes(2);
    expect(f.store.db.prepare("SELECT count(*) AS n FROM workbench_goal_workflow_continuation_events WHERE task_handoff_id=? AND event_type='failed-review-recovery-started'").get(approved.handoffId).n).toBe(1);
  });
  it('does not launch a queued recovery after Owner cancellation even after the occupied slot is released', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    const { runClaimed, release } = await fillSchedulerSlot(f);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'queued' });
    await f.continuation.cancel(f.root.id);
    expect(f.store.getHandoff(approved.handoffId).execution.queue.state).toBe('cancelled');
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeTruthy();
    await release();
    expect(runClaimed).toHaveBeenCalledTimes(1);
    expect(f.store.getHandoff(approved.handoffId).execution.sessionId).toBeNull();
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'cancelled' });
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
    expect(runClaimed).toHaveBeenCalledTimes(1);
  });
  it.each(['pause', 'file-change'])('blocks queued recovery at claim time after %s while waiting for capacity', async (change) => {
    const f = await fixture(); const { approved } = await approval(f);
    const { runClaimed, release } = await fillSchedulerSlot(f);
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'queued' });
    if (change === 'pause') await f.continuation.pause(f.root.id);
    else fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed while queued');
    await release();
    expect(runClaimed).toHaveBeenCalledTimes(1);
    expect(f.store.getHandoff(approved.handoffId).execution).toMatchObject({ sessionId: null, requestId: null, queue: { state: 'queued_paused' } });
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'blocked' });
    expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
  });
  it('preserves Owner cancellation while a new authorization is awaiting its return', async () => {
    const f = await fixture(); const { approved } = await approval(f);
    const originalIssue = f.deps.issueNativeAuthorization.getMockImplementation();
    let release, issued;
    const gate = new Promise((resolve) => { release = resolve; });
    const issuance = new Promise((resolve) => { issued = resolve; });
    f.deps.issueNativeAuthorization.mockImplementationOnce(async (input) => {
      const grant = await originalIssue(input);
      issued(grant);
      await gate;
      return grant;
    });
    const starting = f.recovery.start({ recoveryId: approved.recoveryId });
    const grant = await issuance;
    await f.continuation.cancel(f.root.id);
    release();
    expect(await starting).toMatchObject({ status: 'cancelled' });
    expect(f.continuation.get(f.root.id).status).toBe('cancelled');
    expect(f.store.getNativeTextAuthorization(approved.handoffId)).toMatchObject({ authorizationId: grant.authorizationId });
    expect(f.store.getNativeTextAuthorization(approved.handoffId).revokedAt).toBeTruthy();
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(f.store.getHandoff(approved.handoffId).execution.sessionId).toBeNull();
    expect(await f.recovery.start({ recoveryId: approved.recoveryId })).toMatchObject({ status: 'cancelled' });
    expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it.each(['unchanged', 'session-cwd', 'permission-preset', 'file-bytes', 'revoked-grant'])(
    'uses the real file inspector and native settings adapter for recovery review: %s (synthetic DSH services)', async (change) => {
      const f = await fixture(); const { approved } = await approval(f);
      await f.recovery.start({ recoveryId: approved.recoveryId });
      const reviewer = f.store.getHandoff(approved.handoffId);
      const policy = f.continuation.get(f.root.id).policy, binding = policy.failedReviewRecovery;
      const selection = policy.fileTools.selection;
      const session = { id: reviewer.execution.sessionId, header: { cwd: selection.workspacePath } };
      let preset = 'read-only';
      const workspace = { id: selection.workspaceId, path: selection.workspacePath, title: 'Synthetic recovery workspace', sessionIds: [session.id] };
      const services = {
        workspaceRegistry: { get: (id) => id === workspace.id ? workspace : null, list: () => [workspace] },
        permissionPresets: { catalog: () => ({ options: [{ value: selection.permissionPreset }, { value: 'read-only' }] }),
          resolve: (value) => value === 'read-only' ? { sandbox: 'read-only', approval: 'ask' } : selection.presetSpec,
          current: () => preset },
      };
      const settings = createDshNativeSessionSettings({ agentRegistry: { get: (id) => id === session.id ? { id, session } : null },
        getService: (name) => services[name] });
      const inspector = createWorkflowFileDeliveryInspector({ store: f.store, nativeSessionSettings: settings });
      const input = { sourceHandoffId: f.childId, sourceSessionId: binding.sourceSessionId, sourceRequestId: binding.sourceRequestId,
        attempt: binding.attempt, reviewHandoffId: approved.handoffId, requiredFiles: ['result.mjs'] };
      expect(inspector(input)).toMatchObject({ status: 'present', assurance: 'existence-only-not-authorship-or-content',
        files: [{ path: 'result.mjs', status: 'present' }] });
      if (change === 'session-cwd') session.header.cwd = path.dirname(f.workspace);
      if (change === 'permission-preset') preset = 'danger-full-access';
      if (change === 'file-bytes') fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed after approval');
      if (change === 'revoked-grant') f.store.revokeNativeTextAuthorization(approved.handoffId,f.store.getNativeTextAuthorization(approved.handoffId).authorizationId);
      if (change !== 'unchanged') {
        expect(inspector(input)).toMatchObject({ status: 'unavailable', files: [] });
        return;
      }
      const checkedWorkflow = createGoalWorkflowService(f.store, { inspectFileDelivery: inspector,
        resolveAgentContext: ({ handoff, parentHandoff, step }) => ({ actorId: handoff.agentId, sessionId: handoff.execution.sessionId,
          requestId: handoff.execution.requestId, taskId: handoff.id, handoffId: handoff.id, role: 'reviewer', projectName: '恢复隔离项目',
          parentHandoffId: parentHandoff.id, stepId: step.id, attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest }) });
      const step = checkedWorkflow.get(f.root.id).steps[0];
      checkedWorkflow.updateAsAgent({ handoffId: f.root.id, stepId: step.id, action: 'review', decision: 'accept', note: '合成审核通过',
        attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest,
        checks: step.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: '合成证据' })) }, approved.handoffId);
      expect(checkedWorkflow.get(f.root.id).steps[0].status).toBe('accepted');
      expect(f.deps.startHandoff).toHaveBeenCalledTimes(1);
    });

});
