import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { createWorkflowFileDeliveryInspector } from '../src/host/workflow-file-delivery.mjs';
import { goalWorkflowPlanDigest } from '../src/shared/goal-workflow-plan.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createTaskDeliverablesService } from '../src/host/task-deliverables.mjs';
import { createWorkspaceBindingService } from '../src/host/workspace-binding.mjs';

const resources = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { store, directory } of resources.splice(0)) {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

async function fixture({ files = ['agent-preset.mjs'], fileToolsEnabled = true, executionKind = 'local_text', queueInitialTask = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-required-files-chain-'));
  const workspace = fs.realpathSync.native(fs.mkdirSync(path.join(directory, 'workspace'), { recursive: true }));
  const store = new WorkbenchStore(path.join(directory, 'state'));
  resources.push({ store, directory });
  store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id, rel_path))');
  const card = store.saveCard({ title: 'Synthetic delivery', projectName: 'Synthetic project' });
  const executor = await store.createAgent({ name: 'Synthetic implementer', projectName: card.projectName });
  const reviewer = await store.createAgent({ name: 'Synthetic reviewer', projectName: card.projectName });
  store.saveCard({ ...card, responsibleAgentId: executor.id });
  const root = store.createHandoff({ requestId: randomUUID(), cardId: card.id, agentId: executor.id, goal: 'Synthetic file contract' });
  const fileTools = { workspaceId: 'synthetic-workspace', workspacePath: workspace, workspaceCanonicalPath: workspace,
    permissionPreset: 'workspace-write', presetSpec: { sandbox: 'workspace-write', approval: 'ask' } };
  const sessionSettings = { matches: vi.fn(() => true), verify: vi.fn(() => true) };
  const inspect = createWorkflowFileDeliveryInspector({ store, nativeSessionSettings: sessionSettings });
  let workflow;
  workflow = createGoalWorkflowService(store, { inspectFileDelivery: inspect, resolveAgentContext: ({ handoff, reviewAssignment }) => {
    const assignment = reviewAssignment && workflow.getReviewAssignment(handoff.id);
    return assignment && { handoffId: handoff.id, taskId: handoff.id, actorId: handoff.agentId,
      sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId, role: 'reviewer',
      projectName: card.projectName, parentHandoffId: root.id, stepId: assignment.stepId,
      attempt: assignment.attempt, resultDigest: assignment.resultDigest };
  } });
  const planned = workflow.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized',
    steps: [{ title: 'Write synthetic module', acceptance: 'Required file exists', executionKind,
      assigneeId: executor.id, reviewerAgentId: reviewer.id, ...(files ? { requiredFiles: files } : {}) }] });
  const stepId = planned.steps[0].id;
  const assignments = { assigneeAgentIds: { [stepId]: executor.id }, reviewerAgentIds: { [stepId]: reviewer.id },
    ...(fileToolsEnabled ? { fileTools } : {}) };
  const continuation = createGoalWorkflowContinuation({ store, workflow,
    resolveRoute: async () => ({ provider: 'synthetic', model: 'synthetic', modelSelection: { source: 'dsh-default', selection: null } }),
    issueNativeAuthorization: async ({ handoff, grant, participant, goalWorkflowStage }) => {
      const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: participant.provider,
        model: participant.model, allowDshFileTools: fileToolsEnabled, goalWorkflowStage });
      return store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
        provider: participant.provider, model: participant.model, modelSelection: preview.modelSelection,
        expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: fileToolsEnabled }),
        expiresAt: grant.expiresAt, maxModelRequests: grant.maxModelRequests, allowArchiveExcerpts: false,
        allowDshFileTools: fileToolsEnabled, snapshotDigest: preview.snapshotDigest,
        instructionsDigest: preview.instructionsDigest, goalWorkflowStage });
    },
    startHandoff: async (id) => {
      if (queueInitialTask) {
        store.queueHandoffExecution(id);
        return;
      }
      const task = store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
      // Simulate the SDK start/terminal only; no real session, model, or Agent-written file is claimed.
      const sessionId = randomUUID();
      const authorization = store.getNativeTextAuthorization(id);
      store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?")
        .run(sessionId, task.request_id, id);
      store.db.prepare(`UPDATE workbench_handoffs SET execution_prompt_intent_at=?,execution_prompt_intent_authorization_id=?,
        execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=? WHERE id=?`)
        .run(new Date().toISOString(), authorization.authorizationId, sessionId, task.request_id, id);
    } });
  const issue = async () => {
    const preview = await continuation.preview(root.id, assignments);
    return continuation.issue({ handoffId: root.id, ...assignments, expectedPreviewDigest: preview.previewDigest,
      expiresAt: Date.now() + 60_000, maxModelRequests: 4, maxDispatches: preview.maxDispatches });
  };
  const complete = async (id) => {
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
      .run(JSON.stringify({ version: 1, summary: 'Synthetic model claim; file evidence is separate', metrics: [] }), id);
    await continuation.onTerminal(id);
  };
  const reviewTask = () => store.getHandoff(workflow.get(root.id).steps[0].reviewAssignment.handoffId);
  const packet = () => {
    const task = reviewTask();
    return JSON.parse(workflow.getTaskContextForPrompt({ handoff: task, sessionId: task.execution.sessionId,
      requestId: task.execution.requestId }).split('\n')[1]);
  };
  const review = (decision) => {
    const task = reviewTask(), context = packet();
    return workflow.updateAsAgent({ handoffId: root.id, action: 'review', stepId, decision,
      note: decision === 'rework' ? 'Create the explicitly missing required file' : 'Synthetic content review',
      attempt: context.attempt, resultDigest: context.resultDigest,
      checks: context.acceptanceItems.map((item) => ({ itemId: item.id, status: decision === 'accept' ? 'passed' : 'rework',
        evidence: 'Synthetic check, not a real DSH or model acceptance' })) }, task.id);
  };
  return { store, root, workflow, continuation, executor, reviewer, workspace, fileTools, assignments,
    sessionSettings, stepId, issue, complete, reviewTask, packet, review };
}

it('binds explicit files into approval without changing legacy plan digests', async () => {
  const legacy = { steps: [{ id: 'step', title: 'Analyze', acceptance: 'Explain' }] };
  const oldPlan = [{ id: 'step', title: 'Analyze', acceptance: 'Explain', executionKind: 'local_text' }];
  expect(goalWorkflowPlanDigest(legacy)).toBe(createHash('sha256').update(JSON.stringify(oldPlan)).digest('hex'));
  expect(goalWorkflowPlanDigest({ steps: [{ ...legacy.steps[0], requiredFiles: ['result.txt'] }] })).not.toBe(goalWorkflowPlanDigest(legacy));
  const f = await fixture({ fileToolsEnabled: false });
  await expect(f.continuation.preview(f.root.id, f.assignments)).rejects.toThrow('goal-workflow-required-files-workspace-required');
  expect(f.continuation.get(f.root.id)).toBeNull();
});

it('runs file-writing stages only in the approved workspace and gives their reviewer read-only access', async () => {
  const f = await fixture({ executionKind: 'file_write' });
  const receipt = await f.issue();
  const firstTask = f.store.getHandoff(receipt.tasks[0].handoffId);
  expect(firstTask.execution.status).toBe('running');
  expect(f.store.getManagedSessionExecutionChoice(firstTask.id)?.nativeSessionSettings).toMatchObject({
    workspaceId: f.fileTools.workspaceId, permissionPreset: 'workspace-write',
    presetSpec: { sandbox: 'workspace-write', approval: 'ask' },
  });

  await f.complete(firstTask.id);
  const review = f.reviewTask();
  expect(review.execution.status).toBe('running');
  expect(f.store.getManagedSessionExecutionChoice(review.id)?.nativeSessionSettings).toMatchObject({
    workspaceId: f.fileTools.workspaceId, workspaceCanonicalPath: f.fileTools.workspaceCanonicalPath,
    permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' },
  });
});

it('keeps a valid stage queued when the DSH scheduler has no free execution slot', async () => {
  const f = await fixture({ queueInitialTask: true });
  const receipt = await f.issue();
  expect(receipt.status).toBe('active');
  expect(receipt.tasks[0]).toMatchObject({ status: 'queued', executionStatus: 'queued' });
  const task = f.store.getHandoff(receipt.tasks[0].handoffId);
  expect(task.execution).toMatchObject({ status: 'queued', queue: { state: 'queued' }, sessionId: null });
});

it('verifies Owner-dispatched files only for the current independent read-only review in the same workspace', async () => {
  const f = await fixture();
  const update = (action, extra = {}) => f.workflow.update({ action, handoffId: f.root.id, stepId: f.stepId, ...extra });
  const authorize = (id, maxModelRequests) => {
    const provider = 'synthetic', model = 'synthetic';
    const preview = f.store.previewNativeTextAuthorization({ handoffId: id, provider, model, allowDshFileTools: true });
    return f.store.issueNativeTextAuthorization({ handoffId: id, authorizationId: randomUUID(), provider, model,
      modelSelection: preview.modelSelection, snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest,
      expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: true }),
      expiresAt: Date.now() + 60_000, maxModelRequests, allowArchiveExcerpts: false, allowDshFileTools: true });
  };
  const markSyntheticStart = (id, grant, sessionId = randomUUID()) => {
    const requestId = randomUUID();
    f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=?,
      execution_prompt_intent_at=?,execution_prompt_intent_authorization_id=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=? WHERE id=?`)
      .run(sessionId, requestId, new Date().toISOString(), grant.authorizationId, sessionId, requestId, id);
  };
  const readOnly = { ...f.fileTools, permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' } };
  f.sessionSettings.bind = ({ workspaceId, permissionPreset }) => ({
    ...(permissionPreset === 'read-only' ? readOnly : f.fileTools), workspaceId, permissionPreset,
  });
  ensureDefaultOrganization(f.store);
  const product = await createDesktopProduct({ store: f.store, stateDir: path.dirname(f.store.databasePath), nativeSessionSettings: f.sessionSettings,
    agentRegistry: { get: () => null } });
  const bindSession = (handoffId, permissionPreset, workspaceId = f.fileTools.workspaceId) =>
    product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId, mode: 'new', workspaceId, permissionPreset }]);
  const readChoice = (handoffId) => product.invokeOwnerAction('getManagedSessionReuseChoice', [handoffId]);
  const controller = { create: vi.fn(), prompt: vi.fn() };
  const runner = new HandoffExecutor({ store: f.store, sessionController: controller, cwd: f.workspace,
    assertManualFileExecutionReady: product.assertManualFileExecutionReady,
    getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true, nativeAuthorizationReady: true, requestIdentityReady: true }) });
  const git = (...args) => execFileSync('git', ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args], {
    cwd: f.workspace, windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
  }).trim();
  git('init', '-b', 'synthetic-delivery');
  fs.writeFileSync(path.join(f.workspace, '.gitignore'), '.work/\n');
  const modulePath = path.join(f.workspace, 'agent-preset.mjs');
  const moduleBody = 'export const synthetic = true;';
  fs.writeFileSync(modulePath, moduleBody);
  git('add', '.gitignore', 'agent-preset.mjs');
  git('-c', 'user.name=synthetic', '-c', 'user.email=synthetic@invalid.local', 'commit', '-m', 'synthetic source');
  const fileVersion = git('rev-parse', 'HEAD');
  const recordedSource = { commit: fileVersion, dirty: false, finishedCommit: fileVersion, finishedDirty: false };
  const report = '.work/dsh-workbench-test-evidence/run-before/run.json';
  const reportBody = JSON.stringify({ schemaVersion: 1, origin: 'dsh-workbench-test-launcher', verificationType: 'offline',
    exitCode: 1, source: recordedSource, groups: [{ label: 'private report label', status: 'failed',
      stdout: 'private report body '.repeat(1_000), command: 'private replay command',
      counts: { passed: 20, failed: 1, skipped: 'private invalid count', extra: 100 } }] });
  const logDigest = createHash('sha256').update(reportBody).digest('hex');
  const reportPath = path.join(f.workspace, report);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, reportBody);

  try {
    const childId = update('dispatch').steps[0].childHandoffId;
    const sourceGrant = authorize(childId, 5);
    await expect(bindSession(childId, 'read-only')).rejects.toThrow('manual-workflow-file-executor-workspace-required');
    expect(f.store.getManagedSessionExecutionChoice(childId)).toBeNull();
    f.store.chooseNewSessionForHandoff(childId, readOnly);
    expect(readChoice(childId)).toMatchObject({ mode: 'unselected', manualFileSession: {
      role: 'executor', issue: 'manual-workflow-file-executor-workspace-required',
    } });
    expect(() => runner.start(childId)).toThrow('manual-workflow-file-executor-workspace-required');
    expect(f.store.getHandoff(childId).execution.queue).toBeNull();
    expect(controller.create).not.toHaveBeenCalled();
    expect(controller.prompt).not.toHaveBeenCalled();
    await bindSession(childId, 'synthetic-write-alias');
    expect(readChoice(childId)).toMatchObject({ mode: 'new', manualFileSession: { role: 'executor', issue: null } });
    expect(() => product.assertManualFileExecutionReady(childId)).not.toThrow();
    markSyntheticStart(childId, sourceGrant);
    await f.complete(childId);
    const step = update('submit').steps[0];
    const version = { attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest };
    const pendingReview = { ...version, action: 'review', handoffId: f.root.id, stepId: f.stepId,
      decision: 'pending_verification', note: 'Owner supplied run metadata first',
      checks: [{ itemId: step.acceptanceItems[0].id, status: 'pending_verification', evidence: 'private Owner evidence prose',
        method: 'run', fileVersion, runEvidence: { status: 'failed', environment: 'private environment prose', reference: report, logDigest } }] };
    const recordReview = (input) => product.invokeOwnerAction('updateGoalWorkflow', [input]);
    recordReview(pendingReview);
    expect(f.continuation.get(f.root.id)).toBeNull();
    const { reviewHandoffId } = update('assign-review', { reviewerAgentId: f.reviewer.id });
    const reviewGrant = authorize(reviewHandoffId, 4);
    await expect(bindSession(reviewHandoffId, 'read-only', 'another-workspace')).rejects.toThrow('manual-workflow-file-review-workspace-required');
    await expect(product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: reviewHandoffId, mode: 'reuse',
      sessionId: 'synthetic-existing-session', grantId: 'synthetic-grant' }])).rejects.toThrow('manual-workflow-file-review-workspace-required');
    f.sessionSettings.matches.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(bindSession(reviewHandoffId, 'read-only')).rejects.toThrow('manual-workflow-file-review-source-unavailable');
    expect(f.store.getManagedSessionExecutionChoice(reviewHandoffId)).toBeNull();
    f.store.chooseNewSessionForHandoff(reviewHandoffId, f.fileTools);
    expect(readChoice(reviewHandoffId)).toMatchObject({ mode: 'unselected', manualFileSession: { role: 'reviewer',
      issue: 'manual-workflow-file-review-workspace-required' } });
    expect(() => runner.start(reviewHandoffId)).toThrow('manual-workflow-file-review-workspace-required');
    f.store.chooseNewSessionForHandoff(reviewHandoffId, { ...readOnly, workspaceId: 'another-workspace' });
    expect(() => runner.start(reviewHandoffId)).toThrow('manual-workflow-file-review-workspace-required');
    expect(f.store.getHandoff(reviewHandoffId).execution.queue).toBeNull();
    await bindSession(reviewHandoffId, 'read-only');
    expect(readChoice(reviewHandoffId)).toMatchObject({ mode: 'new', manualFileSession: { role: 'reviewer', issue: null } });
    expect(() => runner.start(reviewHandoffId)).toThrow('manual-workflow-file-review-report-changed');
    expect(f.store.getHandoff(reviewHandoffId).execution).toMatchObject({ status: 'pending', queue: null, sessionId: null });
    expect(controller.create).not.toHaveBeenCalled();
    expect(controller.prompt).not.toHaveBeenCalled();
    fs.unlinkSync(modulePath);
    expect(() => product.assertManualFileExecutionReady(reviewHandoffId)).not.toThrow();
    fs.writeFileSync(modulePath, moduleBody);
    const preview = await product.invokeOwnerAction('previewTaskWorkspaceBinding', [{ handoffId: childId, workspaceRoot: f.workspace,
      declaredScope: ['agent-preset.mjs', report] }]);
    await product.invokeOwnerAction('bindTaskWorkspace', [preview.input]);
    const beforeWrongCommit = f.workflow.get(f.root.id).steps[0].review;
    const fileDigest = createHash('sha256').update(moduleBody).digest('hex');
    expect(() => recordReview({ ...pendingReview, checks: [{ ...pendingReview.checks[0], fileVersion: fileDigest }] }))
      .toThrow('manual-workflow-file-review-report-commit-mismatch');
    expect(f.workflow.get(f.root.id).steps[0].review).toEqual(beforeWrongCommit);
    expect(recordReview(pendingReview).steps[0].review.checks[0].fileVersion).toBe(fileVersion);
    fs.writeFileSync(reportPath, 'changed before queue\n');
    expect(() => runner.start(reviewHandoffId)).toThrow('manual-workflow-file-review-report-changed');
    expect(f.store.getHandoff(reviewHandoffId).execution.queue).toBeNull();
    fs.writeFileSync(reportPath, reportBody);
    expect(() => product.assertManualFileExecutionReady(reviewHandoffId)).not.toThrow();
    const recordLocalRun = (source) => {
      const body = JSON.stringify({ schemaVersion: 1, origin: 'dsh-workbench-test-launcher', verificationType: 'offline',
        exitCode: 1, source, groups: [{ label: 'fixture run', status: 'failed' }] });
      fs.writeFileSync(reportPath, body);
      const evidence = pendingReview.checks[0];
      recordReview({ ...pendingReview, checks: [{ ...evidence, runEvidence: { ...evidence.runEvidence,
        logDigest: createHash('sha256').update(body).digest('hex') } }] });
    };
    recordLocalRun(recordedSource);
    expect(() => product.assertManualFileExecutionReady(reviewHandoffId)).not.toThrow();
    for (const altered of [
      { commit: '0'.repeat(40), finishedCommit: '0'.repeat(40) },
      { finishedCommit: '0'.repeat(40) },
      { dirty: true },
      { finishedDirty: true },
      { finishedCommit: null },
    ]) {
      recordLocalRun({ ...recordedSource, ...altered });
      expect(() => runner.start(reviewHandoffId)).toThrow('manual-workflow-file-review-report-changed');
      expect(f.store.getHandoff(reviewHandoffId).execution.queue).toBeNull();
    }
    fs.writeFileSync(reportPath, reportBody);
    recordReview(pendingReview);
    markSyntheticStart(reviewHandoffId, reviewGrant);
    const review = f.store.getHandoff(reviewHandoffId);
    const authorizationId = f.store.getNativeTextAuthorization(reviewHandoffId).authorizationId;
    const fileToolCurrent = (toolName) => product.isNativeFileToolSummaryCurrent({ handoffId: reviewHandoffId, authorizationId,
      employeeId: review.agentId, sessionId: review.execution.sessionId, requestId: review.execution.requestId, toolName });
    fs.unlinkSync(modulePath);
    expect(f.packet().fileDelivery.status).toBe('incomplete');
    fs.writeFileSync(modulePath, moduleBody);
    expect(f.packet().fileDelivery.status).toBe('present');
    const prompt = () => product.getGoalWorkflowTaskContext({ handoff: review, sessionId: review.execution.sessionId, requestId: review.execution.requestId });
    const context = prompt();
    expect(JSON.parse(context.split('\n')[1]).registeredRunReports).toEqual([
      { itemId: step.acceptanceItems[0].id, reference: report, logDigest, fileVersion, status: 'failed',
        runSummary: { exitCode: 1, groups: [{ status: 'failed', counts: { passed: 20, failed: 1 } }] } },
    ]);
    expect(context).not.toMatch(/private (?:Owner evidence prose|environment prose|report body|report label|replay command|invalid count)/);
    fs.writeFileSync(reportPath, 'changed report\n');
    expect(prompt).toThrow('manual-workflow-file-review-report-changed');
    fs.writeFileSync(reportPath, reportBody);
    const alias = path.join(f.workspace, '.work', 'report-alias.json');
    fs.linkSync(reportPath, alias);
    expect(prompt).toThrow('manual-workflow-file-review-report-changed');
    fs.unlinkSync(alias);
    fs.writeFileSync(modulePath, 'export const synthetic = false;');
    expect(prompt).toThrow('manual-workflow-file-review-report-changed');
    fs.writeFileSync(modulePath, moduleBody);
    expect(fileToolCurrent('read')).toBe(true);
    expect(fileToolCurrent('write')).toBe(false);
    expect(fileToolCurrent('edit')).toBe(false);
    const replaceSettings = f.store.db.prepare('UPDATE workbench_managed_session_execution_choices SET native_session_settings_json=? WHERE handoff_id=?');
    const chosen = f.store.getManagedSessionExecutionChoice(reviewHandoffId).nativeSessionSettings;
    for (const invalid of [{ workspaceId: 'different' }, { workspaceCanonicalPath: path.dirname(f.workspace) },
      { presetSpec: f.fileTools.presetSpec }]) {
      replaceSettings.run(JSON.stringify({ ...chosen, ...invalid }), reviewHandoffId);
      expect(f.packet().fileDelivery.status).toBe('unavailable');
      expect(() => f.review('accept')).toThrow('goal-workflow-required-files-not-verified');
      expect(fileToolCurrent('read')).toBe(false);
      expect(fileToolCurrent('write')).toBe(false);
    }
    replaceSettings.run(JSON.stringify(chosen), reviewHandoffId);
    f.sessionSettings.verify.mockReturnValueOnce(false);
    expect(f.packet().fileDelivery.status).toBe('unavailable');
    expect(f.review('accept').steps[0].review).toMatchObject({ ...version,
      decision: 'accept', fileDelivery: { status: 'present', sourceHandoffId: childId } });
    expect(fileToolCurrent('read')).toBe(false);
  } finally { await runner.dispose(); await product.close(); }
}, 15_000);

it('recovers verified files from a budget-exhausted Owner rework without restarting or replacing the failed execution', async () => {
  const f = await fixture({ files: ['agent-preset.mjs', 'agent-preset.test.mjs'] });
  const { store, workspace, root, stepId, fileTools, sessionSettings } = f;
  const action = (name, fields = {}) => ({ action: name, handoffId: root.id, stepId, ...fields });
  const current = () => f.workflow.get(root.id).steps[0];
  const authorize = (id) => {
    const provider = 'synthetic', model = 'synthetic';
    const preview = store.previewNativeTextAuthorization({ handoffId: id, provider, model, allowDshFileTools: true });
    return store.issueNativeTextAuthorization({ handoffId: id, authorizationId: randomUUID(), provider, model,
      modelSelection: preview.modelSelection, snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest,
      expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: true }),
      expiresAt: Date.now() + 60_000, maxModelRequests: 1, allowArchiveExcerpts: false, allowDshFileTools: true });
  };
  const markStarted = (id, authorizationId) => {
    const sessionId = randomUUID(), requestId = randomUUID();
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=?,
      execution_prompt_intent_at=?,execution_prompt_intent_authorization_id=?,execution_prompt_intent_session_id=?,
      execution_prompt_intent_request_id=? WHERE id=?`)
      .run(sessionId, requestId, new Date().toISOString(), authorizationId, sessionId, requestId, id);
    return { sessionId, requestId };
  };
  const git = (...args) => execFileSync('git', ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args], {
    cwd: workspace, windowsHide: true, timeout: 5000, encoding: 'utf8',
  }).trim();
  const files = ['agent-preset.mjs', 'agent-preset.test.mjs'];
  git('init', '-b', 'synthetic-recovery');
  for (const file of files) fs.writeFileSync(path.join(workspace, file), '/* recovered synthetic content */\n');
  git('add', ...files);
  git('-c', 'user.name=synthetic', '-c', 'user.email=synthetic@invalid.local', 'commit', '-m', 'Preserve synthetic rework files');
  const commit = git('rev-parse', 'HEAD');

  const first = f.workflow.update(action('dispatch')).steps[0].childHandoffId;
  await f.complete(first);
  f.workflow.update(action('submit'));
  const initialReview = f.workflow.update(action('assign-review', { reviewerAgentId: f.reviewer.id })).reviewHandoffId;
  markStarted(initialReview, randomUUID());
  f.review('rework');
  const prior = current().attempts[0];
  const rework = f.workflow.update(action('dispatch')).steps[0].childHandoffId;
  const grant = authorize(rework);
  store.chooseNewSessionForHandoff(rework, fileTools);
  const { sessionId, requestId } = markStarted(rework, grant.authorizationId);
  store.db.prepare("INSERT INTO workbench_execution_queue(handoff_id,state,requested_at) VALUES (?,'done',?)")
    .run(rework, new Date().toISOString());
  store.db.prepare("UPDATE workbench_handoffs SET execution_status='failed',execution_diagnostic_json=? WHERE id=?")
    .run(JSON.stringify({ reasonKind: 'error', code: 'UNKNOWN', internalNativeError: 'native-text-model-request-not-authorized',
      retry: null, maxRetries: null }), rework);
  store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=1 WHERE authorization_id=?').run(grant.authorizationId);

  ensureDefaultOrganization(store);
  const readOnly = { ...fileTools, permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' } };
  sessionSettings.bind = ({ workspaceId, permissionPreset }) => ({ ...readOnly, workspaceId, permissionPreset });
  const product = await createDesktopProduct({ store, stateDir: path.dirname(store.databasePath), nativeSessionSettings: sessionSettings,
    agentRegistry: { get: () => null } });
  const owner = (method, input) => product.invokeOwnerAction(method, [input]);
  try {
    const input = action('submit-recovered-files', { attempt: 2, summary: 'Owner inspected both committed files.' });
    const submit = () => owner('updateGoalWorkflow', input);
    expect(() => submit()).toThrow('goal-workflow-rework-files-binding-required');
    const preview = await owner('previewTaskWorkspaceBinding', { handoffId: rework, workspaceRoot: workspace, declaredScope: files });
    await owner('bindTaskWorkspace', preview.input);
    expect(() => submit()).toThrow('goal-workflow-rework-files-unverified');
    store.revokeNativeTextAuthorization(rework, grant.authorizationId);
    expect(() => submit()).toThrow('goal-workflow-rework-files-unverified');
    store.db.prepare(`INSERT INTO workbench_native_model_usage_receipts
      (attempt_id,handoff_id,session_id,request_id,authorization_id,model_request,provider_id,model_id,usage_status,finish_status,created_at)
      VALUES (?,?,?,?,?,1,'synthetic','synthetic','pending','completed',?)`)
      .run(randomUUID(), rework, sessionId, requestId, grant.authorizationId, new Date().toISOString());
    expect(() => submit()).toThrow('goal-workflow-rework-files-unverified');
    store.db.prepare("UPDATE workbench_native_model_usage_receipts SET usage_status='reported' WHERE handoff_id=?").run(rework);
    expect(() => product.actions.updateGoalWorkflow(input)).toThrow('workspace-binding-owner-required');
    expect(() => owner('updateGoalWorkflow', { ...input, attempt: 1 })).toThrow('goal-workflow-rework-files-binding-required');

    const failed = store.getHandoff(rework);
    const revoked = store.getNativeTextAuthorization(rework);
    const result = submit().steps[0];
    expect(result.result.source).toBe('owner');
    expect(result.result.recoveredFiles).toMatchObject({ sourceSessionId: sessionId, sourceRequestId: requestId,
      sourceAuthorizationId: grant.authorizationId, priorReviewHandoffId: initialReview, priorReviewRound: 1, commit,
      files: files.map(path => ({ path, digest: createHash('sha256').update('/* recovered synthetic content */\n').digest('hex') })) });
    expect(submit().steps[0]).toEqual(result);
    expect(result.attempts[0]).toEqual(prior);
    const resultDigest = result.attempts[1].resultDigest;
    const target = path.join(workspace, files[0]);
    const savedContent = fs.readFileSync(target);
    const assign = () => owner('updateGoalWorkflow', action('assign-review', { reviewerAgentId: f.reviewer.id, attempt: 2, resultDigest }));
    const priorTaskCount = store.db.prepare('SELECT COUNT(*) as count FROM workbench_handoffs').get().count;
    fs.appendFileSync(target, '\n/* changed before assignment */');
    expect(assign).toThrow('goal-workflow-rework-files-changed');
    expect(submit).toThrow('goal-workflow-rework-files-changed');
    expect(store.db.prepare('SELECT COUNT(*) as count FROM workbench_handoffs').get().count).toBe(priorTaskCount);
    fs.writeFileSync(target, savedContent);
    const reviewId = assign().reviewHandoffId;
    const reviewerGrant = authorize(reviewId);
    const choose = (id) => owner('chooseManagedSessionForHandoff', { handoffId: reviewId, mode: 'new', workspaceId: id, permissionPreset: 'read-only' });
    await expect(choose('wrong-workspace')).rejects.toThrow('manual-workflow-file-review-workspace-required');
    await choose(fileTools.workspaceId);
    fs.appendFileSync(target, '\n/* changed after submission */');
    expect(() => product.assertManualFileExecutionReady(reviewId)).toThrow('manual-workflow-file-review-source-unavailable');
    fs.writeFileSync(target, savedContent);
    expect(() => product.assertManualFileExecutionReady(reviewId)).not.toThrow();
    const reviewRun = markStarted(reviewId, reviewerGrant.authorizationId);
    const prompt = () => product.getGoalWorkflowTaskContext({ handoff: store.getHandoff(reviewId), ...reviewRun });
    expect(JSON.parse(prompt().split('\n')[1]).fileDelivery.status).toBe('present');

    const bindings = createWorkspaceBindingService({ store, isOwnerAction: () => true });
    const deliverables = createTaskDeliverablesService({ store, resolveWorkspace: bindings.inspect,
      resolveEvidenceWorkspace: bindings.inspectEvidenceWorkspace });
    const reviewService = createGoalWorkflowService(store, {
      nativeSessionSettings: sessionSettings, captureReworkFiles: deliverables.captureReworkFiles,
      inspectFileDelivery: createWorkflowFileDeliveryInspector({ store, nativeSessionSettings: sessionSettings }),
      resolveAgentContext: () => ({ handoffId: reviewId, taskId: reviewId, actorId: f.reviewer.id, role: 'reviewer',
        projectName: root.snapshot.card.projectName, parentHandoffId: root.id, stepId, attempt: 2, resultDigest, ...reviewRun }),
    });
    expect(() => reviewService.updateAsAgent(action('submit-recovered-files', { attempt: 2 }), reviewId))
      .toThrow('goal-workflow-agent-context-invalid');
    const accept = () => reviewService.updateAsAgent(action('review', { decision: 'accept', note: 'Independently checked the files.',
      attempt: 2, resultDigest, checks: result.acceptanceItems.map(({ id }) => ({ itemId: id, status: 'passed', evidence: 'Verified.' })) }), reviewId);
    fs.appendFileSync(target, '\n/* changed before acceptance */');
    expect(prompt).toThrow('goal-workflow-rework-files-changed');
    expect(accept).toThrow('goal-workflow-required-files-not-verified');
    fs.writeFileSync(target, savedContent);
    expect(accept().steps[0].review.reviewTask.handoffId).toBe(reviewId);
    const { revision, files: reviewedFiles } = result.result.recoveredFiles;
    const terminal = { handoffId: root.id, stepId, attempt: 2, resultDigest, fileEvidence: { revision, files: reviewedFiles } };
    fs.appendFileSync(target, '\n/* changed before final delivery */');
    expect(() => owner('recordGoalWorkflowDeliveryAcceptance', terminal)).toThrow('goal-workflow-rework-files-changed');
    fs.writeFileSync(target, savedContent);
    const final = owner('recordGoalWorkflowDeliveryAcceptance', terminal).steps[0];
    expect(final.attempts[1].deliveryAcceptance.fileEvidence).toEqual(terminal.fileEvidence);
    expect(final.attempts[0]).toEqual(prior);
    expect(store.getHandoff(rework)).toEqual(failed);
    expect(store.getNativeTextAuthorization(rework)).toEqual(revoked);
    expect(store.db.prepare('SELECT COUNT(*) as count FROM workbench_native_model_usage_receipts WHERE handoff_id=?').get(rework).count).toBe(1);
  } finally { await product.close(); }
}, 60_000);

it('lets the existing coordinator planning entry declare files without granting access', async () => {
  const f = await fixture();
  const root = f.store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic coordinator file plan',
    cardId: f.root.cardId, agentId: f.executor.id });
  const planner = createGoalWorkflowService(f.store, { resolveAgentContext: ({ handoff }) => ({
    actorId: handoff.agentId, handoffId: handoff.id, taskId: handoff.id, sessionId: 'synthetic-planner-session',
    role: 'coordinator', projectName: handoff.snapshot.card.projectName,
  }) });
  const requiredFiles = ['src/result.mjs'];
  const planned = planner.updateAsAgent({ handoffId: root.id, action: 'plan',
    steps: [{ title: 'Produce module', acceptance: 'File can be reviewed', requiredFiles }] });
  expect(planned.createdBy).toMatchObject({ source: 'agent', actorId: f.executor.id });
  requiredFiles[0] = 'changed.mjs';
  expect(planner.get(root.id).steps[0].requiredFiles).toEqual(['src/result.mjs']);
  expect(f.store.getNativeTextAuthorization(root.id)).toBeNull();
  expect(f.store.getHandoff(root.id).execution.status).toBe('pending');
});

it('blocks a hollow success, carries actual missing evidence through independent rework, then verifies the next attempt', async () => {
  const f = await fixture();
  const grant = await f.issue();
  expect(grant.policy.plan[0].requiredFiles).toEqual(['agent-preset.mjs']);
  await f.complete(f.workflow.get(f.root.id).steps[0].childHandoffId);
  expect(f.packet().fileDelivery).toMatchObject({ status: 'incomplete', attempt: 1,
    files: [{ path: 'agent-preset.mjs', status: 'missing' }], assurance: 'existence-only-not-authorship-or-content' });
  expect(() => f.review('accept')).toThrow('goal-workflow-required-files-not-verified');
  const rejected = f.review('rework').steps[0];
  expect(rejected).toMatchObject({ status: 'rework', review: { decision: 'rework', fileDelivery: { status: 'incomplete' } } });
  const originalSource = rejected.review.fileDelivery.sourceHandoffId;
  const oldResult = rejected.attempts[0].resultDigest;
  await f.complete(f.reviewTask().id);
  const renewed = await f.issue();
  expect(renewed.dispatches).toBe(3);
  const next = f.workflow.get(f.root.id).steps[0];
  expect(next).toMatchObject({ attempt: 2, status: 'dispatched', requiredFiles: ['agent-preset.mjs'] });
  expect(next.reviewAssignment).toBeUndefined();
  expect(f.workflow.getReviewAssignment(rejected.review.reviewTask.handoffId)).toMatchObject({ attempt: 1, current: false });
  fs.writeFileSync(path.join(f.workspace, 'agent-preset.mjs'), 'export const synthetic = true;');
  await f.continuation.pause(f.root.id);
  await f.complete(next.childHandoffId);
  expect(f.workflow.get(f.root.id).steps[0].reviewAssignment).toBeUndefined();
  await f.continuation.resume(f.root.id);
  expect(f.packet().fileDelivery).toMatchObject({ status: 'present', attempt: 2, sourceHandoffId: next.childHandoffId });
  expect(f.packet().fileDelivery.sourceHandoffId).not.toBe(originalSource);
  expect(f.review('accept').steps[0].review.fileDelivery.status).toBe('present');
  const current = f.workflow.get(f.root.id).steps[0].attempts.at(-1);
  const payload = { handoffId: f.root.id, stepId: next.id, attempt: 2, resultDigest: current.resultDigest,
    fileEvidence: { revision: 1, files: [{ path: 'agent-preset.mjs', digest: 'a'.repeat(64) }] } };
  const verifyFiles = vi.fn(() => false);
  expect(() => f.workflow.recordDeliveryAcceptance({ ...payload, attempt: 1, resultDigest: oldResult }, verifyFiles))
    .toThrow('goal-workflow-delivery-acceptance-binding-changed');
  expect(verifyFiles).not.toHaveBeenCalled();
  expect(() => f.workflow.recordDeliveryAcceptance({ ...payload, fileEvidence: undefined, fileVersion: 'a'.repeat(64) }, verifyFiles))
    .toThrow('goal-workflow-delivery-file-version-required');
  expect(() => f.workflow.recordDeliveryAcceptance(payload, verifyFiles)).toThrow('goal-workflow-delivery-file-version-changed');
  const afterRefusal = f.workflow.get(f.root.id).steps[0].attempts;
  expect(afterRefusal[0]).toEqual(rejected.attempts[0]);
  expect(afterRefusal[1].deliveryAcceptance).toBeUndefined();
  verifyFiles.mockReturnValueOnce(true);
  const accepted = f.workflow.recordDeliveryAcceptance(payload, verifyFiles).steps[0].attempts.at(-1).deliveryAcceptance;
  expect(verifyFiles).toHaveBeenLastCalledWith(next.childHandoffId, payload.fileEvidence, new Map());
  expect(accepted).toMatchObject({ resultDigest: payload.resultDigest, fileEvidence: payload.fileEvidence });
  expect(f.workflow.recordDeliveryAcceptance(payload, verifyFiles).steps[0].attempts.at(-1).deliveryAcceptance).toEqual(accepted);
  expect(verifyFiles).toHaveBeenCalledTimes(2);
  await f.complete(f.reviewTask().id);
  expect(f.continuation.get(f.root.id)).toMatchObject({ status: 'complete', modelRequests: 0, dispatches: 4 });
});

it('rechecks the actual files at acceptance and fails closed when file scope is no longer current', async () => {
  const f = await fixture();
  fs.writeFileSync(path.join(f.workspace, 'agent-preset.mjs'), 'synthetic existing file');
  await f.issue();
  await f.complete(f.workflow.get(f.root.id).steps[0].childHandoffId);
  expect(f.packet().fileDelivery.status).toBe('present');
  fs.unlinkSync(path.join(f.workspace, 'agent-preset.mjs'));
  expect(() => f.review('accept')).toThrow('goal-workflow-required-files-not-verified');
  fs.writeFileSync(path.join(f.workspace, 'agent-preset.mjs'), 'synthetic replacement');
  f.sessionSettings.matches.mockReturnValue(false);
  expect(f.packet().fileDelivery.status).toBe('unavailable');
  expect(() => f.review('accept')).toThrow('goal-workflow-required-files-not-verified');
  f.sessionSettings.matches.mockReturnValue(true);
  const sourceId = f.workflow.get(f.root.id).steps[0].childHandoffId;
  const sourceGrant = f.store.getNativeTextAuthorization(sourceId);
  f.store.revokeNativeTextAuthorization(sourceId, sourceGrant.authorizationId);
  const livePacket = f.packet();
  // Revoking the executor does not revoke the separate reviewer's current read grant.
  expect(livePacket.fileDelivery.status).toBe('present');
  expect(() => f.workflow.update({ handoffId: f.root.id, action: 'review', stepId: f.stepId, decision: 'accept',
    note: 'Owner cannot reuse a revoked source grant', attempt: livePacket.attempt, resultDigest: livePacket.resultDigest,
    checks: livePacket.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: 'Synthetic owner observation' })) }))
    .toThrow('goal-workflow-required-files-not-verified');
  const task = f.reviewTask();
  const authorization = f.store.getNativeTextAuthorization(task.id);
  f.store.revokeNativeTextAuthorization(task.id, authorization.authorizationId);
  expect(f.packet().fileDelivery.status).toBe('unavailable');
});

it('records Owner acceptance for the exact previewed files, including a registered ignored report', async () => {
  const report = '.work/dsh-workbench-test-evidence/run-accept/run.json';
  const summary = 'summary.txt';
  const f = await fixture({ files: [summary, report] });
  ensureDefaultOrganization(f.store);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd: f.workspace, windowsHide: true, timeout: 5000, stdio: 'ignore',
  });
  git('init', '-b', 'synthetic-delivery');
  fs.writeFileSync(path.join(f.workspace, '.gitignore'), '.work/\n');
  fs.writeFileSync(path.join(f.workspace, summary), 'version A\n');
  git('add', '.');
  git('-c', 'user.name=synthetic', '-c', 'user.email=synthetic@invalid.local', 'commit', '-m', 'synthetic delivery');
  const body = JSON.stringify({ evidence: 'synthetic', padding: 'x'.repeat(70 * 1024) });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const digest = hash(body);
  const absoluteReport = path.join(f.workspace, report);
  fs.mkdirSync(path.dirname(absoluteReport), { recursive: true });
  fs.writeFileSync(absoluteReport, body);

  const product = await createDesktopProduct({ store: f.store, stateDir: path.dirname(f.store.databasePath), nativeSessionSettings: f.sessionSettings });
  try {
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const peer = kind => new Service({ invocation: { peer: { principal: { kind } } } }, f.store, {}, product);
    const owner = peer('owner');
    const call = async (method, input) => (await owner.invokeProductAction({ method, args: [input] })).value;
    await f.issue();
    const source = f.workflow.get(f.root.id).steps[0].childHandoffId;
    await f.complete(source);
    const submitted = f.workflow.get(f.root.id).steps[0];
    const versions = { handoffId: f.root.id, stepId: f.stepId, attempt: 1, resultDigest: submitted.attempts[0].resultDigest };
    await call('updateGoalWorkflow', { ...versions, action: 'review', decision: 'accept', note: 'Synthetic Owner review',
      checks: [{ itemId: submitted.acceptanceItems[0].id, status: 'passed', evidence: 'Synthetic report registered', method: 'run',
        fileVersion: digest, runEvidence: { status: 'passed', environment: 'isolated fixture', reference: report, logDigest: digest } }] });
    expect((await peer('owner').getWorkspace()).pendingDeliveryAcceptances).toEqual([expect.objectContaining({
      handoffId: f.root.id, stepId: f.stepId, attempt: 1,
    })]);
    expect(peer('owner').getWorkspaceData({ bridge: true }).pendingDeliveryAcceptances).toBeUndefined();
    expect(peer('owner').getWorkspaceData({ bridge: true }).completedWorkflowDeliverySummaries).toBeUndefined();
    const rebind = async () => {
      const preview = await call('previewTaskWorkspaceBinding', { handoffId: source, workspaceRoot: f.workspace, declaredScope: [summary, report] });
      return call('bindTaskWorkspace', preview.input);
    };
    const preview = async (file) => call('inspectGoalWorkflowDeliveryFile', { ...versions, file });
    expect(await preview(summary)).toEqual({ status: 'unavailable', reason: 'workspace-binding-missing', file: null });
    expect(await preview(report)).toEqual({ status: 'unavailable', reason: 'workspace-binding-missing', file: null });
    expect(f.workflow.get(f.root.id).steps[0].attempts[0].deliveryAcceptance).toBeUndefined();
    await rebind();
    const readEvidence = async () => {
      const files = [];
      for (const file of [summary, report]) {
        const observation = await preview(file);
        expect(observation.file).toMatchObject({ path: file, status: 'verified' });
        files.push({ path: file, digest: observation.file.digest, revision: observation.version.revision });
      }
      return { revision: files[0].revision, files: files.map(({ path, digest }) => ({ path, digest })) };
    };
    const initialEvidence = await readEvidence();
    expect(initialEvidence.files[1].digest).toBe(digest);
    const accept = (fileEvidence, note = 'Synthetic Owner acceptance') => call('recordGoalWorkflowDeliveryAcceptance', { ...versions, fileEvidence, note });
    await expect(peer('agent').invokeProductAction({ method: 'recordGoalWorkflowDeliveryAcceptance', args: [{ ...versions, fileEvidence: initialEvidence }] }))
      .rejects.toThrow('owner-required');
    fs.writeFileSync(path.join(f.workspace, summary), 'version B\n');
    await expect(accept(initialEvidence)).rejects.toThrow('goal-workflow-delivery-file-version-changed');
    expect(f.workflow.get(f.root.id).steps[0].attempts[0].deliveryAcceptance).toBeUndefined();
    const changedEvidence = await readEvidence();
    await rebind();
    await expect(accept(changedEvidence)).rejects.toThrow('goal-workflow-delivery-file-version-changed');
    const newestEvidence = await readEvidence();
    expect(newestEvidence.revision).toBe(initialEvidence.revision + 1);
    fs.writeFileSync(absoluteReport, body.replace('synthetic', 'different'));
    expect((await preview(report)).file).toEqual({ path: report, status: 'unverified', reason: 'registered-test-evidence-digest-mismatch' });
    await expect(accept(newestEvidence)).rejects.toThrow('goal-workflow-delivery-file-version-changed');
    fs.writeFileSync(absoluteReport, body);
    const receipt = (await accept(newestEvidence)).steps[0].attempts[0].deliveryAcceptance;
    expect((await peer('owner').getWorkspace()).pendingDeliveryAcceptances).toEqual([]);
    const overview = (await owner.invokeProductAction({ method: 'getWorkspaceOverview', args: [] })).value;
    const scope = (await owner.invokeProductAction({ method: 'getWorkspaceDetail', args: [f.root.cardId] })).value;
    const receiptOverview = [{ handoffId: f.root.id, acceptedSteps: 1, totalSteps: 1, attempt: 1, acceptedAt: receipt.acceptedAt }];
    expect(overview.completedWorkflowDeliverySummaries).toEqual(receiptOverview);
    expect(scope.completedWorkflowDeliverySummaries).toEqual(receiptOverview);
    expect(receipt).toMatchObject({ resultDigest: versions.resultDigest, fileEvidence: newestEvidence });
    expect((await accept(newestEvidence)).steps[0].attempts[0].deliveryAcceptance).toEqual(receipt);
    await expect(accept(newestEvidence, 'Different note')).rejects.toThrow('goal-workflow-delivery-acceptance-already-recorded');
  } finally { await product.close(); }
}, 45_000);

it('previews Owner run reports after independent decisions without rebinding older rounds', async () => {
  const f = await fixture();
  const required = 'agent-preset.mjs';
  const firstReport = '.work/dsh-workbench-test-evidence/run-first1/run.json';
  const narrowerReport = '.work/dsh-workbench-test-evidence/run-narrow/run.json';
  const secondReport = '.work/dsh-workbench-test-evidence/run-second/run.json';
  ensureDefaultOrganization(f.store);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd: f.workspace, windowsHide: true, timeout: 5000, stdio: 'ignore',
  });
  git('init', '-b', 'synthetic-rework');
  fs.writeFileSync(path.join(f.workspace, '.gitignore'), '.work/\n');
  fs.writeFileSync(path.join(f.workspace, required), 'export const acceptsEmptySkills = false;');
  git('add', '.');
  git('-c', 'user.name=synthetic', '-c', 'user.email=synthetic@invalid.local', 'commit', '-m', 'Synthetic baseline');
  const product = await createDesktopProduct({ store: f.store, stateDir: path.dirname(f.store.databasePath), nativeSessionSettings: f.sessionSettings });
  try {
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, f.store, {}, product);
    const call = async (method, input) => (await owner.invokeProductAction({ method, args: [input] })).value;
    const submitRound = async (reference, runStatus) => {
      const report = path.join(f.workspace, reference);
      const fileVersion = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.workspace, encoding: 'utf8' }).trim();
      const requiredDigest = createHash('sha256').update(fs.readFileSync(path.join(f.workspace, required))).digest('hex');
      const body = JSON.stringify({ schemaVersion: 1, origin: 'dsh-workbench-test-launcher', verificationType: 'offline',
        exitCode: runStatus === 'passed' ? 0 : 1,
        source: { commit: fileVersion, dirty: false, finishedCommit: fileVersion, finishedDirty: false },
        groups: [{ label: 'synthetic run', status: runStatus, files: { [required]: requiredDigest } }] });
      const digest = createHash('sha256').update(body).digest('hex');
      fs.mkdirSync(path.dirname(report), { recursive: true });
      fs.writeFileSync(report, body);
      const source = f.workflow.get(f.root.id).steps[0].childHandoffId;
      await f.complete(source);
      const step = f.workflow.get(f.root.id).steps[0];
      const binding = await call('previewTaskWorkspaceBinding', { handoffId: source, workspaceRoot: f.workspace,
        declaredScope: [required, '.work/dsh-workbench-test-evidence'] });
      await call('bindTaskWorkspace', binding.input);
      const version = { handoffId: f.root.id, stepId: f.stepId, attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest };
      await call('updateGoalWorkflow', { ...version, action: 'review', decision: 'pending_verification', note: 'Awaiting independent review',
        checks: [{ itemId: step.acceptanceItems[0].id, status: 'pending_verification', evidence: 'Owner run report', method: 'run',
          fileVersion, runEvidence: { status: runStatus, environment: 'Isolated fixture', reference, logDigest: digest } }] });
      return { source, version, digest, fileVersion };
    };

    await f.issue();
    const first = await submitRound(firstReport, 'failed');
    const narrowerFile = path.join(f.workspace, narrowerReport);
    const narrowerRun = JSON.parse(fs.readFileSync(path.join(f.workspace, firstReport), 'utf8'));
    narrowerRun.groups[0].files = {};
    const narrowerBody = JSON.stringify(narrowerRun);
    const narrowerDigest = createHash('sha256').update(narrowerBody).digest('hex');
    fs.mkdirSync(path.dirname(narrowerFile), { recursive: true });
    fs.writeFileSync(narrowerFile, narrowerBody);
    const firstStep = f.workflow.get(f.root.id).steps[0];
    await call('updateGoalWorkflow', { ...first.version, action: 'review', decision: 'pending_verification',
      note: 'Later narrow run', checks: [{ itemId: firstStep.acceptanceItems[0].id, status: 'pending_verification',
        evidence: 'Narrow run does not cover the required file', method: 'run', fileVersion: first.fileVersion,
        runEvidence: { status: 'failed', environment: 'Isolated fixture', reference: narrowerReport, logDigest: narrowerDigest } }] });
    const returned = f.review('rework').steps[0].attempts[0].review;
    expect(returned.reviewTask.handoffId).toBe(f.reviewTask().id);
    expect(returned.history).toMatchObject([{ attempt: 1, resultDigest: first.version.resultDigest,
      checks: [{ runEvidence: { reference: firstReport, logDigest: first.digest } }] },
    { attempt: 1, resultDigest: first.version.resultDigest, checks: [{ runEvidence: { reference: narrowerReport, logDigest: narrowerDigest } }] }]);
    await f.complete(f.reviewTask().id);
    await f.issue();
    fs.writeFileSync(path.join(f.workspace, required), 'export const acceptsEmptySkills = true;');
    git('add', '--', required);
    git('-c', 'user.name=synthetic', '-c', 'user.email=synthetic@invalid.local', 'commit', '-m', 'Synthetic rework');
    const second = await submitRound(secondReport, 'passed');
    const accepted = f.review('accept').steps[0].attempts[1].review;
    expect(accepted.reviewTask.handoffId).not.toBe(returned.reviewTask.handoffId);
    expect(second.source).not.toBe(first.source);

    const inspect = (version, file, reportReference, logDigest) => call('inspectGoalWorkflowDeliveryFile',
      { ...version, file, ...(reportReference ? { reportReference, logDigest } : {}) });
    expect(await inspect(first.version, required, firstReport, first.digest)).toMatchObject({
      reason: null, file: { status: 'verified', digest: createHash('sha256').update('export const acceptsEmptySkills = false;').digest('hex'), change: 'historical' },
    });
    expect(await inspect(first.version, required, narrowerReport, narrowerDigest)).toMatchObject({ status: 'unavailable',
      file: { status: 'unverified', reason: 'historical-required-file-unverified' } });
    expect(await inspect(first.version, required, narrowerReport, first.digest)).toMatchObject({ status: 'changed', file: null });
    expect(await inspect(first.version, required, firstReport, '0'.repeat(64))).toMatchObject({ status: 'changed', file: null });
    expect(await inspect(first.version, required, secondReport, second.digest)).toMatchObject({ status: 'changed', file: null });
    expect(await call('inspectGoalWorkflowDeliveryFile', { ...first.version, file: firstReport, logDigest: first.digest }))
      .toMatchObject({ reason: null, file: { status: 'verified', digest: first.digest } });
    expect((await inspect(second.version, secondReport)).file).toMatchObject({ status: 'verified', digest: second.digest });
    expect(await inspect(second.version, required, secondReport, second.digest)).toMatchObject({ status: 'changed', file: null });
    const secondOriginal = 'export const acceptsEmptySkills = true;';
    const currentFile = await inspect(second.version, required);
    const receipt = await call('recordGoalWorkflowDeliveryAcceptance', { ...second.version,
      fileEvidence: { revision: currentFile.version.revision, files: [{ path: required, digest: currentFile.file.digest }] } });
    expect(receipt.steps[0].attempts[1].deliveryAcceptance.resultDigest).toBe(second.version.resultDigest);
    fs.writeFileSync(path.join(f.workspace, required), 'export const acceptsEmptySkills = null;');
    expect((await inspect(second.version, required)).file).toMatchObject({ preview: 'export const acceptsEmptySkills = null;' });
    expect(await inspect(second.version, required, secondReport, second.digest)).toMatchObject({
      status: 'verified', file: { preview: secondOriginal, digest: currentFile.file.digest, change: 'historical' },
    });
    expect(await inspect(second.version, required, firstReport, first.digest)).toMatchObject({ status: 'changed', file: null });
    expect(await inspect(second.version, secondReport, secondReport, second.digest)).toMatchObject({ status: 'changed', file: null });
    expect(await inspect(second.version, firstReport)).toMatchObject({ status: 'changed', file: null });
    expect(await inspect({ ...first.version, resultDigest: second.version.resultDigest }, firstReport)).toMatchObject({ status: 'changed', file: null });
    const acceptedWorkflow = f.workflow.get(f.root.id);
    const differentReceipt = structuredClone(acceptedWorkflow);
    differentReceipt.steps[0].attempts[1].deliveryAcceptance.fileEvidence.files[0].digest = '0'.repeat(64);
    const writeWorkflow = f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?');
    writeWorkflow.run(JSON.stringify(differentReceipt), f.root.id);
    expect(await inspect(second.version, required, secondReport, second.digest)).toEqual({
      status: 'unavailable', reason: 'accepted-original-file-digest-mismatch', file: null,
    });
    writeWorkflow.run(JSON.stringify(acceptedWorkflow), f.root.id);
    fs.writeFileSync(path.join(f.workspace, firstReport), '{"exitCode":0}');
    expect((await call('inspectGoalWorkflowDeliveryFile', { ...first.version, file: firstReport, logDigest: first.digest })).file)
      .toMatchObject({ status: 'unverified', reason: 'registered-test-evidence-digest-mismatch' });
    expect(await inspect(first.version, required, firstReport, first.digest)).toMatchObject({ status: 'unavailable',
      file: { status: 'unverified', reason: 'historical-required-file-unverified' } });
  } finally { await product.close(); }
}, 45_000);

it('rejects stale approval and source request identity rather than reusing an old artifact observation', async () => {
  const f = await fixture();
  const preview = await f.continuation.preview(f.root.id, f.assignments);
  const original = f.workflow.get(f.root.id);
  const changed = structuredClone(original);
  changed.steps[0].requiredFiles = ['different.mjs'];
  f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(JSON.stringify(changed), f.root.id);
  await expect(f.continuation.issue({ handoffId: f.root.id, ...f.assignments, expectedPreviewDigest: preview.previewDigest,
    expiresAt: Date.now() + 60_000, maxModelRequests: 4, maxDispatches: 2 })).rejects.toThrow('goal-workflow-continuation-preview-stale');
  expect(f.continuation.get(f.root.id)).toBeNull();
  f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(JSON.stringify(original), f.root.id);
  fs.writeFileSync(path.join(f.workspace, 'agent-preset.mjs'), 'synthetic fixture file');
  await f.issue();
  const sourceId = f.workflow.get(f.root.id).steps[0].childHandoffId;
  await f.complete(sourceId);
  expect(f.packet().fileDelivery.status).toBe('present');
  f.store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run(randomUUID(), sourceId);
  expect(f.packet().fileDelivery.status).toBe('unavailable');
  expect(() => f.review('accept')).toThrow('goal-workflow-required-files-not-verified');
});

it('keeps non-file tasks compatible without introducing filesystem inspection', async () => {
  const f = await fixture({ files: null, fileToolsEnabled: false });
  await f.issue();
  await f.complete(f.workflow.get(f.root.id).steps[0].childHandoffId);
  expect(f.packet()).not.toHaveProperty('fileDelivery');
  expect(f.packet()).not.toHaveProperty('requiredFiles');
  expect(f.review('accept').status).toBe('complete');
  expect(f.sessionSettings.matches).not.toHaveBeenCalled();
});
