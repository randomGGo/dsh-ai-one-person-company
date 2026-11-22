import { createRecoveredReviewRework, createRecoveredReviewReworkApproval, createRecoveredReviewReworkRevocation, createRecoveredReviewReworkStartValidation, createRecoveredReviewReworkReservation, createRecoveredReviewReworkActivationPreview } from '../src/host/recovered-review-rework.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService, goalWorkflowRequestIdFor } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { createDshNativeSessionSettings } from '../src/host/dsh-session-settings.mjs';
import { createWorkflowFileDeliveryInspector } from '../src/host/workflow-file-delivery.mjs';

const directories = [], stores = [], schedulers = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const scheduler of schedulers.splice(0)) { scheduler.close(); await scheduler.idle(); }
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  // SQLite fixtures are synchronous; yield once so long suites can flush Vitest worker RPC.
  await new Promise((resolve) => setImmediate(resolve));
});
const route = { provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } };

async function fixture() {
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
  const planned = workflow.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: [{ title: '提交合成文件', acceptance: '文件可读', requiredFiles: ['result.mjs'] }] });
  const stepId = planned.steps[0].id;
  const deps = {
    isOwnerAction: () => true, workspaceMatches: () => true, resolveRoute: async () => route,
    issueNativeAuthorization: vi.fn(async ({ handoff, grant, participant, goalWorkflowStage }) => {
      const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: participant.provider,
        model: participant.model, allowDshFileTools: true, goalWorkflowStage });
      return store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
        provider: participant.provider, model: participant.model, modelSelection: preview.modelSelection,
        expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: true }),
        expiresAt: grant.expiresAt, maxModelRequests: grant.maxModelRequests,
        allowArchiveExcerpts: false, allowDshFileTools: true,
        snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest, goalWorkflowStage });
    }),
    startHandoff: vi.fn(async (id) => {
      const task = store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
        .run(`synthetic-session-${id}`, task.request_id, id);
      store.db.prepare('UPDATE workbench_handoffs SET execution_prompt_intent_at=?, execution_prompt_intent_authorization_id=?, execution_prompt_intent_session_id=execution_session_id, execution_prompt_intent_request_id=execution_request_id WHERE id=?').run(new Date().toISOString(), store.getNativeTextAuthorization(id).authorizationId, id);
    }),
  };
  const continuation = createGoalWorkflowContinuation({ store, workflow, ...deps });
  const selection = { workspaceId: 'synthetic-workspace', workspacePath: workspace, workspaceCanonicalPath: fs.realpathSync.native(workspace),
    permissionPreset: 'workspace-write', presetSpec: { sandbox: 'workspace-write', approval: 'ask' } };
  const assigned = { assigneeAgentIds: { [stepId]: worker.id }, reviewerAgentIds: { [stepId]: reviewer.id }, fileTools: selection };
  const originalPreview = await continuation.preview(root.id, assigned);
  await continuation.issue({ handoffId: root.id, ...assigned, expectedPreviewDigest: originalPreview.previewDigest,
    expiresAt: Date.now() + 3_600_000, maxModelRequests: 16, maxDispatches: 2 });
  const childId = workflow.get(root.id).steps[0].childHandoffId;
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`)
    .run(JSON.stringify({ summary: '合成文件已提交', metrics: [] }), childId);
  await continuation.onTerminal(childId, { reliableTerminal: true });
  const oldReviewId = workflow.get(root.id).steps[0].reviewAssignment.handoffId;
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='failed' WHERE id=?`).run(oldReviewId);
  store.db.prepare(`INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'done',?)`).run(oldReviewId, new Date().toISOString());
  await continuation.onTerminal(oldReviewId, { reliableTerminal: true });
  const oldGrantId = continuation.get(root.id).grantId;
  store.db.prepare('UPDATE workbench_goal_workflow_continuations SET model_requests=9,max_dispatches=4 WHERE grant_id=?').run(oldGrantId);
  for (const [id, usage] of [[childId, 5], [oldReviewId, 4]]) {
    store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=? WHERE handoff_id=?').run(usage, id);
    store.revokeNativeTextAuthorization(id, store.getNativeTextAuthorization(id).authorizationId);
  }
  deps.startHandoff.mockClear(); deps.issueNativeAuthorization.mockClear();
  const recovery = continuation.failedReviewRecovery;
  const input = { handoffId: root.id, stepId };
  const f = { store, workflow, continuation, recovery, deps, input, root, stepId, childId, oldReviewId, oldGrantId, reviewer, workspace };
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

async function completedRework() {
  const f = await fixture(); const { approved } = await approval(f);
  await f.recovery.start({ recoveryId: approved.recoveryId });
  const step = f.workflow.get(f.root.id).steps[0];
  f.workflow.updateAsAgent({ handoffId: f.root.id, stepId: step.id, action: 'review', decision: 'rework',
    note: '合成明确返工', attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest,
    checks: step.acceptanceItems.map((item) => ({ itemId: item.id, status: 'rework', evidence: '合成缺口' })),
  }, approved.handoffId);
  f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
    .run(JSON.stringify({ summary: '合成返工审核完成', metrics: [] }), approved.handoffId);
  f.store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'done',?)").run(approved.handoffId, new Date().toISOString());
  await f.continuation.onTerminal(approved.handoffId, { reliableTerminal: true });
  f.store.revokeNativeTextAuthorization(approved.handoffId, f.store.getNativeTextAuthorization(approved.handoffId).authorizationId);
  f.previewService = createRecoveredReviewRework({ store: f.store, workflow: f.workflow, ...f.deps });
  return Object.assign(f, { approved });
}
describe('read-only recovered review rework evidence', () => {
  it('returns separate fresh role limits and stable evidence without any database writes or authorizations', async () => {
    const f = await completedRework();
    f.deps.issueNativeAuthorization.mockClear(); f.deps.startHandoff.mockClear();
    const before = f.store.db.prepare('SELECT total_changes() AS n').get().n;
    const result = await f.previewService.preview(f.input);
    expect(result).toMatchObject({ allowed: true, executorMaxAdditionalModelRequests: 4, reviewerMaxAdditionalModelRequests: 4,
      maxAdditionalDispatches: 2, requiresFreshOwnerApproval: true, usedModelRequests: 9, usedDispatches: 3 });
    expect(result.historicalReviewEvidence.review.decision).toBe('rework');
    expect(result.approvalFileBaseline.files).toHaveLength(1);
    expect(await f.previewService.preview(f.input)).toEqual(result);
    expect(Object.keys(f.previewService)).toEqual(['preview']);
    expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(before);
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled(); expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it.each(['incomplete', 'queue', 'grant', 'identity', 'file', 'agent', 'decision', 'inflight', 'worker', 'cancelled', 'review-session', 'source-result'])('rejects invalid %s evidence', async (change) => {
    const f = await completedRework();
    if (change === 'worker') await f.store.updateAgent({ id: f.store.getHandoff(f.childId).agentId, instructions: 'changed worker' });
    if (change === 'cancelled') await f.continuation.cancel(f.root.id);
    if (change === 'review-session') f.store.db.prepare("UPDATE workbench_handoffs SET execution_session_id='other-session' WHERE id=?").run(f.approved.handoffId);
    if (change === 'source-result') f.store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?').run(JSON.stringify({ summary: 'changed' }), f.childId);
    if (change === 'incomplete') f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=?").run(f.approved.handoffId);
    if (change === 'queue') f.store.db.prepare("UPDATE workbench_execution_queue SET state='queued' WHERE handoff_id=?").run(f.approved.handoffId);
    if (change === 'grant') f.store.db.prepare('UPDATE workbench_native_text_authorizations SET revoked_at=NULL WHERE handoff_id=?').run(f.approved.handoffId);
    if (change === 'identity') f.store.db.prepare("UPDATE workbench_handoffs SET execution_prompt_intent_request_id='different' WHERE id=?").run(f.approved.handoffId);
    if (change === 'file') fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed after historical review');
    if (change === 'agent') await f.store.updateAgent({ id: f.reviewer.id, instructions: 'changed context' });
    if (change === 'decision') {
      const row = f.store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(f.root.id);
      const plan = JSON.parse(row.workflow_json); plan.steps[0].review.decision = 'accept';
      f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(JSON.stringify(plan), f.root.id);
    }
    if (change === 'inflight') f.store.db.prepare("UPDATE workbench_goal_workflow_continuation_tasks SET status='running' WHERE handoff_id=?").run(f.childId);
    await expect(f.previewService.preview(f.input)).rejects.toThrow();
  });
  it('requires Owner, trusted workspace and unchanged route', async () => {
    const f = await completedRework();
    for (const override of [{ isOwnerAction: () => false }, { workspaceMatches: () => false }, { resolveRoute: async () => ({ ...route, model: 'different' }) }]) {
      const service = createRecoveredReviewRework({ store: f.store, workflow: f.workflow, ...f.deps, ...override });
      await expect(service.preview(f.input)).rejects.toThrow();
    }
  });
});

const receiptTable = 'workbench_recovered_review_rework_approvals';
function receiptCount(store) {
  return store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(receiptTable)
    ? store.db.prepare(`SELECT count(*) AS n FROM ${receiptTable}`).get().n : 0;
}
const approveOnly = (f, overrides = {}) => createRecoveredReviewReworkApproval({ store: f.store, workflow: f.workflow, ...f.deps, ...overrides });
async function approvalRequest(f) {
  const preview = await f.previewService.preview(f.input);
  return { ...f.input, requestId: randomUUID(), expectedPreviewDigest: preview.previewDigest,
    executorModelRequests: 3, reviewerModelRequests: 2, expiresAt: Date.now() + 60_000 };
}
function executionRows(store) {
  return Object.fromEntries(['workbench_handoffs','workbench_goal_workflow_continuations','workbench_goal_workflow_continuation_tasks',
    'workbench_native_text_authorizations','workbench_execution_queue','workbench_agent_session_records','workbench_agent_session_bindings'].map((name) => [name, store.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
}
describe('Owner rework approval-only receipts (no execution integration)', () => {
  it('persists explicit independent budgets without modifying any execution or authorization rows', async () => {
    const f = await completedRework(); const request = await approvalRequest(f);
    const before = executionRows(f.store); const service = approveOnly(f);
    f.deps.issueNativeAuthorization.mockClear(); f.deps.startHandoff.mockClear();
    expect(Object.keys(service)).toEqual(['approve']);
    const receipt = await service.approve(request);
    expect(receipt).toMatchObject({ status: 'approval-only', executable: false, notExecutable: true, expired: false,
      requiresSeparateStartValidation: true, expiresAt: request.expiresAt,
      additionalBudgets: { executorModelRequests: 3, reviewerModelRequests: 2, totalAdditionalModelRequests: 5, maxAdditionalDispatches: 2 } });
    expect(receipt.binding.usedModelRequests).toBe(9);
    expect(receipt.binding.usedDispatches).toBe(3);
    expect(receipt).not.toHaveProperty('grantId');
    expect(executionRows(f.store)).toEqual(before);
    await f.continuation.advance(f.root.id);
    await expect(f.continuation.resume(f.root.id)).rejects.toThrow('failed-review-recovery-explicit-start-required');
    await expect(f.recovery.start({ recoveryId: receipt.receiptId })).rejects.toThrow();
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled(); expect(f.deps.startHandoff).not.toHaveBeenCalled();
    expect(receiptCount(f.store)).toBe(1);
  });
  it('deduplicates concurrent identical requests and replays the same receipt across actual close/reopen', async () => {
    const f = await completedRework(); const request = await approvalRequest(f);
    const [first, second] = await Promise.all([approveOnly(f).approve(request), approveOnly(f).approve(request)]);
    expect(second).toEqual(first); expect(receiptCount(f.store)).toBe(1);
    await f.reopen();
    expect(await approveOnly(f).approve(request)).toEqual(first); expect(receiptCount(f.store)).toBe(1);
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled(); expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('keeps an expired replay historical and non-executable without extending it', async () => {
    const f = await completedRework(); const request = await approvalRequest(f);
    const first = await approveOnly(f).approve(request);
    const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt + 1);
    expect(await approveOnly(f).approve(request)).toMatchObject({ receiptId: first.receiptId, expiresAt: request.expiresAt, expired: true, executable: false });
    expect(receiptCount(f.store)).toBe(1);
    vi.spyOn(Date, 'now').mockReturnValue(now);
  });
  it('rejects changed budgets, expiry, request identity or preview under the same source parent', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); await approveOnly(f).approve(request);
    for (const patch of [{ executorModelRequests: 4 }, { reviewerModelRequests: 4 }, { expiresAt: request.expiresAt + 1 },
      { requestId: randomUUID() }, { expectedPreviewDigest: '0'.repeat(64) }]) {
      await expect(approveOnly(f).approve({ ...request, ...patch })).rejects.toThrow();
    }
    expect(receiptCount(f.store)).toBe(1);
  });
  it('rejects non-Owner and malformed, expired or oversized budgets without even creating a receipt table', async () => {
    const f = await completedRework(); const request = await approvalRequest(f);
    await expect(approveOnly(f, { isOwnerAction: () => false }).approve(request)).rejects.toThrow('owner-required');
    for (const patch of [{ executorModelRequests: 0 }, { executorModelRequests: 5 }, { reviewerModelRequests: 5 },
      { reviewerModelRequests: 1.5 }, { executorModelRequests: '3' }, { expiresAt: Date.now() - 1 },
      { expiresAt: Date.now() + 86_500_000 }, { expectedPreviewDigest: 'bad' }, { requestId: '' }]) {
      await expect(approveOnly(f).approve({ ...request, ...patch })).rejects.toThrow('bounds-invalid');
    }
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(receiptTable)).toBeUndefined();
  });
  it.each(['file', 'actor', 'root', 'route', 'owner'])('rejects %s changes while awaiting route resolution', async (change) => {
    const f = await completedRework(); const request = await approvalRequest(f);
    let release, entered, calls = 0, owner = true;
    const gate = new Promise((r) => { release = r; }); const pending = new Promise((r) => { entered = r; });
    const service = approveOnly(f, { isOwnerAction: () => owner, resolveRoute: async () => {
      calls += 1; if (calls === 1) { entered(); await gate; }
      return change === 'route' ? { ...route, model: 'changed-model' } : route;
    } });
    const operation = service.approve(request); await pending;
    if (change === 'file') fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed during await');
    if (change === 'actor') await f.store.updateAgent({ id: f.reviewer.id, instructions: 'changed during await' });
    if (change === 'root') await f.continuation.cancel(f.root.id);
    if (change === 'owner') owner = false;
    release(); await expect(operation).rejects.toThrow(); expect(receiptCount(f.store)).toBe(0);
  });
  it('detects a route change during the second asynchronous resolution round', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); let calls = 0;
    const service = approveOnly(f, { resolveRoute: async () => (++calls >= 3 ? { ...route, model: 'new-route' } : route) });
    await expect(service.approve(request)).rejects.toThrow(); expect(receiptCount(f.store)).toBe(0);
  });
  it('synchronously rechecks files inside the approval transaction', async () => {
    const f = await completedRework(); const request = await approvalRequest(f);
    const original = f.store.transaction.bind(f.store);
    vi.spyOn(f.store, 'transaction').mockImplementation((callback) => original(() => {
      fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed at transaction entry'); return callback();
    }));
    await expect(approveOnly(f).approve(request)).rejects.toThrow(); expect(receiptCount(f.store)).toBe(0);
  });
  it('rolls back receipt DDL and rows if persistence fails after evidence validation', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const before = executionRows(f.store);
    const original = f.store.db.prepare.bind(f.store.db);
    vi.spyOn(f.store.db, 'prepare').mockImplementation((sql) => {
      if (sql.startsWith(`INSERT INTO ${receiptTable}`)) throw new Error('synthetic-write-failure');
      return original(sql);
    });
    await expect(approveOnly(f).approve(request)).rejects.toThrow('synthetic-write-failure');
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(receiptTable)).toBeUndefined();
    expect(executionRows(f.store)).toEqual(before);
  });
  it('allows only one concurrent approval when two request identities compete for the same source parent', async () => {
    const f = await completedRework(); const request = await approvalRequest(f);
    const results = await Promise.allSettled([approveOnly(f).approve(request), approveOnly(f).approve({ ...request, requestId: randomUUID() })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(receiptCount(f.store)).toBe(1);
  });
  it('rechecks expiration inside the transaction and creates no expired approval', async () => {
    const f = await completedRework(); const request = await approvalRequest(f);
    const original = f.store.transaction.bind(f.store);
    vi.spyOn(f.store, 'transaction').mockImplementation((callback) => original(() => {
      vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt + 1); return callback();
    }));
    await expect(approveOnly(f).approve(request)).rejects.toThrow('bounds-invalid');
    expect(receiptCount(f.store)).toBe(0);
  });
  it('rechecks parent evidence inside the transaction and rolls back injected database drift', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const before = executionRows(f.store);
    const original = f.store.transaction.bind(f.store);
    vi.spyOn(f.store, 'transaction').mockImplementation((callback) => original(() => {
      f.store.db.prepare("UPDATE workbench_goal_workflow_continuations SET status='cancelled' WHERE grant_id=?").run(f.continuation.get(f.root.id).grantId);
      return callback();
    }));
    await expect(approveOnly(f).approve(request)).rejects.toThrow();
    expect(receiptCount(f.store)).toBe(0); expect(executionRows(f.store)).toEqual(before);
  });
  it('never exposes internal bypass fields and keeps preview construction free of receipt DDL', async () => {
    const f = await completedRework(); const request = await approvalRequest(f);
    approveOnly(f); await f.previewService.preview(f.input);
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(receiptTable)).toBeUndefined();
    fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed');
    await expect(approveOnly(f).approve({ ...request, skipValidation: true, binding: {}, routes: { executor: route, reviewer: route } })).rejects.toThrow();
    expect(receiptCount(f.store)).toBe(0);
  });
  it('enforces append-only storage against updates and deletes', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const first = await approveOnly(f).approve(request);
    expect(() => f.store.db.prepare(`UPDATE ${receiptTable} SET receipt_json='{}'`).run()).toThrow('append-only');
    expect(() => f.store.db.prepare(`DELETE FROM ${receiptTable}`).run()).toThrow('append-only');
    expect(() => f.store.db.prepare(`INSERT OR REPLACE INTO ${receiptTable} SELECT * FROM ${receiptTable}`).run()).toThrow('append-only');
    expect(await approveOnly(f).approve(request)).toEqual(first);
  });
});

const revocationTable = 'workbench_recovered_review_rework_revocations';
const revoker = (f, overrides = {}) => createRecoveredReviewReworkRevocation({ store: f.store, workflow: f.workflow, ...f.deps, ...overrides });
describe('non-executable rework receipt revocation and expiration', () => {
  it('appends one revocation and preserves original receipt bytes and all execution/grant records', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const original = await approveOnly(f).approve(request);
    // An unrelated synthetic historical receipt shares the same database and must remain untouched.
    const other = { ...original, receiptId: randomUUID(), requestId: randomUUID(), sourceParentGrantId: f.oldGrantId };
    const otherJson = JSON.stringify(other);
    f.store.db.prepare(`INSERT INTO ${receiptTable} (receipt_id,request_id,source_parent_grant_id,request_digest,receipt_json,receipt_digest,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(other.receiptId,other.requestId,other.sourceParentGrantId,'synthetic-unrelated',otherJson,createHash('sha256').update(otherJson).digest('hex'),other.createdAt);
    const receiptRows = f.store.db.prepare(`SELECT * FROM ${receiptTable}`).all(); const before = executionRows(f.store);
    f.deps.issueNativeAuthorization.mockClear(); f.deps.startHandoff.mockClear();
    const service = revoker(f); expect(Object.keys(service)).toEqual(['revoke']);
    const result = await service.revoke({ receiptId: original.receiptId });
    expect(result).toMatchObject({ receiptId: original.receiptId, status: 'revoked', historicalStatus: 'approval-only',
      revoked: true, expired: false, executable: false, notExecutable: true });
    expect(result.revokedAt).toBeTruthy();
    expect(f.store.db.prepare(`SELECT receipt_digest FROM ${revocationTable} WHERE receipt_id=?`).get(original.receiptId).receipt_digest)
      .toBe(receiptRows.find((row) => row.receipt_id === original.receiptId).receipt_digest);
    expect(f.store.db.prepare(`SELECT 1 FROM ${revocationTable} WHERE receipt_id=?`).get(other.receiptId)).toBeUndefined();
    expect(f.store.db.prepare(`SELECT * FROM ${receiptTable}`).all()).toEqual(receiptRows);
    expect(executionRows(f.store)).toEqual(before);
    expect(await approveOnly(f).approve(request)).toEqual(result);
    await f.continuation.advance(f.root.id);
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled(); expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('deduplicates repeated/concurrent revoke and preserves revocation across actual Store reopen', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const [first, second] = await Promise.all([revoker(f).revoke({ receiptId: receipt.receiptId, reason: '首次撤销理由' }), revoker(f).revoke({ receiptId: receipt.receiptId, reason: '不得覆盖首次理由' })]);
    expect(first.revocationReason).toBe('首次撤销理由');
    expect(second).toEqual(first);
    expect(f.store.db.prepare(`SELECT count(*) AS n FROM ${revocationTable}`).get().n).toBe(1);
    await f.reopen();
    expect(await revoker(f).revoke({ receiptId: receipt.receiptId })).toEqual(first);
    expect(await approveOnly(f).approve(request)).toEqual(first);
    expect(f.store.db.prepare(`SELECT count(*) AS n FROM ${revocationTable}`).get().n).toBe(1);
  });
  it('prioritizes revocation over expiration without changing the original expiry or renewing approval', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt + 1);
    expect(await approveOnly(f).approve(request)).toMatchObject({ status: 'expired', expired: true, revoked: false, executable: false });
    const result = await revoker(f).revoke({ receiptId: receipt.receiptId });
    expect(result).toMatchObject({ status: 'revoked', expired: true, revoked: true, expiresAt: request.expiresAt, executable: false });
    expect(await approveOnly(f).approve(request)).toEqual(result); expect(receiptCount(f.store)).toBe(1);
  });
  it('rejects non-Owner, unknown receipt, and other authorization identifiers without creating revocation schema', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    await expect(revoker(f, { isOwnerAction: () => false }).revoke({ receiptId: receipt.receiptId })).rejects.toThrow('owner-required');
    const before = executionRows(f.store);
    for (const receiptId of [randomUUID(), f.approved.recoveryId, f.store.getNativeTextAuthorization(f.approved.handoffId).authorizationId, f.continuation.get(f.root.id).grantId]) {
      await expect(revoker(f).revoke({ receiptId })).rejects.toThrow('receipt-not-found');
    }
    for (const reason of ['', ' ', 3, 'x'.repeat(501), 'bad\nreason']) await expect(revoker(f).revoke({ receiptId: receipt.receiptId, reason })).rejects.toThrow('reason-invalid');
    for (const receiptId of ['', null, 3, 'x'.repeat(129)]) await expect(revoker(f).revoke({ receiptId })).rejects.toThrow('receipt-invalid');
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(revocationTable)).toBeUndefined();
    expect(executionRows(f.store)).toEqual(before);
  });
  it('rejects an inconsistent receipt digest before creating any revocation history', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const original = f.store.db.prepare.bind(f.store.db);
    vi.spyOn(f.store.db, 'prepare').mockImplementation((sql) => {
      const statement = original(sql);
      if (sql === `SELECT * FROM ${receiptTable} WHERE receipt_id=?`) return { get: (...args) => ({ ...statement.get(...args), receipt_digest: 'tampered' }) };
      return statement;
    });
    await expect(revoker(f).revoke({ receiptId: receipt.receiptId })).rejects.toThrow('evidence-invalid');
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(revocationTable)).toBeUndefined();
  });
  it('requires Owner again inside the transaction', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    let owner = true; const original = f.store.transaction.bind(f.store);
    vi.spyOn(f.store, 'transaction').mockImplementation((fn) => original(() => { owner = false; return fn(); }));
    await expect(revoker(f, { isOwnerAction: () => owner }).revoke({ receiptId: receipt.receiptId })).rejects.toThrow('owner-required');
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(revocationTable)).toBeUndefined();
  });
  it('keeps revocations append-only and rolls back failed persistence', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const original = f.store.db.prepare.bind(f.store.db);
    const spy = vi.spyOn(f.store.db, 'prepare').mockImplementation((sql) => {
      if (sql.startsWith(`INSERT INTO ${revocationTable}`)) throw new Error('synthetic-revocation-write-failure');
      return original(sql);
    });
    await expect(revoker(f).revoke({ receiptId: receipt.receiptId })).rejects.toThrow('synthetic-revocation-write-failure');
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(revocationTable)).toBeUndefined();
    spy.mockRestore();
    const result = await revoker(f).revoke({ receiptId: receipt.receiptId });
    expect(() => f.store.db.prepare(`UPDATE ${revocationTable} SET revoked_at='changed'`).run()).toThrow('append-only');
    expect(() => f.store.db.prepare(`DELETE FROM ${revocationTable}`).run()).toThrow('append-only');
    expect(() => f.store.db.prepare(`INSERT OR REPLACE INTO ${revocationTable} SELECT * FROM ${revocationTable}`).run()).toThrow('append-only');
    expect(await revoker(f).revoke({ receiptId: receipt.receiptId })).toEqual(result);
  });
});

const validator = (f, overrides = {}) => createRecoveredReviewReworkStartValidation({ store: f.store, workflow: f.workflow, ...f.deps, ...overrides });
describe('read-only pre-start validation (no atomic consumption)', () => {
  it('validates the exact target next attempt and stored role budgets without writing or consuming anything', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const before = executionRows(f.store); const approvals = f.store.db.prepare(`SELECT * FROM ${receiptTable}`).all();
    const schema = f.store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
    const changes = f.store.db.prepare('SELECT total_changes() AS n').get().n;
    f.deps.issueNativeAuthorization.mockClear(); f.deps.startHandoff.mockClear();
    const service = validator(f); expect(Object.keys(service)).toEqual(['validateApprovedReworkForStart']);
    const result = await service.validateApprovedReworkForStart({ receiptId: receipt.receiptId, targetAttempt: 999, executorModelRequests: 500 });
    expect(result).toMatchObject({ sourceReceiptId: receipt.receiptId, status: 'validated_not_started', executable: false,
      notExecutable: true, requiresAtomicStartClaim: true,
      target: { rootHandoffId: f.root.id, stepId: f.stepId, sourceAttempt: 1, targetAttempt: 2 },
      additionalBudgets: { executorModelRequests: 3, reviewerModelRequests: 2, totalAdditionalModelRequests: 5, maxAdditionalDispatches: 2 } });
    await service.validateApprovedReworkForStart({ receiptId: receipt.receiptId });
    expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(changes);
    expect(f.store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all()).toEqual(schema);
    expect(f.store.db.prepare(`SELECT * FROM ${receiptTable}`).all()).toEqual(approvals);
    expect(executionRows(f.store)).toEqual(before);
    await expect(f.recovery.start({ recoveryId: result.validationDigest })).rejects.toThrow();
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled(); expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it('revalidates after close/reopen without persisting a reservation or creating any work', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    await validator(f).validateApprovedReworkForStart({ receiptId: receipt.receiptId });
    await f.reopen();
    const result = await validator(f).validateApprovedReworkForStart({ receiptId: receipt.receiptId });
    expect(result).toMatchObject({ executable: false, target: { targetAttempt: 2 } });
    expect(f.deps.issueNativeAuthorization).not.toHaveBeenCalled(); expect(f.deps.startHandoff).not.toHaveBeenCalled();
  });
  it.each(['revoked', 'expired', 'cancelled', 'file', 'context', 'source'])('rejects %s approval or source state', async (change) => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    if (change === 'revoked') await revoker(f).revoke({ receiptId: receipt.receiptId });
    if (change === 'expired') vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt + 1);
    if (change === 'cancelled') await f.continuation.cancel(f.root.id);
    if (change === 'file') fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'new file content');
    if (change === 'context') await f.store.updateAgent({ id: f.reviewer.id, instructions: 'new instructions' });
    if (change === 'source') f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='interrupted' WHERE id=?").run(f.childId);
    const changes = f.store.db.prepare('SELECT total_changes() AS n').get().n;
    await expect(validator(f).validateApprovedReworkForStart({ receiptId: receipt.receiptId })).rejects.toThrow();
    expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(changes);
  });
  it.each(['revoked', 'expired', 'file', 'route', 'owner'])('rejects %s drift while route resolution is awaiting', async (change) => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    let release, entered, calls = 0, owner = true;
    const gate = new Promise((r) => { release = r; }); const pending = new Promise((r) => { entered = r; });
    const service = validator(f, { isOwnerAction: () => owner, resolveRoute: async () => {
      calls += 1; if (calls === 3) { entered(); await gate; }
      return change === 'route' && calls >= 3 ? { ...route, model: 'different' } : route;
    } });
    const operation = service.validateApprovedReworkForStart({ receiptId: receipt.receiptId }); await pending;
    if (change === 'revoked') await revoker(f).revoke({ receiptId: receipt.receiptId });
    if (change === 'expired') vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt + 1);
    if (change === 'file') fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed while awaiting');
    if (change === 'owner') owner = false;
    release(); await expect(operation).rejects.toThrow();
  });
  it('does not make a successful result reusable after subsequent revocation', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    expect(await validator(f).validateApprovedReworkForStart({ receiptId: receipt.receiptId })).toMatchObject({ executable: false });
    await revoker(f).revoke({ receiptId: receipt.receiptId });
    await expect(validator(f).validateApprovedReworkForStart({ receiptId: receipt.receiptId })).rejects.toThrow('approval-inactive');
    expect(await approveOnly(f).approve(request)).toMatchObject({ status: 'revoked', executable: false });
  });
  it('rejects non-Owner and unknown identifiers without writing any schema', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const changes = f.store.db.prepare('SELECT total_changes() AS n').get().n;
    await expect(validator(f, { isOwnerAction: () => false }).validateApprovedReworkForStart({ receiptId: receipt.receiptId })).rejects.toThrow('owner-required');
    for (const receiptId of [randomUUID(), f.approved.recoveryId]) await expect(validator(f).validateApprovedReworkForStart({ receiptId })).rejects.toThrow('receipt-not-found');
    expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(changes);
  });
  it('rejects expiry reached during the final synchronous evidence read', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    let reads = 0;
    const service = validator(f, { workspaceMatches: () => {
      reads += 1; if (reads === 2) vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt + 1); return true;
    } });
    await expect(service.validateApprovedReworkForStart({ receiptId: receipt.receiptId })).rejects.toThrow('approval-inactive');
  });
  it('checks revocation again synchronously within its final read transaction', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const original = f.store.transaction.bind(f.store); let entered = false;
    // Add a real revocation just before the validation transaction obtains its database lock.
    vi.spyOn(f.store, 'transaction').mockImplementation((fn) => {
      if (!entered) { entered = true; void revoker(f).revoke({ receiptId: receipt.receiptId }); }
      return original(fn);
    });
    await expect(validator(f).validateApprovedReworkForStart({ receiptId: receipt.receiptId })).rejects.toThrow('approval-inactive');
  });
});

const scopeTable = 'workbench_recovered_review_rework_scopes';
const reserver = (f, overrides = {}) => createRecoveredReviewReworkReservation({ store: f.store, workflow: f.workflow, ...f.deps, ...overrides });
describe('atomic approved rework scope and real pending handoff (never executable)', () => {
  it('reserves a real next attempt atomically while leaving old parents/tasks/grants/counters unchanged', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const before = executionRows(f.store), oldStep = f.workflow.get(f.root.id).steps[0];
    const result = await reserver(f).reserveApprovedRework({ receiptId: receipt.receiptId });
    expect(result).toMatchObject({ status: 'reserved_not_activated', executable: false, requiresSeparateActivation: true,
      target: { stepId: f.stepId, sourceAttempt: 1, targetAttempt: 2 }, additionalBudgets: receipt.additionalBudgets });
    const step = f.workflow.get(f.root.id).steps[0];
    expect(step).toMatchObject({ status: 'dispatched', attempt: 2, childHandoffId: result.handoffId });
    expect(step.attempts[0]).toEqual(oldStep.attempts[0]);
    expect(f.store.getHandoff(result.handoffId).execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null, queue: null });
    expect(f.store.getNativeTextAuthorization(result.handoffId)).toBeNull();
    const after = executionRows(f.store);
    expect(after.workbench_handoffs).toHaveLength(before.workbench_handoffs.length + 1);
    for (const name of Object.keys(before).filter((name) => name !== 'workbench_handoffs')) expect(after[name]).toEqual(before[name]);
    expect(after.workbench_handoffs.filter((row) => row.id !== result.handoffId)).toEqual(before.workbench_handoffs);
    expect(f.store.db.prepare(`SELECT count(*) AS n FROM ${scopeTable}`).get().n).toBe(1);
    await f.continuation.advance(f.root.id);
    await expect(f.continuation.resume(f.root.id)).rejects.toThrow();
    expect(() => f.store.queueHandoffExecution(result.handoffId)).toThrow('reservation-not-executable');
    expect(() => f.store.previewNativeTextAuthorization({ handoffId: result.handoffId, provider: route.provider, model: route.model })).toThrow('reservation-not-executable');
  });
  it('deduplicates simultaneous reserve and close/reopen without another handoff or scope', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const [a,b] = await Promise.all([reserver(f).reserveApprovedRework({ receiptId: receipt.receiptId }), reserver(f).reserveApprovedRework({ receiptId: receipt.receiptId })]);
    expect(a).toEqual(b); const before = executionRows(f.store);
    await f.reopen();
    expect(await reserver(f).reserveApprovedRework({ receiptId: receipt.receiptId })).toEqual(a);
    expect(executionRows(f.store)).toEqual(before);
    expect(f.store.db.prepare(`SELECT count(*) AS n FROM ${scopeTable}`).get().n).toBe(1);
  });
  it('keeps an expired reservation historical without releasing its unique claim or creating another child', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const result = await reserver(f).reserveApprovedRework({receiptId:receipt.receiptId}); const before=executionRows(f.store);
    vi.spyOn(Date,'now').mockReturnValue(request.expiresAt+1);
    expect(await reserver(f).reserveApprovedRework({receiptId:receipt.receiptId})).toMatchObject({status:'expired',handoffId:result.handoffId,executable:false});
    expect(executionRows(f.store)).toEqual(before); expect(f.store.db.prepare(`SELECT count(*) AS n FROM ${scopeTable}`).get().n).toBe(1);
    expect(() => f.store.queueHandoffExecution(result.handoffId)).toThrow('reservation-not-executable');
  });
  it('revokes the exact pending reserved child while preserving the claim and old parent/grants', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const result = await reserver(f).reserveApprovedRework({ receiptId: receipt.receiptId });
    const before = executionRows(f.store), claim = f.store.db.prepare(`SELECT * FROM ${scopeTable}`).all();
    await revoker(f).revoke({ receiptId: receipt.receiptId });
    expect(f.store.getHandoff(result.handoffId).execution).toMatchObject({ status: 'cancelled', sessionId: null, requestId: null });
    expect(await reserver(f).reserveApprovedRework({ receiptId: receipt.receiptId })).toMatchObject({ status: 'cancelled', handoffId: result.handoffId });
    expect(f.store.db.prepare(`SELECT * FROM ${scopeTable}`).all()).toEqual(claim);
    const after = executionRows(f.store);
    for (const name of Object.keys(before).filter((name) => name !== 'workbench_execution_queue')) expect(after[name]).toEqual(before[name]);
    expect(() => f.store.queueHandoffExecution(result.handoffId)).toThrow('reservation-not-executable');
  });
  it.each(['revoked', 'expired', 'file', 'context', 'owner'])('rejects %s before reservation without creating a handoff or scope', async (change) => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    if (change === 'revoked') await revoker(f).revoke({ receiptId: receipt.receiptId });
    if (change === 'expired') vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt + 1);
    if (change === 'file') fs.writeFileSync(path.join(f.workspace, 'result.mjs'), 'changed');
    if (change === 'context') await f.store.updateAgent({ id: f.reviewer.id, instructions: 'changed' });
    const before = executionRows(f.store);
    await expect(reserver(f, change === 'owner' ? { isOwnerAction: () => false } : {}).reserveApprovedRework({ receiptId: receipt.receiptId })).rejects.toThrow();
    expect(executionRows(f.store)).toEqual(before);
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(scopeTable)).toBeUndefined();
  });
  it('rejects a receipt revoked while awaiting route without leaving a child', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    let release, entered, calls=0; const gate = new Promise((r) => { release=r; }); const pending = new Promise((r) => { entered=r; });
    const service = reserver(f, { resolveRoute: async () => { if (++calls === 3) { entered(); await gate; } return route; } });
    const op = service.reserveApprovedRework({ receiptId: receipt.receiptId }); await pending;
    await revoker(f).revoke({ receiptId: receipt.receiptId }); const before = executionRows(f.store);
    release(); await expect(op).rejects.toThrow('approval-inactive'); expect(executionRows(f.store)).toEqual(before);
  });
  it('rolls back the inserted child, scope DDL and workflow when scope persistence fails', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const before = executionRows(f.store), plan = f.workflow.get(f.root.id); const original=f.store.db.prepare.bind(f.store.db);
    vi.spyOn(f.store.db,'prepare').mockImplementation((sql) => { if (sql.startsWith(`INSERT INTO ${scopeTable}`)) throw new Error('synthetic-scope-failure'); return original(sql); });
    await expect(reserver(f).reserveApprovedRework({ receiptId: receipt.receiptId })).rejects.toThrow('synthetic-scope-failure');
    expect(executionRows(f.store)).toEqual(before); expect(f.workflow.get(f.root.id)).toEqual(plan);
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(scopeTable)).toBeUndefined();
  });
  it('rolls back the child and persisted scope if workflow saving fails after the scope insert', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const before = executionRows(f.store), plan=f.workflow.get(f.root.id), original=f.store.db.prepare.bind(f.store.db); let sawScope = false;
    vi.spyOn(f.store.db,'prepare').mockImplementation((sql) => {
      if (sql.startsWith('INSERT INTO workbench_goal_workflows')) {
        sawScope=Boolean(original(`SELECT 1 FROM ${scopeTable} WHERE receipt_id=?`).get(receipt.receiptId));
        throw new Error('synthetic-workflow-save-failure');
      }
      return original(sql);
    });
    await expect(reserver(f).reserveApprovedRework({receiptId:receipt.receiptId})).rejects.toThrow('synthetic-workflow-save-failure');
    expect(sawScope).toBe(true); expect(executionRows(f.store)).toEqual(before); expect(f.workflow.get(f.root.id)).toEqual(plan);
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(scopeTable)).toBeUndefined();
  });
  it.each(['owner','file','parent'])('rejects %s changes inside createHandoff transaction and rolls back its child', async (change) => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const before=executionRows(f.store), original=f.store.createHandoff.bind(f.store); let owner=true;
    vi.spyOn(f.store,'createHandoff').mockImplementation((input,callback) => original(input,(child) => {
      if(change==='owner') owner=false;
      if(change==='file') fs.writeFileSync(path.join(f.workspace,'result.mjs'),'changed after child insert');
      if(change==='parent') f.store.db.prepare("UPDATE workbench_goal_workflow_continuations SET status='cancelled' WHERE grant_id=?").run(receipt.sourceParentGrantId);
      return callback(child);
    }));
    await expect(reserver(f,{isOwnerAction:()=>owner}).reserveApprovedRework({receiptId:receipt.receiptId})).rejects.toThrow();
    expect(executionRows(f.store)).toEqual(before); expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(scopeTable)).toBeUndefined();
  });
  it('rejects another Store connection winning the request between precheck and BEGIN without adopting its handoff', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const other = new WorkbenchStore(path.dirname(f.store.databasePath)); stores.push(other);
    const plan = f.workflow.get(f.root.id), before = executionRows(f.store), original = f.store.createHandoff.bind(f.store);
    let foreign;
    vi.spyOn(f.store,'createHandoff').mockImplementation((input, callback, options) => {
      // The workflow's outside-transaction SELECT has already found no task. A separate
      // database connection now commits exactly the same request/signature before our BEGIN.
      foreign = other.createHandoff(input);
      return original(input,callback,options);
    });
    await expect(reserver(f).reserveApprovedRework({receiptId:receipt.receiptId})).rejects.toThrow('handoff-request-already-exists');
    expect(foreign).toBeTruthy(); expect(f.store.getHandoff(foreign.id)).toEqual(foreign);
    expect(f.workflow.get(f.root.id)).toEqual(plan);
    const after=executionRows(f.store);
    expect(after.workbench_handoffs.filter((row)=>row.id!==foreign.id)).toEqual(before.workbench_handoffs);
    for(const name of Object.keys(before).filter((name)=>name!=='workbench_handoffs')) expect(after[name]).toEqual(before[name]);
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(scopeTable)).toBeUndefined();
  });
  it('preserves legacy createHandoff replay while new-only rejects before signature or callback processing', async () => {
    const f = await completedRework();
    const input = {requestId:randomUUID(),goal:'synthetic compatibility task',cardId:f.root.cardId,agentId:f.store.getHandoff(f.childId).agentId};
    const created=f.store.createHandoff(input,null,{requireNew:true}); const callback=vi.fn();
    expect(f.store.createHandoff(input,callback).id).toBe(created.id); expect(callback).toHaveBeenCalledTimes(1); callback.mockClear();
    expect(() => f.store.createHandoff(input,callback,{requireNew:true})).toThrow('handoff-request-already-exists');
    expect(() => f.store.createHandoff({...input,goal:'different signature'},callback,{requireNew:true})).toThrow('handoff-request-already-exists');
    expect(() => f.store.createHandoff(input,callback,{requireNew:'true'})).toThrow('invalid-handoff-require-new');
    expect(callback).not.toHaveBeenCalled(); expect(f.store.getHandoff(created.id)).toEqual(created);
  });
  it('refuses an occupied deterministic task request without adopting it or creating a scope', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    f.store.createHandoff({ requestId: goalWorkflowRequestIdFor(f.root.id,f.stepId,2), goal: 'unrelated occupied request', cardId:f.root.cardId,agentId:f.store.getHandoff(f.childId).agentId });
    const before = executionRows(f.store);
    await expect(reserver(f).reserveApprovedRework({ receiptId:receipt.receiptId })).rejects.toThrow('request-occupied');
    expect(executionRows(f.store)).toEqual(before);
  });
  it('rejects an inconsistent scope digest before cancelling any reserved handoff', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    await reserver(f).reserveApprovedRework({receiptId:receipt.receiptId}); const before=executionRows(f.store), original=f.store.db.prepare.bind(f.store.db);
    vi.spyOn(f.store.db,'prepare').mockImplementation((sql) => {
      const statement=original(sql);
      if(sql===`SELECT * FROM ${scopeTable} WHERE receipt_id=?`) return { get:(...args)=>({...statement.get(...args),scope_digest:'tampered'}) };
      return statement;
    });
    await expect(revoker(f).revoke({receiptId:receipt.receiptId})).rejects.toThrow('evidence-invalid');
    expect(executionRows(f.store)).toEqual(before); expect(await approveOnly(f).approve(request)).toMatchObject({revoked:false});
  });
  it('keeps the scope append-only and rejects unsafe cancellation state without touching unrelated authorizations', async () => {
    const f = await completedRework(); const request = await approvalRequest(f); const receipt = await approveOnly(f).approve(request);
    const result = await reserver(f).reserveApprovedRework({ receiptId:receipt.receiptId });
    expect(() => f.store.db.prepare(`DELETE FROM ${scopeTable}`).run()).toThrow('append-only');
    expect(() => f.store.db.prepare(`UPDATE ${scopeTable} SET scope_json='{}'`).run()).toThrow('append-only');
    expect(() => f.store.db.prepare(`INSERT OR REPLACE INTO ${scopeTable} SELECT * FROM ${scopeTable}`).run()).toThrow('append-only');
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id='unsafe' WHERE id=?").run(result.handoffId);
    const before=executionRows(f.store);
    await expect(revoker(f).revoke({ receiptId:receipt.receiptId })).rejects.toThrow('cancel-state-unsafe');
    expect(executionRows(f.store)).toEqual(before);
    expect(await approveOnly(f).approve(request)).toMatchObject({ revoked:false });
  });
});

const activationPreview = (f, overrides={}) => createRecoveredReviewReworkActivationPreview({store:f.store,workflow:f.workflow,...f.deps,...overrides});
async function reservedFixture() {
  const f=await completedRework(); const request=await approvalRequest(f); const receipt=await approveOnly(f).approve(request);
  const reservation=await reserver(f).reserveApprovedRework({receiptId:receipt.receiptId});
  return Object.assign(f,{request,receipt,reservation});
}
describe('scope-specific read-only activation preview',()=>{
  it('validates history plus the real pending next attempt without granting activation or writing rows',async()=>{
    const f=await reservedFixture(); const before=executionRows(f.store), schema=f.store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
    const changes=f.store.db.prepare('SELECT total_changes() AS n').get().n;
    const service=activationPreview(f); expect(Object.keys(service)).toEqual(['previewReservedReworkActivation']);
    const result=await service.previewReservedReworkActivation({receiptId:f.receipt.receiptId});
    expect(result).toMatchObject({status:'activation_preview_only',executable:false,requiresOwnerActivation:true,requiresAtomicActivation:true,
      handoffId:f.reservation.handoffId,target:{sourceAttempt:1,targetAttempt:2},additionalBudgets:f.receipt.additionalBudgets});
    expect(result.pendingSnapshotDigest).toMatch(/^[a-f0-9]{64}$/); expect(result.pendingRowDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(await service.previewReservedReworkActivation({receiptId:f.receipt.receiptId})).toEqual(result);
    expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(changes);
    expect(executionRows(f.store)).toEqual(before); expect(f.store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all()).toEqual(schema);
    expect(()=>f.store.queueHandoffExecution(result.handoffId)).toThrow('reservation-not-executable');
    await expect(validator(f).validateApprovedReworkForStart({receiptId:f.receipt.receiptId})).rejects.toThrow();
  });
  it('remains valid across actual Store reopen but never opens the permanent execution gate',async()=>{
    const f=await reservedFixture(); const first=await activationPreview(f).previewReservedReworkActivation({receiptId:f.receipt.receiptId});
    await f.reopen();
    expect(await activationPreview(f).previewReservedReworkActivation({receiptId:f.receipt.receiptId})).toEqual(first);
    expect(()=>f.store.queueHandoffExecution(f.reservation.handoffId)).toThrow('reservation-not-executable');
  });
  it.each(['source','review-execution','review-task','review-native','review-snapshot','history','pending-context','pending-card','pending-goal','pending-request','pending-state','parent','file','context','revoked','expired'])('rejects changed %s evidence',async(change)=>{
    const f=await reservedFixture();
    if(change==='source') f.store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?').run(JSON.stringify({summary:'changed'}),f.childId);
    if(change==='review-execution') f.store.db.prepare("UPDATE workbench_handoffs SET execution_session_id='other' WHERE id=?").run(f.approved.handoffId);
    if(change==='review-snapshot') { const review=f.store.getHandoff(f.approved.handoffId); f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify({...review.snapshot,goal:'tampered historical reviewer'}),review.id); }
    if(change==='review-task') f.store.db.prepare("UPDATE workbench_goal_workflow_continuation_tasks SET status='running' WHERE handoff_id=?").run(f.approved.handoffId);
    if(change==='review-native') f.store.db.prepare('UPDATE workbench_native_text_authorizations SET revoked_at=NULL WHERE handoff_id=?').run(f.approved.handoffId);
    if(change==='history') {
      const row=f.store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(f.root.id), plan=JSON.parse(row.workflow_json);
      plan.steps[0].attempts[0].review.note='changed historical review';
      f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(JSON.stringify(plan),f.root.id);
    }
    if(change==='pending-context'||change==='pending-card') {
      const pending=f.store.getHandoff(f.reservation.handoffId), snapshot=structuredClone(pending.snapshot);
      if(change==='pending-context') snapshot.agent.name='different captured worker'; else snapshot.card.projectName='different project';
      f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify(snapshot),pending.id);
    }
    if(change==='pending-goal') f.store.db.prepare("UPDATE workbench_handoffs SET goal='different goal' WHERE id=?").run(f.reservation.handoffId);
    if(change==='pending-request') f.store.db.prepare('UPDATE workbench_handoffs SET request_id=? WHERE id=?').run(randomUUID(),f.reservation.handoffId);
    if(change==='pending-state') f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=?").run(f.reservation.handoffId);
    if(change==='parent') await f.continuation.cancel(f.root.id);
    if(change==='file') fs.writeFileSync(path.join(f.workspace,'result.mjs'),'changed file');
    if(change==='context') await f.store.updateAgent({id:f.reviewer.id,instructions:'changed reviewer'});
    if(change==='revoked') await revoker(f).revoke({receiptId:f.receipt.receiptId});
    if(change==='expired') vi.spyOn(Date,'now').mockReturnValue(f.request.expiresAt+1);
    const changes=f.store.db.prepare('SELECT total_changes() AS n').get().n;
    await expect(activationPreview(f).previewReservedReworkActivation({receiptId:f.receipt.receiptId})).rejects.toThrow();
    expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(changes);
  });
  it.each(['revoke','file','context','route','owner','expiry'])('rejects %s drift across asynchronous route observations',async(change)=>{
    const f=await reservedFixture(); let release,entered,calls=0,owner=true;
    const gate=new Promise((r)=>{release=r;}); const pending=new Promise((r)=>{entered=r;});
    const service=activationPreview(f,{isOwnerAction:()=>owner,resolveRoute:async()=>{
      if(++calls===3){entered();await gate;} return change==='route'&&calls>=3?{...route,model:'drifted'}:route;
    }});
    const operation=service.previewReservedReworkActivation({receiptId:f.receipt.receiptId}); await pending;
    if(change==='revoke') await revoker(f).revoke({receiptId:f.receipt.receiptId});
    if(change==='file') fs.writeFileSync(path.join(f.workspace,'result.mjs'),'changed during route await');
    if(change==='context') await f.store.updateAgent({id:f.reviewer.id,instructions:'drift'});
    if(change==='owner') owner=false;
    if(change==='expiry') vi.spyOn(Date,'now').mockReturnValue(f.request.expiresAt+1);
    release(); await expect(operation).rejects.toThrow();
  });
  it('requires Owner, a reservation, trusted workspace and matching routes',async()=>{
    const f=await reservedFixture();
    for(const override of [{isOwnerAction:()=>false},{workspaceMatches:()=>false},{resolveRoute:async()=>({...route,model:'wrong'})}]) {
      await expect(activationPreview(f,override).previewReservedReworkActivation({receiptId:f.receipt.receiptId})).rejects.toThrow();
    }
    await expect(activationPreview(f).previewReservedReworkActivation({receiptId:randomUUID()})).rejects.toThrow();
  });
});
