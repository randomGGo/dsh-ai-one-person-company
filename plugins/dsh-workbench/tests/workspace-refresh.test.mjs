import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { digestReviewResult } from '../src/host/review-verification.mjs';
import { describeTodoActivity, tasksForGroups, todoBadgeCount } from '../src/client/workspace-navigation.mjs';

class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });

let stateDir;
let store;
let remote;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-workspace-refresh-'));
  store = new WorkbenchStore(stateDir);
  remote = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
});

afterEach(() => {
  vi.restoreAllMocks();
  store?.close();
  if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
});

it('reads accepted manual child deliveries as history without making an unfinished step look complete', async () => {
  ensureDefaultOrganization(store);
  const agent = await store.createAgent({ name: '合成执行人' });
  const card = store.saveCard({ title: '逐步终验样例', responsibleAgentId: agent.id });
  const root = store.createHandoff({ requestId: randomUUID(), goal: '手工交付两个步骤', cardId: card.id, agentId: agent.id });
  const workflow = createGoalWorkflowService(store);
  const { steps } = workflow.update({ handoffId: root.id, action: 'plan', steps: [
    { title: '整理清单', acceptance: '列出样例负责人' }, { title: '核对进度', acceptance: '列出样例时间' },
  ] });
  const reviewStep = (index) => {
    const input = { handoffId: root.id, stepId: steps[index].id };
    const id = workflow.update({ ...input, action: 'dispatch', agentId: agent.id }).steps[index].childHandoffId;
    workflow.update({ ...input, action: 'submit', summary: '合成手工成果' });
    const reviewed = workflow.update({ ...input, action: 'review', decision: 'accept', note: '合成复核通过' });
    return { id, input, resultDigest: reviewed.steps[index].attempts[0].resultDigest };
  };
  const read = (service, method, ...args) => service.invokeProductAction({ method, args }).then(({ value }) => value);
  const ownerContext = { invocation: { peer: { principal: { kind: 'owner' } } } };
  const owner = new RemoteService(ownerContext, store, {}, { goalWorkflow: workflow });
  const first = reviewStep(0);
  expect(owner.getHandoffData(first.id).execution.status).toBe('pending');
  const product = await createDesktopProduct({ store, stateDir });
  try {
    const partial = await product.invokeOwnerAction('recordGoalWorkflowDeliveryAcceptance', [
      { ...first.input, stepId: ' ' + first.input.stepId + ' ', attempt: 1, resultDigest: first.resultDigest },
    ]);
    expect(partial).toMatchObject({ status: 'active', manualDeliveryChildIds: [first.id] });
  } finally {
    await product.close();
  }
  const overview = await read(owner, 'getWorkspaceOverview');
  const task = overview.overviewHandoffs.find(item => item.id === first.id);
  expect(task.execution).toMatchObject({ status: 'manual_delivery', sessionId: null });
  expect(tasksForGroups([task]).find(group => group.id === 'completed').items).toEqual([task]);
  expect(describeTodoActivity(task)).toMatchObject({ label: '本轮已由手工成果交付', waiting: false });
  const detail = await read(owner, 'getWorkspaceTaskHistory', card.id, [first.id]);
  expect(detail.handoffs[0].execution.status).toBe('manual_delivery');
  expect(() => store.queueHandoffExecution(first.id)).toThrow('workflow-manual-delivery-already-accepted');
  expect(() => store.claimHandoffExecution(first.id, randomUUID())).toThrow('workflow-manual-delivery-already-accepted');

  const second = reviewStep(1);
  workflow.update({ handoffId: root.id, action: 'archive' });
  store.close();
  store = new WorkbenchStore(stateDir);
  const afterRestart = new RemoteService(ownerContext, store, {}, { goalWorkflow: createGoalWorkflowService(store) });
  expect((await read(afterRestart, 'getTaskHistoryEntry', first.id)).handoff.execution.status).toBe('manual_delivery');
  expect(afterRestart.getHandoffData(second.id).execution.status).toBe('pending');
  expect(store.cardArchiveBlockers(card.id)).toEqual([{ kind: 'unfinished-handoff', id: second.id, status: 'pending' }]);
  expect(store.getHandoff(first.id).execution).toMatchObject({ status: 'pending', sessionId: null, queue: null });
});

it('does not claim a queued child if its manual delivery was accepted before launch', async () => {
  store.close();
  store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  ensureDefaultOrganization(store);
  const agent = await store.createAgent({ name: '合成队列成员' });
  const card = store.saveCard({ title: '合成排队交付', responsibleAgentId: agent.id });
  const root = store.createHandoff({ requestId: randomUUID(), goal: '提交手工成果', cardId: card.id, agentId: agent.id });
  const workflow = createGoalWorkflowService(store);
  const planned = workflow.update({ handoffId: root.id, action: 'plan', steps: [{ title: '登记内容', acceptance: '可核对' }] });
  const step = { handoffId: root.id, stepId: planned.steps[0].id };
  const child = workflow.update({ ...step, action: 'dispatch', agentId: agent.id }).steps[0].childHandoffId;
  workflow.update({ ...step, action: 'submit', summary: '合成结果' });
  expect(store.queueHandoffExecution(child).execution.status).toBe('queued');
  const reviewed = workflow.update({ ...step, action: 'review', decision: 'accept', note: '合成复核' });
  workflow.recordDeliveryAcceptance({ ...step, attempt: 1, resultDigest: reviewed.steps[0].attempts[0].resultDigest });

  const other = store.createHandoff({ requestId: randomUUID(), goal: '未交付的独立任务', cardId: card.id, agentId: agent.id });
  store.queueHandoffExecution(other.id);
  expect(store.claimNextQueuedExecution(randomUUID(), randomUUID())?.id).toBe(other.id);
  expect(store.getHandoff(child).execution).toMatchObject({ status: 'queued_paused', sessionId: null, requestId: null });
  expect(() => store.queueHandoffExecution(child)).toThrow('workflow-manual-delivery-already-accepted');
});

it('returns the saved skill without scanning the directory', async () => {
  const plainList = vi.spyOn(store.org, 'listSkills');
  const catalogList = vi.spyOn(store.org, 'listSkillCatalog');
  const legacy = await remote.createSkill({ name: 'Legacy skill' });
  const catalog = { status: 'disabled', sourceKind: 'manual', applicability: 'Synthetic example' };
  const created = await remote.createSkill({ name: 'Catalog skill', catalog });
  const edited = await remote.updateSkill({ id: created.id, name: created.name, description: 'Updated description' });
  const editedLegacy = await remote.updateSkill({ id: legacy.id, name: 'Legacy skill updated' });
  expect(plainList).not.toHaveBeenCalled();
  expect(catalogList).not.toHaveBeenCalled();
  expect(created.catalog).toEqual({ ...catalog, updatedAt: expect.any(String) });
  expect(edited).toMatchObject({ id: created.id, description: 'Updated description', catalog: created.catalog });
  expect(editedLegacy).not.toHaveProperty('catalog');
  expect(store.org.listSkillCatalog()).toEqual(expect.arrayContaining([editedLegacy, edited]));
  await expect(remote.updateSkill({ id: 'unknown-skill', name: 'Missing' })).rejects.toMatchObject({ code: 'not-found' });
});

describe('conditional workspace refresh', () => {
  it('omits trial data from opted-out scopes and returns the same read-only state on its dedicated Owner action', async () => {
    const preparation = store.prepareModelTrial({
      providerId: 'synthetic-provider', modelId: 'synthetic-model', currency: 'USD',
      amountCeiling: '0.25', billingBasis: '合成价格说明',
    });
    const diagnose = vi.spyOn(store, 'getModelTrialTransportDiagnostic');
    const histories = vi.spyOn(store, 'listModelTrialAttempts');
    const read = (method, ...args) => remote.invokeProductAction({ method, args }).then(({ value }) => value);
    const compact = { includeModelTrial: false, includeOrganizationCatalog: false };
    const overview = await read('getWorkspaceOverview', compact);
    const detail = await read('getWorkspaceDetail', null, compact);
    const history = await read('getWorkspaceTaskHistory', null, [], compact);
    for (const value of [overview, detail, history]) expect(value).not.toHaveProperty('modelTrialPreparations');
    expect(diagnose).not.toHaveBeenCalled();
    expect(histories).not.toHaveBeenCalled();
    expect(await read('getWorkspaceOverview', { ...compact, revision: overview.workspaceRevision })).toEqual({ unchanged: true });
    const fullOverview = await read('getWorkspaceOverview', overview.workspaceRevision);
    expect(fullOverview.workspaceRevision).not.toEqual(overview.workspaceRevision);
    const trial = await read('getModelTrialState');
    expect(trial.modelTrialPreparations).toEqual([preparation]);
    expect(fullOverview).toMatchObject(trial);
    expect(await remote.getWorkspace()).toMatchObject(trial);
    expect(diagnose).toHaveBeenCalledTimes(3);
    expect(histories).toHaveBeenCalledTimes(3);
    await expect(read('getWorkspaceOverview', { includeModelTrial: true })).rejects.toThrow('invalid-workspace-revision');
    await expect(read('getModelTrialState', compact)).rejects.toThrow('invalid-model-trial-state-read');
    await expect(remote.invokeBrowserBridge('getModelTrialState', [])).rejects.toThrow('unknown-browser-bridge-method');
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.invokeProductAction({ method: 'getModelTrialState', args: [] })).rejects.toThrow('owner-required');
  });

  it('reads the Agent directory once and batches enabled profiles and assigned cards', async () => {
    ensureDefaultOrganization(store);
    store.saveCard({ title: '合成项目入口', projectName: '合成项目' });
    const agent = await store.createAgent({ name: '合成成员', projectName: '合成项目', instructions: '初始指令' });
    const profileFile = path.join(stateDir, agent.instructionsPath);
    fs.writeFileSync(profileFile, '当前本机指令');
    const disabled = await store.createAgent({ name: '停用合成成员', projectName: '合成项目',
      instructions: '<!-- dsh-team-preset:software-build:前端开发 -->' });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(disabled.id);
    for (const id of ['z-card', 'a-card', 'deleted-card']) {
      store.saveCard({ id, title: id, projectName: agent.projectName, responsibleAgentId: agent.id });
    }
    store.deleteCard('deleted-card');

    const expected = store.org.listAgents().filter((item) => item.status === 'enabled')
      .map((item) => store.agentProfile(item, { forEditing: true }));
    const listAgents = vi.spyOn(store.org, 'listAgents');
    const prepare = vi.spyOn(store.db, 'prepare');
    const workspace = await remote.getWorkspace();
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM workbench_agent_profiles'))).toHaveLength(2);
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM workbench_cards WHERE deleted_at IS NULL')
      && sql.includes('responsible_agent_id IN'))).toHaveLength(1);
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('WHERE responsible_agent_id=? AND deleted_at IS NULL'))).toHaveLength(0);
    expect(workspace.agents).toEqual(expected);
    expect(workspace.agents.find(({ id }) => id === agent.id)).toMatchObject({ instructions: '当前本机指令', cardIds: ['a-card', 'z-card'] });
    expect(workspace.teamProposalAgents).toContainEqual(expect.objectContaining({ id: disabled.id, teamRoleMarkers: ['前端开发'] }));
    expect(workspace.organizationCatalog.inactiveAgents).toContainEqual(expect.objectContaining({ id: disabled.id, status: 'disabled' }));
  });

  it('only reads the organization catalog for scopes that request it and separates their revisions', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const saved = store.createSkill({ name: 'Synthetic editable skill', description: 'Full catalog description', isTemplate: false });
    const catalog = vi.spyOn(store, 'getOrganizationCatalog');
    const listAgents = vi.spyOn(store.org, 'listAgents');
    const read = (method, ...args) => remote.invokeProductAction({ method, args }).then(({ value }) => value);
    const compact = { includeOrganizationCatalog: false };
    const overview = await read('getWorkspaceOverview', compact);
    const detail = await read('getWorkspaceDetail', cardId, compact);
    const history = await read('getWorkspaceTaskHistory', cardId, [], compact);
    for (const page of [overview, detail, history]) expect(page).not.toHaveProperty('organizationCatalog');
    expect(catalog).not.toHaveBeenCalled();
    expect(listAgents).toHaveBeenCalledTimes(3);
    const dedicatedCatalog = await read('getOrganizationCatalog');
    expect(catalog).toHaveBeenCalledExactlyOnceWith({ includeSkillDetails: true });
    await expect(read('getOrganizationCatalog', compact)).rejects.toThrow('invalid-organization-catalog-read');
    await expect(remote.invokeBrowserBridge('getOrganizationCatalog', [])).rejects.toThrow('unknown-browser-bridge-method');
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.invokeProductAction({ method: 'getOrganizationCatalog', args: [] })).rejects.toThrow('owner-required');
    expect(await read('getWorkspaceTaskHistory', cardId, [], { ...compact, revision: history.workspaceRevision })).toEqual({ unchanged: true });
    const fullHistory = await read('getWorkspaceTaskHistory', cardId, [], history.workspaceRevision);
    expect(fullHistory.organizationCatalog.skills).toContainEqual(saved);
    expect(fullHistory.workspaceRevision).not.toEqual(history.workspaceRevision);
    const fullOverview = await read('getWorkspaceOverview', overview.workspaceRevision);
    expect(dedicatedCatalog).toEqual(fullOverview.organizationCatalog);
    expect(fullOverview.organizationCatalog).toEqual(fullHistory.organizationCatalog);
    expect(await read('getWorkspaceOverview', { ...compact, revision: fullOverview.workspaceRevision })).not.toHaveProperty('organizationCatalog');
    expect((await remote.getWorkspace()).organizationCatalog).toEqual(fullOverview.organizationCatalog);
    await expect(read('getWorkspaceOverview', { ...compact, extra: true })).rejects.toThrow('invalid-workspace-revision');
  });

  it('reuses only the current overview summaries in opted-in task detail reads', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const task = store.createHandoff({ goal: 'Open this task', cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const other = store.createHandoff({ goal: 'Other historical task', cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const setGoal = 'UPDATE workbench_handoffs SET goal=? WHERE id=?';
    const read = (service, method, ...args) => service.invokeProductAction({ method, args }).then(({ value }) => value);
    const history = (service, options) => read(service, 'getWorkspaceTaskHistory', cardId, [task.id], options);
    const overview = await read(remote, 'getWorkspaceOverview');
    const options = { overviewHandoffsRevision: overview.overviewHandoffsRevision };

    const legacy = await history(remote);
    expect(legacy.overviewHandoffs).toEqual(overview.overviewHandoffs);
    expect(legacy).not.toHaveProperty('overviewHandoffsReused');
    remote.executor.nativeExecutionReadiness = () => ({ ready: true });
    const reused = await history(remote, options);
    expect(reused).not.toHaveProperty('overviewHandoffs');
    expect(reused).toMatchObject({ ...options, overviewHandoffsReused: true, detailCardId: cardId, detailHandoffIds: [task.id] });
    expect(reused.handoffs).toEqual([legacy.handoffs[0]]);
    expect(reused.handoffs[0]).toMatchObject({ id: task.id, requestId: task.requestId });
    expect(reused.nativeTextAuthorizations).toEqual(legacy.nativeTextAuthorizations);
    expect(reused.executionPermissionRequests).toEqual(legacy.executionPermissionRequests);
    expect(legacy.nativeTextExecutionReadiness).toEqual({ ready: false });
    expect(reused.nativeTextExecutionReadiness).toEqual({ ready: true });

    store.db.prepare(setGoal).run('Changed on the same connection', other.id);
    const changed = await history(remote, options);
    expect(changed).not.toHaveProperty('overviewHandoffsReused');
    expect(changed.overviewHandoffsRevision).not.toBe(options.overviewHandoffsRevision);
    expect(changed.overviewHandoffs).toContainEqual(expect.objectContaining({ id: other.id, goal: 'Changed on the same connection' }));

    const writer = new DatabaseSync(store.databasePath);
    try { writer.prepare(setGoal).run('Changed on a second connection', other.id); }
    finally { writer.close(); }
    const refreshed = await history(remote, { overviewHandoffsRevision: changed.overviewHandoffsRevision });
    expect(refreshed).not.toHaveProperty('overviewHandoffsReused');
    expect(refreshed.overviewHandoffsRevision).not.toBe(changed.overviewHandoffsRevision);
    expect(refreshed.overviewHandoffs).toContainEqual(expect.objectContaining({ id: other.id, goal: 'Changed on a second connection' }));

    const restarted = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    const afterRestart = await history(restarted, { overviewHandoffsRevision: refreshed.overviewHandoffsRevision });
    expect(afterRestart).not.toHaveProperty('overviewHandoffsReused');
    expect(afterRestart.overviewHandoffsRevision).not.toBe(refreshed.overviewHandoffsRevision);
    expect(afterRestart.overviewHandoffs).toEqual(refreshed.overviewHandoffs);
    await expect(history(remote, { overviewHandoffsRevision: 'invalid' })).rejects.toThrow('invalid-workspace-revision');
    await expect(read(remote, 'getWorkspaceDetail', cardId, options)).rejects.toThrow('invalid-workspace-revision');
  });

  it('reuses overview summaries across refreshes while rechecking runtime state after expiry', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const task = store.createHandoff({ goal: 'Report runtime refresh', cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const overview = options => remote.invokeProductAction({ method: 'getWorkspaceOverview', args: [options] }).then(({ value }) => value);
    const first = await overview();
    expect(first.overviewHandoffs).toHaveLength(1);
    const options = { overviewHandoffsRevision: first.overviewHandoffsRevision };
    const refreshed = await overview(options);
    expect(refreshed).not.toHaveProperty('overviewHandoffs');
    expect(refreshed).toMatchObject({ ...options, overviewHandoffsReused: true, nativeTextExecutionReadiness: { ready: false } });
    const conditional = { ...options, revision: refreshed.workspaceRevision };
    expect(await overview(conditional)).toEqual({ unchanged: true });

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    remote.executor.nativeExecutionReadiness = () => ({ ready: true });
    const live = await overview(conditional);
    expect(live).not.toHaveProperty('overviewHandoffs');
    expect(live).toMatchObject({ ...options, overviewHandoffsReused: true, nativeTextExecutionReadiness: { ready: true } });
    expect(live.workspaceRevision).not.toBe(refreshed.workspaceRevision);

    // The history was read before the remaining live fields. A write in between must invalidate reuse.
    vi.spyOn(remote.executor, 'nativeExecutionReadiness').mockImplementationOnce(() => {
      store.db.prepare('UPDATE workbench_handoffs SET goal=? WHERE id=?').run('Updated during refresh', task.id);
      return { ready: true };
    });
    const raced = await overview(options);
    expect(raced).not.toHaveProperty('overviewHandoffsReused');
    expect(raced).not.toHaveProperty('overviewHandoffsRevision');
    expect(raced.overviewHandoffs).toEqual(first.overviewHandoffs);
    const next = await overview(options);
    expect(next.overviewHandoffs).toEqual([expect.objectContaining({ id: task.id, goal: 'Updated during refresh' })]);
  });

  it('parses a reviewed result once on first overview and still returns complete scoped results', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const task = store.createHandoff({ goal: 'Result history projection', cardId,
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const session = 'session-for-result-history';
    const result = { summary: '  preserve original display  ', metrics: [], details: 'Full task evidence' };
    const text = JSON.stringify(result);
    const setResult = store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',
      execution_session_id=?,execution_result_json=? WHERE id=?`);
    setResult.run(session, text, task.id);
    store.db.prepare(`INSERT INTO workbench_review_requests
      (id,handoff_id,session_id,result_digest,result_summary,risk,rationale,status,created_at)
      VALUES (?,?,?,?,?,'important','Synthetic review','pending_user',?)`)
      .run(randomUUID(), task.id, session, digestReviewResult(task.id, session, result), result.summary.trim(), task.createdAt);
    const read = async (method, ...args) => (await remote.invokeProductAction({ method, args })).value;
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const first = await read('getWorkspaceOverview');
      expect(first.overviewHandoffs[0].execution.result).toEqual({ summary: result.summary });
      expect(first.reviewRequests[0]).not.toHaveProperty('resultBinding');
      expect(parse.mock.calls.filter(([value]) => value === text)).toHaveLength(1);
      parse.mockClear();
      store.db.prepare('UPDATE workbench_execution_settings SET max_concurrent=2 WHERE singleton=1').run();
      const refreshed = await read('getWorkspaceOverview', first.workspaceRevision);
      expect(refreshed.executionSettings.maxConcurrent).toBe(2);
      expect(refreshed.overviewHandoffs).toEqual(first.overviewHandoffs);
      expect(refreshed.reviewRequests).toEqual(first.reviewRequests);
      expect(parse.mock.calls.filter(([value]) => value === text)).toHaveLength(0);

      expect((await read('getWorkspaceDetail', cardId)).handoffs[0].execution.result).toEqual(result);
      const changed = { ...result, summary: 'New result' };
      setResult.run(session, JSON.stringify(changed), task.id);
      const detail = await read('getWorkspaceDetail', cardId);
      expect(detail.handoffs[0].execution.result).toEqual(changed);
      expect(detail.reviewRequests[0].resultBinding).toBe('stale');
      expect((await read('getWorkspaceOverview')).overviewHandoffs[0].execution.result).toEqual({ summary: changed.summary });
    } finally { parse.mockRestore(); }
  });

  it('rechecks overview reviews when a second connection changes a result after the review read', async () => {
    ensureDefaultOrganization(store);
    const task = store.createHandoff({ goal: 'Synthetic concurrent review', cardId: 'dsh-workbench-default-card-v1-workbench',
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',
      execution_session_id=?,execution_result_json=? WHERE id=?`)
      .run(randomUUID(), JSON.stringify({ summary: 'Original result' }), task.id);
    const review = store.createReviewRequest({ handoffId: task.id, risk: 'important', rationale: 'Synthetic review' });
    const observer = new DatabaseSync(store.databasePath);
    const readReviews = store.listReviewRequests.bind(store);
    vi.spyOn(store, 'listReviewRequests').mockImplementationOnce((options) => {
      const reviews = readReviews(options);
      observer.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?')
        .run(JSON.stringify({ summary: 'Replacement result' }), task.id);
      return reviews;
    });
    try {
      const { value } = await remote.invokeProductAction({ method: 'getWorkspaceOverview', args: [] });
      expect(value.overviewHandoffs[0].execution.result).toEqual({ summary: 'Replacement result' });
      expect(value.reviewRequests[0]).toMatchObject({ id: review.id, resultBinding: 'stale' });
    } finally { observer.close(); }
  });

  it('reads only the current Native authorization per task, including inherited query authorization', async () => {
    ensureDefaultOrganization(store);
    const agentId = DEFAULT_CEO_AGENT_ID;
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const create = (goal, query = false) => store.createHandoff({ goal, agentId, requestId: randomUUID(),
      ...(query ? { cardId: null, query: true, queryScope: { version: 1, kind: 'question-only' } } : { cardId }) });
    const task = create('Task with prior authorizations');
    const root = create('Query root', true);
    const turn = create('Synthetic continuation');
    const empty = create('Task has no authorization');
    const { threadId } = root.snapshot.queryThread;
    const issued = '2026-11-21T00:00:00Z';
    const expiresAt = Date.now() + 60_000;
    const insert = store.db.prepare(`INSERT INTO workbench_native_text_authorizations
      (authorization_id,handoff_id,employee_id,snapshot_digest,instructions_digest,model_selection_json,provider_id,model_id,
        allow_archive_excerpts,max_model_requests,expires_at,issued_at)
      VALUES (?,?,?,?,?,?,'synthetic-provider','synthetic-model',0,5,?,?)`);
    const grant = (id, handoff, { at = issued, model = '{}' } = {}) =>
      insert.run(id, handoff.id, agentId, 'a'.repeat(64), 'b'.repeat(64), model, expiresAt, at);
    grant('superseded-malformed', task, { model: '{invalid' });
    grant('latest-tied', task);
    grant('older-timestamp-later-rowid', task, { at: '2026-11-20T00:00:00Z' });
    grant('thread-grant', root);
    grant('newer-local-root', root, { at: '2026-11-22T00:00:00Z' });
    grant('local-turn-grant', turn);
    const bindThread = store.db.prepare('UPDATE workbench_query_threads SET native_authorization_id=? WHERE thread_id=?');
    bindThread.run('thread-grant', threadId);
    store.db.prepare(`INSERT INTO workbench_query_turns
      (thread_id,turn_number,handoff_id,parent_handoff_id,created_at) VALUES (?,2,?,?,?)`).run(threadId, turn.id, root.id, issued);

    const prepare = store.db.prepare.bind(store.db);
    const resultSizes = [];
    const spy = vi.spyOn(store.db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      const all = statement.all.bind(statement);
      statement.all = (...bindings) => {
        const rows = all(...bindings);
        resultSizes.push(rows.length);
        return rows;
      };
      return statement;
    });
    const ids = [turn.id, empty.id, ...Array.from({ length: 498 }, (_, index) => `absent-${index}`),
      task.id, root.id, turn.id];
    const authorizations = store.listNativeTextAuthorizations(ids);
    spy.mockRestore();
    expect(authorizations.map(({ handoffId, authorizationId, grantHandoffId }) => [handoffId, authorizationId, grantHandoffId]))
      .toEqual([[turn.id, 'thread-grant', root.id], [task.id, 'latest-tied', task.id],
        [root.id, 'thread-grant', root.id], [turn.id, 'thread-grant', root.id]]);
    expect(authorizations[3]).toBe(authorizations[0]);
    expect(resultSizes.reduce((total, count) => total + count, 0)).toBe(3);

    const overview = async () => (await remote.invokeProductAction({ method: 'getWorkspaceOverview', args: [] })).value;
    const getGrant = async (handoffId) => (await overview()).nativeTextAuthorizations.find((item) => item.handoffId === handoffId);
    const turnSummary = await getGrant(turn.id);
    expect(turnSummary).toMatchObject({ handoffId: turn.id, authorizationId: 'thread-grant', grantHandoffId: root.id,
      status: 'active', expiresAt, modelRequests: 0, maxModelRequests: 5 });
    expect(turnSummary).not.toHaveProperty('modelSelection');
    expect(turnSummary).not.toHaveProperty('snapshotDigest');
    expect(await getGrant(empty.id)).toBeUndefined();

    const read = async (method, ...args) => (await remote.invokeProductAction({ method, args })).value;
    const history = await read('getWorkspaceTaskHistory', cardId, [turn.id, root.id]);
    expect(history.nativeTextAuthorizations.find(item => item.handoffId === turn.id)).toMatchObject(store.getNativeTextAuthorization(turn.id));
    expect(history.nativeTextAuthorizations.find(item => item.handoffId === root.id)).not.toHaveProperty('modelSelection');
    expect((await read('getTaskHistoryEntry', turn.id)).nativeTextAuthorization).toEqual(store.getNativeTextAuthorization(turn.id));
    expect((await read('getTaskHistoryEntry', empty.id)).nativeTextAuthorization).toBeNull();
    const emptyHistory = await read('getWorkspaceTaskHistory', cardId, []);
    expect(emptyHistory.nativeTextAuthorizations.every(item => !Object.hasOwn(item, 'modelSelection'))).toBe(true);
    const legacy = await read('getWorkspaceDetail', cardId);
    expect(legacy.nativeTextAuthorizations.find(item => item.handoffId === turn.id)).toMatchObject(store.getNativeTextAuthorization(turn.id));

    bindThread.run('missing-thread-grant', threadId);
    expect(await getGrant(turn.id)).toMatchObject({ authorizationId: 'local-turn-grant', status: 'active' });
    expect(await getGrant(root.id)).toMatchObject({ authorizationId: 'newer-local-root', status: 'active' });
    store.db.prepare("UPDATE workbench_native_text_authorizations SET model_selection_json='{' WHERE authorization_id='latest-tied'").run();
    expect(await getGrant(task.id)).toMatchObject({ authorizationId: 'latest-tied', status: 'active' });
    await expect(read('getTaskHistoryEntry', task.id)).rejects.toThrow(SyntaxError);
    vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
    expect(await getGrant(turn.id)).toMatchObject({ authorizationId: 'local-turn-grant', status: 'expired' });
  });

  it('keeps controlled patrol records out of compact reads and retains the full workspace contract', async () => {
    ensureDefaultOrganization(store);
    const patrol = { grants: [{ grantId: 'synthetic-grant' }], occurrences: [] };
    const list = vi.fn(() => patrol);
    remote.product.listCeoControlledPatrolState = list;
    const read = async (method, ...args) => (await remote.invokeProductAction({ method, args })).value;
    expect(await read('getWorkspaceOverview')).not.toHaveProperty('ceoControlledPatrol');
    expect(await read('getWorkspaceDetail', 'dsh-workbench-default-card-v1-workbench')).not.toHaveProperty('ceoControlledPatrol');
    expect(await read('getWorkspaceDetail', null)).not.toHaveProperty('ceoControlledPatrol');
    expect(list).not.toHaveBeenCalled();
    expect((await remote.getWorkspace()).ceoControlledPatrol).toEqual(patrol);
    expect(list).toHaveBeenCalledOnce();
  });

  it('keeps session usage out of the overview and limits usage to the selected task detail scope', async () => {
    ensureDefaultOrganization(store);
    const mainCard = 'dsh-workbench-default-card-v1-workbench';
    const otherCard = store.saveCard({ title: 'Other synthetic card' }).id;
    const create = (goal, cardId) => store.createHandoff({ goal, cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID(),
      ...(cardId === null ? { query: true, queryScope: { version: 1, kind: 'question-only' } } : {}) });
    const primary = create('Current card has a created session', mainCard);
    const other = create('Another card has an assigned session', otherCard);
    const unassigned = create('Unassigned query has a session', null);
    const broken = create('Unusable model selection', otherCard);
    const attach = store.db.prepare(`UPDATE workbench_handoffs SET execution_session_id=?, execution_request_id=?,
      execution_status='completed', execution_started_at=?, execution_model_selection_json=? WHERE id=?`);
    const model = JSON.stringify({ source: 'dsh-default', selection: null });
    attach.run('session-shared', 'request-primary', '2026-11-21T00:00:03Z', model, primary.id);
    attach.run('session-shared', 'request-other', '2026-11-21T00:00:02Z', null, other.id);
    attach.run('session-query', 'request-query', '2026-11-21T00:00:01Z', model, unassigned.id);
    attach.run('session-broken', 'request-broken', '2026-11-21T00:00:04Z', '{invalid', broken.id);

    const usage = vi.spyOn(store, 'listAgentSessionUsages');
    const read = async (method, ...args) => (await remote.invokeProductAction({ method, args })).value;
    const overview = await read('getWorkspaceOverview');
    expect(overview.overviewHandoffs.map(({ id }) => id)).toEqual(expect.arrayContaining([primary.id, other.id, unassigned.id]));
    expect(overview.unreadableHandoffs.map(({ handoffId }) => handoffId)).toContain(broken.id);
    expect(overview.agentSessionUsages).toEqual([]);
    expect(usage).not.toHaveBeenCalled();
    expect(await read('getWorkspaceOverview', overview.workspaceRevision)).toEqual({ unchanged: true });
    expect(usage).not.toHaveBeenCalled();

    const primaryDetail = await read('getWorkspaceDetail', mainCard);
    const otherDetail = await read('getWorkspaceDetail', otherCard);
    const queryDetail = await read('getWorkspaceDetail', null);
    expect(usage.mock.calls.map(([, options]) => options.cardId)).toEqual([mainCard, otherCard, null]);
    expect(primaryDetail.agentSessionUsages).toEqual([expect.objectContaining({
      taskId: primary.id, sessionId: 'session-shared', requestId: 'request-primary', sessionStatus: 'created',
      modelSelection: { source: 'dsh-default', selection: null },
    })]);
    expect(otherDetail.agentSessionUsages).toEqual([expect.objectContaining({
      taskId: other.id, sessionId: 'session-shared', requestId: 'request-other', sessionStatus: 'assigned_unverified', modelSelection: null,
    })]);
    expect(queryDetail.agentSessionUsages).toEqual([expect.objectContaining({ taskId: unassigned.id, sessionId: 'session-query' })]);
    const full = await remote.getWorkspace();
    expect(full.agentSessionUsages).toEqual([...primaryDetail.agentSessionUsages, ...otherDetail.agentSessionUsages, ...queryDetail.agentSessionUsages]);
    expect((await remote.invokeBrowserBridge('getWorkspace', [])).agentSessionUsages).toEqual(full.agentSessionUsages);
  });


  it('projects only the permission facts used by the overview and refreshes at the latest grant expiry', async () => {
    ensureDefaultOrganization(store);
    const mainCard = 'dsh-workbench-default-card-v1-workbench';
    const create = (goal) => store.createHandoff({ goal, cardId: mainCard, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const first = create('Synthetic granted task');
    const second = create('Synthetic pending task');
    const request = ({ id }) => store.createExecutionPermissionRequest({ handoffId: id, tools: ['browser'],
      terminalCommands: [], directories: [], domains: ['example.org'], sideEffects: ['contact_external_service'] });
    const granted = request(first);
    const pending = request(second);
    const initialTime = Date.now();
    let now = initialTime;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const writeGrant = store.db.prepare(`INSERT INTO workbench_execution_permission_grants
      (grant_id,handoff_id,permission_request_id,snapshot_digest,scope_signature,runner_id,policy_signature,
       host_platform,project_root,plan_digest,expires_at,status,created_at)
      SELECT ?,handoff_id,id,?,scope_signature,'fixture-runner',?,'win32','F:/synthetic',?,?,?,
        '2026-11-21T00:00:00.000Z' FROM workbench_execution_permission_requests WHERE id=?`);
    const digest = 'a'.repeat(64);
    writeGrant.run('older-grant', digest, digest, digest, initialTime + 500, 'revoked', granted.id);
    writeGrant.run('latest-grant', digest, digest, digest, initialTime + 1_000, 'active', granted.id);

    const read = async (method, ...args) => (await remote.invokeProductAction({ method, args })).value;
    const overview = await read('getWorkspaceOverview');
    const detail = await read('getWorkspaceDetail', mainCard);
    const full = await remote.getWorkspace();
    const bridge = await remote.invokeBrowserBridge('getWorkspace', []);
    expect([overview, detail, full].map((workspace) => workspace.workspaceAuthorizationExpiresAt))
      .toEqual([initialTime + 1_000, initialTime + 1_000, initialTime + 1_000]);
    expect(detail.executionPermissionRequests).toEqual(full.executionPermissionRequests);
    expect(bridge.executionPermissionRequests).toEqual(full.executionPermissionRequests);
    expect(await read('getExecutionPermissionRequest', first.id, granted.id)).toEqual(full.executionPermissionRequests.find(({ id }) => id === granted.id));
    expect(full.executionPermissionRequests.find(({ id }) => id === granted.id)).toMatchObject({
      tools: ['browser'], domains: ['example.org'], grant: { grantId: 'latest-grant', status: 'active' },
    });
    expect(overview.executionPermissionRequests).toEqual(full.executionPermissionRequests.map(({ id, handoffId, status, createdAt, grant }) => ({
      id, handoffId, status, createdAt, grant: grant ? { expiresAt: grant.expiresAt, expired: false } : null,
    })));
    for (const handoff of [first, second]) {
      const summary = overview.overviewHandoffs.find(({ id }) => id === handoff.id);
      const complete = full.handoffs.find(({ id }) => id === handoff.id);
      const choose = (data) => data.executionPermissionRequests.find((item) => item.handoffId === handoff.id && !item.grant);
      expect(describeTodoActivity(summary, { permission: choose(overview) })).toEqual(describeTodoActivity(complete, { permission: choose(full) }));
    }
    expect(overview.executionPermissionRequests.find(({ id }) => id === pending.id).grant).toBeNull();

    now = initialTime + 501;
    expect(await read('getWorkspaceOverview', overview.workspaceRevision)).toEqual({ unchanged: true });
    expect(await read('getWorkspaceDetail', mainCard, detail.workspaceRevision)).toEqual({ unchanged: true });
    const empty = await read('getWorkspaceTaskHistory', mainCard, []);
    expect(empty.executionPermissionRequests).toEqual(overview.executionPermissionRequests);
    const onlyPending = await read('getWorkspaceTaskHistory', mainCard, [second.id]);
    expect(onlyPending.workspaceAuthorizationExpiresAt).toBe(initialTime + 1_000);
    expect(onlyPending.executionPermissionRequests.find(({ id }) => id === granted.id)).toEqual(
      overview.executionPermissionRequests.find(({ id }) => id === granted.id));
    expect(onlyPending.executionPermissionRequests.find(({ id }) => id === pending.id)).toEqual(
      detail.executionPermissionRequests.find(({ id }) => id === pending.id));
    expect((await read('getTaskHistoryEntry', first.id)).executionPermissionRequests).toEqual(
      detail.executionPermissionRequests.filter(item => item.handoffId === first.id));
    expect(await read('getWorkspaceTaskHistory', mainCard, [second.id], onlyPending.workspaceRevision)).toEqual({ unchanged: true });
    now = initialTime + 1_000;
    const expiredScope = await read('getWorkspaceTaskHistory', mainCard, [second.id], onlyPending.workspaceRevision);
    expect(expiredScope.workspaceRevision).not.toBe(onlyPending.workspaceRevision);
    expect(expiredScope.executionPermissionRequests.find(({ id }) => id === granted.id).grant)
      .toEqual({ expiresAt: initialTime + 1_000, expired: true });
    const expiredDetail = await read('getWorkspaceDetail', mainCard, detail.workspaceRevision);
    expect(expiredDetail.workspaceAuthorizationExpiresAt).toBeNull();
    expect(expiredDetail.workspaceRevision).not.toBe(detail.workspaceRevision);
    expect(expiredDetail.executionPermissionRequests.find(({ id }) => id === granted.id).grant.expired).toBe(true);
    const expired = await read('getWorkspaceOverview', overview.workspaceRevision);
    expect(expired.workspaceAuthorizationExpiresAt).toBeNull();
    expect(expired.workspaceRevision).not.toBe(overview.workspaceRevision);
    expect(expired.executionPermissionRequests.find(({ id }) => id === granted.id).grant)
      .toEqual({ expiresAt: initialTime + 1_000, expired: true });
    store.db.prepare('UPDATE workbench_execution_permission_requests SET tools_json=? WHERE id=?').run('{unused-scope', granted.id);
    expect((await read('getWorkspaceTaskHistory', mainCard, [second.id])).executionPermissionRequests.find(({ id }) => id === granted.id).grant)
      .toEqual({ expiresAt: initialTime + 1_000, expired: true });
    const refreshed = await read('getWorkspaceOverview', expired.workspaceRevision);
    expect(refreshed.executionPermissionRequests).toEqual(expired.executionPermissionRequests);
  });


  it('loads full permission records only for the selected card and reads one receipt through the Owner route', async () => {
    ensureDefaultOrganization(store);
    const mainCard = 'dsh-workbench-default-card-v1-workbench';
    const otherCard = store.saveCard({ title: 'Other permission card' }).id;
    const create = (goal, cardId) => store.createHandoff({ goal, cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID(),
      ...(cardId === null ? { query: true, queryScope: { version: 1, kind: 'question-only' } } : {}) });
    const first = create('Permission on selected card', mainCard);
    const second = create('Permission on other card', otherCard);
    const loose = create('Permission with no card', null);
    const request = ({ id }, domain) => store.createExecutionPermissionRequest({ handoffId: id, tools: ['browser'],
      terminalCommands: [], directories: [], domains: [domain], sideEffects: ['contact_external_service'] });
    const selected = request(first, 'selected.example.org');
    const outside = request(second, 'outside.example.org');
    const noCard = request(loose, 'loose.example.org');
    const full = await remote.getWorkspace();
    const read = async (method, ...args) => (await remote.invokeProductAction({ method, args })).value;
    const overview = await read('getWorkspaceOverview');
    const details = [[mainCard, selected.id], [otherCard, outside.id], [null, noCard.id]];
    for (const [cardId, expectedId] of details) {
      const detail = await read('getWorkspaceDetail', cardId);
      const merge = new Map(full.executionPermissionRequests.map((row) => [row.id, row]));
      expect(detail.executionPermissionRequests).toEqual(overview.executionPermissionRequests.map((row) =>
        row.id === expectedId ? merge.get(row.id) : row));
    }

    expect(overview.executionPermissionReadCapability).toBe(true);
    store.db.prepare('UPDATE workbench_execution_permission_requests SET tools_json=? WHERE id=?').run('{unreadable', outside.id);
    expect((await read('getWorkspaceDetail', mainCard)).executionPermissionRequests.find(({ id }) => id === outside.id))
      .toEqual(overview.executionPermissionRequests.find(({ id }) => id === outside.id));
    expect(await read('getExecutionPermissionRequest', first.id, selected.id))
      .toEqual(full.executionPermissionRequests.find(({ id }) => id === selected.id));
    expect(await read('getExecutionPermissionRequest', first.id, outside.id)).toBeNull();
    expect(await read('getExecutionPermissionRequest', first.id, 'missing')).toBeNull();
    await expect(read('getExecutionPermissionRequest', first.id, selected.id, 'extra')).rejects.toThrow('invalid-execution-permission-read');
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.invokeProductAction({ method: 'getExecutionPermissionRequest', args: [first.id, selected.id] })).rejects.toThrow('owner-required');
    expect(remote.browserBridgeMethods.has('getExecutionPermissionRequest')).toBe(false);
  });


  it('keeps full scans, scoped history and the named-row fallback consistent', () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const first = store.createHandoff({ goal: 'Scoped historical task', cardId,
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const query = store.createHandoff({ goal: 'Unassigned historical query', cardId: null, query: true,
      queryScope: { version: 1, kind: 'question-only' }, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const broken = store.createHandoff({ goal: 'Unreadable task in the same card', cardId,
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const write = store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?');
    write.run('{"card":{"title":"old","title":"kept"},"agent":{"name":"Historical Agent"}}', first.id);
    write.run('{', broken.id);
    const history = (options) => {
      const unreadable = [];
      const handoffs = store.listHandoffs({ ...options, onInvalidJson: item => unreadable.push(item) });
      return { handoffs, unreadable };
    };
    const scopes = [{}, { cardId }, { cardId: null }];
    const arrayReads = scopes.map(history);
    expect(arrayReads[1]).toEqual({ handoffs: [store.getHandoff(first.id)],
      unreadable: [{ handoffId: broken.id, goal: broken.goal, cardId: broken.cardId, agentId: broken.agentId }] });
    expect(arrayReads[1].handoffs[0].snapshot.card.title).toBe('kept');
    expect(arrayReads[2].handoffs).toEqual([query]);
    expect(() => store.listHandoffs()).toThrow(SyntaxError);

    const prepare = store.db.prepare.bind(store.db);
    vi.spyOn(store.db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      return sql.includes('AS slot_park_session_id') && sql.endsWith('ORDER BY h.created_at DESC')
        ? { all: statement.all.bind(statement) }
        : statement;
    });
    expect(scopes.map(history)).toEqual(arrayReads);
    expect(() => store.listHandoffs()).toThrow(SyntaxError);
  });

  it('does not read history again for an unchanged snapshot and still supports explicit full reads', async () => {
    const readHandoffs = vi.spyOn(store, 'listHandoffs');
    // Cordis invocation scopes can proxy the Remote service receiver on the real Host.
    const scopedRemote = new Proxy(remote, {});
    const initial = await scopedRemote.getWorkspace();
    expect(initial).toMatchObject({ cards: [], handoffs: [], workspaceRevision: expect.any(String) });
    expect(await scopedRemote.getWorkspaceRefresh({ revision: initial.workspaceRevision })).toEqual({ unchanged: true });
    expect(readHandoffs).toHaveBeenCalledTimes(1);
    expect(await remote.getWorkspace()).toEqual(initial);
    expect(readHandoffs).toHaveBeenCalledTimes(2);
  });

  it('returns overview summaries with their own revision and keeps the complete task on the signed-in detail route', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const task = store.createHandoff({ goal: 'Overview synthetic task', cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const result = { summary: 'Overview result', details: 'Frozen result details', metrics: [] };
    const selection = { provider: 'synthetic-provider', model: 'synthetic-model' };
    const telemetry = { sessionId: 'syn-session', requestId: 'syn-execution', firstVisibleAt: '2026-11-20T10:00:00Z',
      requestStartedAt: '2026-11-20T09:59:00Z', tokenUsage: { input: 20 } };
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed', execution_result_json=?,
      execution_session_id=?,execution_request_id=?,execution_model_selection_json=?,execution_telemetry_json=? WHERE id=?`)
      .run(JSON.stringify(result), telemetry.sessionId, telemetry.requestId, JSON.stringify(selection), JSON.stringify(telemetry), task.id);
    const usage = vi.spyOn(store, 'attachNativeModelUsage');
    const scoped = new Proxy(remote, {});
    const readOverview = (...args) => scoped.invokeProductAction({ method: 'getWorkspaceOverview', args }).then(({ value }) => value);
    const overview = await readOverview();
    expect(usage).not.toHaveBeenCalled();
    expect(overview.todoOverviewCapability).toBe(true);
    expect(overview.handoffs).toEqual([]);
    expect(overview.overviewHandoffs).toEqual([expect.objectContaining({
      id: task.id, goal: task.goal, cardId,
      snapshot: { card: { title: task.snapshot.card.title, projectName: task.snapshot.card.projectName }, agent: { name: task.snapshot.agent.name } },
      execution: expect.objectContaining({ status: 'completed', result: { summary: result.summary }, hasModelSelection: true,
        telemetry: { sessionId: telemetry.sessionId, requestId: telemetry.requestId,
          firstVisibleAt: telemetry.firstVisibleAt, requestStartedAt: telemetry.requestStartedAt } }),
    })]);
    expect(overview.overviewHandoffs[0]).not.toHaveProperty('requestId');
    expect(overview.overviewHandoffs[0].execution).not.toHaveProperty('modelSelection');
    expect(await readOverview(overview.workspaceRevision)).toEqual({ unchanged: true });
    const full = await scoped.getWorkspaceRefresh({ revision: overview.workspaceRevision });
    expect(usage).toHaveBeenCalledTimes(1);
    expect(full).not.toHaveProperty('overviewHandoffs');
    expect(full.todoOverviewCapability).toBe(true);
    expect(full.workspaceRevision).not.toBe(overview.workspaceRevision);
    expect(full.handoffs[0].execution.result).toEqual(result);
    expect(describeTodoActivity(overview.overviewHandoffs[0])).toEqual(describeTodoActivity(full.handoffs[0]));
    expect(await scoped.getHandoff(task.id)).toEqual({ ...full.handoffs[0], agentSessionUsage: full.agentSessionUsages[0] });
    expect(await scoped.invokeBrowserBridge('getHandoff', [task.id, { includeSessionUsage: true }])).toEqual(full.handoffs[0]);
    expect(await readOverview(full.workspaceRevision)).toEqual(overview);
    const onlyCard = await scoped.invokeProductAction({ method: 'getWorkspaceDetail', args: [cardId] }).then(({ value }) => value);
    expect(onlyCard.detailCardId).toBe(cardId);
    expect(onlyCard).not.toHaveProperty('overviewHandoffs');
    expect(onlyCard.handoffs).toEqual(full.handoffs);

    const second = new DatabaseSync(store.databasePath);
    try {
      second.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?').run('{', task.id);
    } finally { second.close(); }
    const changed = await readOverview(overview.workspaceRevision);
    expect(changed.workspaceRevision).not.toBe(overview.workspaceRevision);
    expect(changed.overviewHandoffs).toEqual([]);
    expect(changed.unreadableHandoffs).toEqual([{ handoffId: task.id, goal: task.goal, cardId: task.cardId, agentId: task.agentId }]);
    await expect(readOverview('invalid')).rejects.toThrow('invalid-workspace-revision');
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.invokeProductAction({ method: 'getWorkspaceOverview', args: [] })).rejects.toThrow('owner-required');
    expect(remote.browserBridgeMethods.has('getWorkspaceOverview')).toBe(false);
    expect(await remote.invokeBrowserBridge('getWorkspace', [])).not.toHaveProperty('todoOverviewCapability');
  });

  it('reads deferred summaries only for the current preview revision through the Owner route', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const task = store.createHandoff({ goal: 'Synthetic task', cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const summary = `${'字'.repeat(399)}🔍 only in the full result`;
    const save = (text) => store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed', execution_result_json=? WHERE id=?")
      .run(JSON.stringify({ summary: text, metrics: [] }), task.id);
    save(summary);
    const call = (method, ...args) => remote.invokeProductAction({ method, args }).then(({ value }) => value);
    const previewOptions = { previewOverviewResultSummaries: true };
    const overview = await call('getWorkspaceOverview', previewOptions);
    const revision = overview.overviewHandoffsRevision;
    expect(overview.overviewHandoffs[0].execution.result).toEqual({ summary: '字'.repeat(399), summaryTruncated: true });
    expect(await call('getOverviewResultSummaries', revision)).toEqual({ revision, summaries: [[task.id, summary]] });
    const full = await call('getWorkspaceOverview', { overviewHandoffsRevision: revision, revision: overview.workspaceRevision });
    expect(full.overviewHandoffsRevision).not.toBe(revision);
    expect(full.overviewHandoffs[0].execution.result).toEqual({ summary });
    expect(await call('getOverviewResultSummaries', full.overviewHandoffsRevision)).toEqual({ stale: true });
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.invokeProductAction({ method: 'getOverviewResultSummaries', args: [revision] })).rejects.toThrow('owner-required');
    expect(remote.browserBridgeMethods.has('getOverviewResultSummaries')).toBe(false);
    save(summary + ' updated');
    expect(await call('getOverviewResultSummaries', revision)).toEqual({ stale: true });
    const updated = await call('getWorkspaceOverview', { ...previewOptions, overviewHandoffsRevision: revision });
    expect(updated.overviewHandoffsRevision).not.toBe(revision);
    expect(await call('getOverviewResultSummaries', updated.overviewHandoffsRevision))
      .toEqual({ revision: updated.overviewHandoffsRevision, summaries: [[task.id, summary + ' updated']] });
  });

  it('returns complete task history for one card or the no-card scope and keeps cross-card references compact', async () => {
    ensureDefaultOrganization(store);
    const first = store.saveCard({ title: 'Detail scope A', description: 'Frozen A', projectName: 'Synthetic project' });
    const second = store.saveCard({ title: 'Detail scope B', description: 'Frozen B', projectName: 'Synthetic project' });
    const task = (goal, cardId, extra = {}) => store.createHandoff({ goal, cardId,
      requestId: randomUUID(), agentId: DEFAULT_CEO_AGENT_ID, ...extra });
    const a = task('Task on A', first.id);
    const sibling = task('Another task on A', first.id);
    const b = task('Task on B', second.id);
    const noCard = task('Question without a card', null, { query: true, queryScope: { version: 1, kind: 'question-only' } });
    const invalid = task('Unreadable unrelated task', second.id);
    store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run('{', invalid.id);

    const usage = vi.spyOn(store, 'attachNativeModelUsage');
    const readHandoffs = vi.spyOn(store, 'listHandoffs');
    const read = (...args) => remote.invokeProductAction({ method: 'getWorkspaceDetail', args }).then(({ value }) => value);
    const scopeA = await read(first.id);
    expect(scopeA).toMatchObject({ detailCardId: first.id, taskDetailScopeCapability: true,
      unreadableHandoffs: [{ handoffId: invalid.id, goal: invalid.goal, cardId: second.id, agentId: invalid.agentId }] });
    expect(scopeA.handoffs.map(item => item.id).sort()).toEqual([a.id, sibling.id].sort());
    expect(scopeA.handoffs.every(item => item.snapshot.card.description === 'Frozen A')).toBe(true);
    expect(usage.mock.calls[0][0].map(item => item.id).sort()).toEqual([a.id, sibling.id].sort());
    const reference = scopeA.overviewHandoffs.find(item => item.id === b.id);
    expect(reference.snapshot.card.title).toBe('Detail scope B');
    expect(reference.snapshot.card).not.toHaveProperty('description');
    expect(reference).not.toHaveProperty('requestId');
    reference.snapshot.card.title = 'A caller can only mutate its own response';
    expect(await read(first.id, scopeA.workspaceRevision)).toEqual({ unchanged: true });
    const scopeB = await read(second.id, scopeA.workspaceRevision);
    expect(scopeB.workspaceRevision).not.toBe(scopeA.workspaceRevision);
    expect(scopeB.handoffs.map(item => item.id)).toEqual([b.id]);
    expect(scopeB.overviewHandoffs.find(item => item.id === b.id).snapshot.card.title).toBe('Detail scope B');
    expect(scopeB.unreadableHandoffs).toEqual(scopeA.unreadableHandoffs);
    const scopeNull = await read(null, scopeB.workspaceRevision);
    expect(scopeNull.detailCardId).toBeNull();
    expect(scopeNull.handoffs.map(item => item.id)).toEqual([noCard.id]);
    expect(scopeNull.handoffs[0].snapshot.queryThread).toEqual(noCard.snapshot.queryThread);
    expect(scopeNull.overviewHandoffs.find(item => item.id === noCard.id).snapshot)
      .toMatchObject({ purpose: 'query', queryThread: noCard.snapshot.queryThread });
    expect(readHandoffs.mock.calls.map(([options]) => options.cardId)).toEqual([undefined, second.id, null]);
    await remote.invokeProductAction({ method: 'getWorkspaceOverview', args: [] });
    expect(readHandoffs).toHaveBeenCalledTimes(3);
    const full = await remote.getWorkspaceRefresh({ revision: scopeNull.workspaceRevision });
    expect(full).not.toHaveProperty('detailCardId');
    expect(full.handoffs).toHaveLength(4);
    expect(remote.browserBridgeMethods.has('getWorkspaceDetail')).toBe(false);
    expect(await remote.invokeBrowserBridge('getWorkspace', [])).not.toHaveProperty('taskDetailScopeCapability');
    await expect(read('', scopeA.workspaceRevision)).rejects.toThrow('invalid-card-id');
    await expect(read(first.id, 'invalid')).rejects.toThrow('invalid-workspace-revision');
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.invokeProductAction({ method: 'getWorkspaceDetail', args: [first.id] })).rejects.toThrow('owner-required');
  });

  it('discards compact history when a second connection changes a task during a scoped read', async () => {
    ensureDefaultOrganization(store);
    const card = store.saveCard({ title: 'Scope with concurrent update' });
    const task = store.createHandoff({ goal: 'Synthetic concurrent task', cardId: card.id,
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const overview = () => remote.invokeProductAction({ method: 'getWorkspaceOverview', args: [] }).then(({ value }) => value);
    await overview();
    const list = store.listHandoffs.bind(store);
    const observer = new DatabaseSync(store.databasePath);
    const spy = vi.spyOn(store, 'listHandoffs').mockImplementationOnce((options) => {
      observer.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run('{', task.id);
      return list(options);
    });
    try {
      const { value } = await remote.invokeProductAction({ method: 'getWorkspaceDetail', args: [card.id] });
      expect(value.handoffs).toEqual([]);
      expect(value.unreadableHandoffs).toEqual([{ handoffId: task.id, goal: task.goal, cardId: card.id, agentId: task.agentId }]);
      expect(spy.mock.calls.map(([options]) => options.cardId)).toEqual([card.id, undefined]);
      observer.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify(task.snapshot), task.id);
      expect((await overview()).overviewHandoffs).toEqual([expect.objectContaining({ id: task.id })]);
    } finally { observer.close(); }
  });

  it('keeps unopened results compact without reusing revisions across sets of opened tasks', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const task = (goal, card = cardId) => store.createHandoff({ goal, cardId: card,
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const first = task('First synthetic task');
    const sibling = task('Unopened synthetic task');
    const unrelated = task('Unrelated synthetic task', store.saveCard({ title: 'Other card' }).id);
    const invalid = task('Unreadable task');
    const result = { summary: 'Complete synthetic result', metrics: [], details: 'A'.repeat(8192) };
    const saveResult = store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?");
    for (const handoff of [first, sibling, unrelated]) saveResult.run(JSON.stringify(result), handoff.id);
    saveResult.run('{', invalid.id);
    const attachSession = store.db.prepare(`UPDATE workbench_handoffs SET execution_session_id=?, execution_request_id=?,
      execution_model_selection_json=? WHERE id=?`);
    for (const handoff of [first, sibling, unrelated, invalid]) {
      attachSession.run('shared-history-session', `execution-${handoff.id}`, JSON.stringify({ source: 'dsh-default' }), handoff.id);
    }
    const read = (...args) => remote.invokeProductAction({ method: 'getWorkspaceTaskHistory', args }).then(({ value }) => value);
    const cold = await read(cardId, [first.id, unrelated.id, invalid.id]);
    expect(cold.handoffs.map(task => task.id)).toEqual([first.id]);
    expect(cold.agentSessionUsages.map(({ taskId }) => taskId)).toEqual([first.id]);
    expect(cold.handoffs[0].execution.result).toEqual(result);
    expect(cold.overviewHandoffs.find(task => task.id === sibling.id).execution.result).toEqual({ summary: result.summary });
    expect(cold.unreadableHandoffs).toEqual([{ handoffId: invalid.id, goal: invalid.goal, cardId: invalid.cardId, agentId: invalid.agentId }]);
    expect(cold.taskHistoryBodyScopeCapability).toBe(true);
    expect(await read(cardId, [invalid.id, first.id, unrelated.id, first.id], cold.workspaceRevision)).toEqual({ unchanged: true });
    const siblingOpen = await read(cardId, [sibling.id], cold.workspaceRevision);
    expect(siblingOpen.handoffs.map(task => task.id)).toEqual([sibling.id]);
    expect(siblingOpen.agentSessionUsages.map(({ taskId }) => taskId)).toEqual([sibling.id]);
    expect(siblingOpen.handoffs[0].execution.result).toEqual(result);
    expect(siblingOpen.workspaceRevision).not.toBe(cold.workspaceRevision);
    const prepare = vi.spyOn(store.db, 'prepare');
    const empty = await read(cardId, []);
    expect(empty.handoffs).toEqual([]);
    expect(empty.agentSessionUsages).toEqual([]);
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('h.execution_started_at AS startedAt'))).toHaveLength(0);
    const opened = await remote.getHandoff(sibling.id);
    expect(opened.agentSessionUsage).toEqual(siblingOpen.agentSessionUsages[0]);
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('h.execution_started_at AS startedAt'))).toHaveLength(0);
    const cardDetail = (await remote.invokeProductAction({ method: 'getWorkspaceDetail', args: [cardId] })).value;
    expect(cardDetail.agentSessionUsages.map(({ taskId }) => taskId).sort()).toEqual([first.id, sibling.id].sort());
    await expect(read(cardId, [{}])).rejects.toThrow('invalid-handoff-ids');
  });

  it('projects full review evidence only for opened history and reads it with an individually opened task', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const otherCardId = store.saveCard({ title: 'Another review card' }).id;
    const saveResult = store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',
      execution_session_id=?,execution_result_json=? WHERE id=?`);
    const saveReview = store.db.prepare(`INSERT INTO workbench_review_requests
      (id,handoff_id,session_id,result_digest,result_summary,risk,rationale,authorization_ref,status,created_at,
       decided_at,decided_by,reason,reviewer_id,review_evidence,review_signature,reviewer_key_fingerprint)
      VALUES (?,?,?,?,?,'ordinary','Synthetic review','fixture','accepted',?,?,'independent','Synthetic decision','reviewer',?,'sig','key')`);
    const task = (label, card, stale = false) => {
      const handoff = store.createHandoff({ goal: label, cardId: card, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
      const result = { summary: `Result for ${label}`, metrics: [] };
      const session = `review-${label}`;
      saveResult.run(stale ? `${session}-replaced` : session, JSON.stringify(result), handoff.id);
      saveReview.run(randomUUID(), handoff.id, session, digestReviewResult(handoff.id, session, result), result.summary,
        handoff.createdAt, handoff.createdAt, `Evidence for ${label}`);
      return handoff;
    };
    const first = task('opened', cardId);
    const sibling = task('unopened', cardId, true);
    const unrelated = task('another card', otherCardId);
    const pending = store.createHandoff({ goal: 'Pending owner review', cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const pendingResult = { summary: 'Waiting for the owner', metrics: [] };
    saveResult.run('pending-review-session', JSON.stringify(pendingResult), pending.id);
    store.db.prepare(`INSERT INTO workbench_review_requests
      (id,handoff_id,session_id,result_digest,result_summary,risk,rationale,status,created_at)
      VALUES (?,?,?,?,?,'important','Synthetic review','pending_user',?)`)
      .run(randomUUID(), pending.id, 'pending-review-session', digestReviewResult(pending.id, 'pending-review-session', pendingResult),
        pendingResult.summary, pending.createdAt);
    const read = async (method, ...args) => (await remote.invokeProductAction({ method, args })).value;
    const history = await read('getWorkspaceTaskHistory', cardId, [first.id, unrelated.id]);
    const byTask = new Map(history.reviewRequests.map(review => [review.handoffId, review]));
    expect(byTask.get(first.id)).toMatchObject({ reviewEvidence: 'Evidence for opened', reviewSignature: 'sig' });
    expect(byTask.get(sibling.id)).toMatchObject({ status: 'accepted', resultBinding: 'stale' });
    expect(byTask.get(sibling.id)).not.toHaveProperty('reviewEvidence');
    expect(byTask.get(unrelated.id)).not.toHaveProperty('reviewEvidence');
    const empty = await read('getWorkspaceTaskHistory', cardId, []);
    expect(empty.reviewRequests).toHaveLength(4);
    expect(empty.reviewRequests.every(item => !Object.hasOwn(item, 'reviewEvidence'))).toBe(true);
    const legacy = await read('getWorkspaceDetail', cardId);
    expect(todoBadgeCount([], empty.reviewRequests)).toBe(1);
    expect(todoBadgeCount([], history.reviewRequests)).toBe(todoBadgeCount([], legacy.reviewRequests));
    expect(legacy.reviewRequests.find(item => item.handoffId === sibling.id)).toMatchObject({
      reviewEvidence: 'Evidence for unopened', resultBinding: 'stale',
    });
    const entry = await read('getTaskHistoryEntry', sibling.id);
    expect(entry.handoff).toMatchObject({ id: sibling.id, cardId });
    expect(entry.reviewRequests).toEqual([legacy.reviewRequests.find(item => item.handoffId === sibling.id)]);
    await expect(read('getTaskHistoryEntry', sibling.id, first.id)).rejects.toThrow('invalid-task-history-entry');
    await expect(remote.invokeBrowserBridge('getTaskHistoryEntry', [sibling.id])).rejects.toThrow('unknown-browser-bridge-method');
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.invokeProductAction({ method: 'getTaskHistoryEntry', args: [sibling.id] })).rejects.toThrow('owner-required');
  });

  it('does not cache a workspace revision or summary from an open transaction', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const task = store.createHandoff({ goal: 'Committed goal', cardId,
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const overview = (...args) => remote.invokeProductAction({ method: 'getWorkspaceOverview', args }).then(({ value }) => value);
    const initial = await overview();
    let uncommitted;
    store.db.exec('BEGIN');
    try {
      store.db.prepare('UPDATE workbench_handoffs SET goal=? WHERE id=?').run('Uncommitted goal', task.id);
      uncommitted = await overview(initial.workspaceRevision);
      expect(uncommitted.overviewHandoffs[0].goal).toBe('Uncommitted goal');
    } finally { store.db.exec('ROLLBACK'); }
    const committed = await overview(uncommitted.workspaceRevision);
    expect(committed.workspaceRevision).not.toBe(uncommitted.workspaceRevision);
    expect(committed.overviewHandoffs[0].goal).toBe('Committed goal');
  });

  it('refreshes after changes in the same connection or a second connection', async () => {
    const initial = await remote.getWorkspace();
    const card = store.saveCard({ title: 'Synthetic card', projectName: 'Synthetic project' });
    const afterLocalWrite = await remote.getWorkspaceRefresh({ revision: initial.workspaceRevision });
    expect(afterLocalWrite.workspaceRevision).not.toBe(initial.workspaceRevision);
    expect(afterLocalWrite.cards).toEqual([expect.objectContaining({ id: card.id, title: 'Synthetic card' })]);

    const second = new DatabaseSync(store.databasePath);
    try {
      second.prepare('UPDATE workbench_cards SET title=? WHERE id=?').run('Second connection', card.id);
    } finally {
      second.close();
    }
    const afterExternalWrite = await remote.getWorkspaceRefresh({ revision: afterLocalWrite.workspaceRevision });
    expect(afterExternalWrite.workspaceRevision).not.toBe(afterLocalWrite.workspaceRevision);
    expect(afterExternalWrite.cards[0].title).toBe('Second connection');
  });

  it('keeps other tasks readable when one saved result is invalid, including refresh after repair', async () => {
    ensureDefaultOrganization(store);
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const createTask = (goal) => store.createHandoff({ goal, cardId, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const healthy = createTask('Synthetic healthy task');
    const damaged = createTask('Synthetic damaged task');
    const resultJson = JSON.stringify({ summary: 'Synthetic completed result', metrics: [] });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed', execution_session_id=?, execution_result_json=? WHERE id=?`)
      .run(randomUUID(), resultJson, damaged.id);
    const review = await remote.createReviewRequest({ handoffId: damaged.id, risk: 'important', rationale: 'Synthetic review' });
    const initial = await remote.getWorkspace();
    const writeResult = store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?');
    writeResult.run('{"secret":"damaged"', damaged.id);

    const refreshed = await remote.getWorkspaceRefresh({ revision: initial.workspaceRevision });
    expect(refreshed.workspaceRevision).not.toBe(initial.workspaceRevision);
    expect(refreshed.handoffs.map(({ id }) => id)).toEqual([healthy.id]);
    expect(refreshed.unreadableHandoffs).toEqual([{ handoffId: damaged.id, goal: damaged.goal, cardId, agentId: damaged.agentId }]);
    expect(refreshed.reviewRequests).toContainEqual(expect.objectContaining({ id: review.id, resultBinding: 'stale' }));
    expect(await remote.getWorkspace()).toEqual(refreshed);
    expect(await remote.getWorkspaceRefresh({ revision: refreshed.workspaceRevision })).toEqual({ unchanged: true });
    const { value: overview } = await remote.invokeProductAction({ method: 'getWorkspaceOverview', args: [] });
    expect(overview.overviewHandoffs.map(({ id }) => id)).toEqual([healthy.id]);
    expect(overview.unreadableHandoffs).toEqual(refreshed.unreadableHandoffs);
    expect(overview.reviewRequests).toContainEqual(expect.objectContaining({ id: review.id, resultBinding: 'stale' }));
    expect(await remote.invokeBrowserBridge('getWorkspace', [])).toMatchObject({ unreadableHandoffs: refreshed.unreadableHandoffs });
    await expect(remote.getHandoff(damaged.id)).rejects.toThrow(SyntaxError);
    await expect(remote.decideReviewRequest({ id: review.id, decision: 'accept', reason: 'Synthetic decision' })).rejects.toThrow('review-result-stale');
    expect(store.db.prepare('SELECT execution_result_json AS result FROM workbench_handoffs WHERE id=?').get(damaged.id).result).toBe('{"secret":"damaged"');

    writeResult.run(resultJson, damaged.id);
    const repaired = await remote.getWorkspaceRefresh({ revision: refreshed.workspaceRevision });
    expect(repaired.unreadableHandoffs).toEqual([]);
    expect(repaired.handoffs.find(({ id }) => id === damaged.id)?.execution.result).toEqual(JSON.parse(resultJson));
  });

  it('preserves linked task identities without reading invalid snapshots or session model selections again', async () => {
    ensureDefaultOrganization(store);
    const product = await createDesktopProduct({ store, stateDir });
    try {
      const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
      const cardId = 'dsh-workbench-default-card-v1-workbench';
      const patrol = product.ceoManualOperations.runManualPatrol();
      const candidate = store.exploreTopic({ topic: '内容互动', mode: 'synthetic' }).candidates[0];
      const topicHandoff = product.topicCandidateHandoff.create(candidate.id, cardId);
      const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: 'Synthetic attribution target' });
      const unlinkedTarget = store.saveUnassignedTarget({ requestId: randomUUID(), goal: 'Synthetic unlinked target' });
      const earlierAttribution = product.unassignedTargetHandoff.createAttributionHandoff(target.id);
      store.updateUnassignedTargetCard({ targetId: target.id, cardId, expectedCardId: null });
      store.updateUnassignedTargetCard({ targetId: target.id, cardId: null, expectedCardId: cardId });
      const attribution = product.unassignedTargetHandoff.createAttributionHandoff(target.id);
      expect(attribution.id).not.toBe(earlierAttribution.id);
      store.updateUnassignedTargetCard({ targetId: target.id, cardId, expectedCardId: null });
      const handoff = product.unassignedTargetHandoff.create(target.id);
      store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id IN (?,?,?)')
        .run('{', handoff.id, attribution.id, topicHandoff.id);
      store.db.prepare('UPDATE workbench_handoffs SET execution_model_selection_json=?, execution_session_id=?, execution_request_id=? WHERE id=?')
        .run('{', randomUUID(), randomUUID(), patrol.analysisHandoffId);

      const prepare = vi.spyOn(store.db, 'prepare');
      const workspace = await owner.getWorkspace();
      const linkQueries = prepare.mock.calls.filter(([sql]) => /workbench_(?:unassigned_target_(?:attribution_)?handoffs|topic_candidate_handoffs)\b/.test(sql));
      expect(linkQueries).toHaveLength(2);
      expect(workspace.unreadableHandoffs.map(({ handoffId }) => handoffId).sort())
        .toEqual([handoff.id, attribution.id, topicHandoff.id, patrol.analysisHandoffId].sort());
      expect(workspace.unassignedTargets).toContainEqual(expect.objectContaining({
        id: target.id, handoffId: handoff.id, attributionHandoffId: attribution.id, attributionHandoffIds: [attribution.id, earlierAttribution.id],
      }));
      expect(workspace.unassignedTargets).toContainEqual(expect.objectContaining({
        id: unlinkedTarget.id, handoffId: null, attributionHandoffId: null, attributionHandoffIds: [],
      }));
      expect(workspace.ceoManualPatrol).toMatchObject({ id: patrol.id, analysisHandoffId: patrol.analysisHandoffId, analysisHandoffStatus: null });
      expect(workspace.ceoManualReviewHandoff).toBeNull();
      expect(workspace.topicCandidates).toContainEqual(expect.objectContaining({ id: candidate.id, handoffId: topicHandoff.id }));
      expect(workspace.topicCandidates.some(({ id, handoffId }) => id !== candidate.id && handoffId === null)).toBe(true);
      expect(workspace.agentSessionUsages).toEqual([]);
      expect(() => product.unassignedTargetHandoff.create(target.id)).toThrow(SyntaxError);
      expect(() => store.listAgentSessionUsages()).toThrow(SyntaxError);
    } finally {
      await product.close();
    }
  });

  it('checks time-sensitive permissions and periodically rereads runtime state without writes', async () => {
    const initialTime = Date.now();
    let now = initialTime;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(store, 'listNativeTextAuthorizations').mockImplementation(() => [{
      expiresAt: initialTime + 1_000, status: now >= initialTime + 1_000 ? 'expired' : 'active',
    }]);
    const initial = await remote.getWorkspace();
    expect(initial.workspaceAuthorizationExpiresAt).toBe(initialTime + 1_000);
    now = initialTime + 1_001;
    const expired = await remote.getWorkspaceRefresh({ revision: initial.workspaceRevision });
    expect(expired.nativeTextAuthorizations[0].status).toBe('expired');
    expect(expired.workspaceAuthorizationExpiresAt).toBeNull();
    expect(expired.workspaceRevision).not.toBe(initial.workspaceRevision);

    now += 15_000;
    const rechecked = await remote.getWorkspaceRefresh({ revision: expired.workspaceRevision });
    expect(rechecked.workspaceRevision).not.toBe(expired.workspaceRevision);
  });

  it('checks Owner on every conditional request and leaves the bridge surface unchanged', async () => {
    const { workspaceRevision } = await remote.getWorkspace();
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.getWorkspaceRefresh({ revision: workspaceRevision })).rejects.toThrow('owner-required');
    await expect(remote.getWorkspaceRefresh({ revision: 'invalid' })).rejects.toThrow('invalid-workspace-revision');
    expect(remote.browserBridgeMethods.has('getWorkspaceRefresh')).toBe(false);
  });
});
