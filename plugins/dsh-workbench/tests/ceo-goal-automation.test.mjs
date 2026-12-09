import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it } from 'vitest';
import { CeoGoalPlan } from '../src/client/CeoGoalPlan.jsx';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { HandoffExecutor, buildExecutionPrompt, parseExecutionOutput } from '../src/host/execution.mjs';
import { PREVIEW_HR_AGENT_ID } from '../src/host/preview-company-roles.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { canExecuteCeoSpecialty, ceoGoalRequiresDecision, ceoGoalRouting } from '../src/host/ceo-goal-routing.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { DEFAULT_PROJECT_MANAGER_AGENT_ID } from '../src/shared/default-organization.mjs';
import { registerOperatingProjectForCard } from '../src/host/operations-workspace.mjs';

const fixtures = [];
const model = 'fixed-model';

async function fixture({ stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-automatic-handoff-')), starts = [] } = {}) {
  const store = new WorkbenchStore(stateDir);
  const context = { stateDir, store };
  fixtures.push(context);
  ensureDefaultOrganization(store);
  const workspacePath = fs.realpathSync.native(stateDir);
  const workspaceSelection = { workspaceId: 'isolated-workspace', workspacePath, workspaceCanonicalPath: workspacePath,
    permissionPreset: 'workspace-write', presetSpec: { sandbox: 'workspace-write', approval: 'ask' } };
  const nativeSessionSettings = {
    matches: (input) => input?.workspaceId === workspaceSelection.workspaceId && input.workspaceCanonicalPath === workspacePath,
    bind: ({ workspaceId, permissionPreset }) => {
      expect({ workspaceId, permissionPreset }).toEqual({ workspaceId: workspaceSelection.workspaceId, permissionPreset: 'workspace-write' });
      return workspaceSelection;
    },
  };
  const product = await createDesktopProduct({ store, stateDir, nativeSessionSettings, getModelCatalog: async () => ({
    default: { provider: 'fixed-provider', model },
    groups: [{ id: 'fixed-provider', name: 'Fixed', models: [{ id: model, name: 'Fixed' }] }],
  }) });
  context.product = product;
  store.setExecutionConcurrency(4);
  const executor = {
    isNativeExecutionReady: () => true,
    start(handoffId) {
      const authorization = store.getNativeTextAuthorization(handoffId);
      expect(authorization).toMatchObject({ status: 'active', provider: 'fixed-provider', model, allowArchiveExcerpts: false });
      store.queueHandoffExecution(handoffId);
      const requestId = randomUUID();
      const sessionId = `session-${randomUUID()}`;
      const task = store.claimNextQueuedExecution(requestId, sessionId, handoffId);
      expect(task.id).toBe(handoffId);
      store.setHandoffExecutionModelSelection(handoffId, requestId, sessionId, authorization.modelSelection);
      store.recordAgentSession({ employeeId: task.agentId, taskId: task.id, sessionId, modelSelection: authorization.modelSelection,
        scopeDigest: createHash('sha256').update(task.id).digest('hex') });
      store.markHandoffPromptIntent(task.id, requestId, sessionId, authorization.authorizationId);
      store.markHandoffRunning(task.id);
      starts.push(task.id);
      return store.getHandoff(task.id);
    },
  };
  product.attachExecutor(executor);
  const call = (method, input) => product.invokeOwnerAction(method, [input]);
  const save = goal => call('saveCeoPlanningTarget', { requestId: randomUUID(), goal });
  const begin = targetId => call('beginCeoGoal', { targetId });
  const read = targetId => call('getCeoGoalPlan', { targetId });
  const complete = async (id, response) => {
    const task = store.getHandoff(id);
    const { sessionId, requestId } = task.execution;
    const output = parseExecutionOutput(JSON.stringify(response), task.snapshot, store.getNativeReviewResultSummaryLimit(id, sessionId, requestId));
    product.completeNativeExecutionResult(id, task.execution.sessionId, output, task.execution.requestId);
    await product.onHandoffTerminal(id);
  };
  const restart = async () => {
    await product.close();
    store.close();
    fixtures.splice(fixtures.indexOf(context), 1);
    return fixture({ stateDir, starts });
  };
  return { store, starts, begin, save, read, complete, call, workspaceSelection, product, executor, restart };
}

afterEach(async () => {
  for (const { product, store, stateDir } of fixtures.splice(0)) {
    await product?.close();
    store.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

const oneStep = [{ title: '完成本次交付', checks: ['覆盖已确认的目标'] }];

it.each([
  ['给 AI一人公司写 PowerShell 函数。只交源码正文，不读取文件，不写入文件，不运行。', true],
  ['在新业务「Windows 试用包脚本支持」里写一段 PowerShell 示例脚本来比对 ZIP 的 SHA-256。已有维护者给出的摘要，只校验并输出是否匹配。只提供代码片段，不用落盘，不运行。', true],
  ['给 AI一人公司写 PowerShell 函数。只提供代码片段，不用落盘，不运行，先在仓库里读取校验规则。', false],
  ['给 AI一人公司写 PowerShell 函数。只提供代码片段，不用落盘，不运行，再查阅最新接口说明。', false],
  ['给 AI一人公司写 PowerShell 函数。只提供代码片段，不用落盘，不运行，但先在终端执行已有测试。', false],
  ['给 AI一人公司写一页公开安装说明，只交正文，不调用工具。', true],
  ['给 AI一人公司写 PowerShell 函数。只交源码正文，先查阅最新接口说明，不读取文件，不写入文件，不运行。', false],
  ['给 AI一人公司写 PowerShell 函数。只交源码正文。', false],
])('binds tool-free execution only to an explicit text-only request (%s)', async (goal, expected) => {
  const { store, save, begin, read, complete, product } = await fixture();
  const developer = await store.createAgent({ name: '软件开发 Agent' });
  const target = await save(goal);
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿用当前业务', cardRef: 'C1',
    ownerId: developer.id, steps: oneStep });
  const assigned = await read(target.id);
  const handoff = store.getHandoff(assigned.receipt.firstTaskId);
  const authorization = store.getNativeTextAuthorization(handoff.id);
  expect(authorization.goalWorkflowStage?.toolFreeExecutor === true).toBe(expected);
  if (expected) {
    await expect(product.authorizeNativeToolOperation({ handoffId: handoff.id, employeeId: handoff.agentId,
      sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
      toolName: 'workbench_manage_goal_workflow', operation: 'read' })).resolves.toBe(false);
    await complete(handoff.id, { version: 1, summary: '固定测试正文', metrics: [] });
    const review = store.getHandoff((await read(target.id)).executionProgress.handoffId);
    const context = createGoalWorkflowService(store).getTaskContextForPrompt({
      handoff: review, sessionId: review.execution.sessionId, requestId: review.execution.requestId,
    });
    expect(context.includes('末尾空格或换行')).toBe(goal.includes('PowerShell'));
  }
});

it('leaves saved goals idle and deduplicates CEO start, then dispatches and launches without an Owner step', async () => {
  const { store, save, begin, read, complete, starts, product } = await fixture();
  expect(store.listAgents()).toHaveLength(5);
  const target = await save('替 AI一人公司 整理三条公开发布说明要点');
  expect((await read(target.id)).status).toBe('idle');
  const [first, duplicate] = await Promise.all([begin(target.id), begin(target.id)]);
  expect(first).toMatchObject({ status: 'working', progress: { phase: 'running', sessionId: expect.any(String) } });
  expect(store.listUnassignedTargets({ includeHandoffIds: true }).find(row => row.id === target.id))
    .toMatchObject({ ceoActiveStage: 'planning' });
  expect(duplicate.handoffId).toBe(first.handoffId);
  expect(starts).toEqual([first.handoffId]);
  await complete(first.handoffId, { kind: 'existing', reason: '沿用已有项目', cardRef: 'C1', steps: oneStep });
  const dispatched = await read(target.id);
  expect(dispatched).toMatchObject({ status: 'applied', automation: { status: 'in-progress' },
    receipt: { firstTaskId: expect.any(String) }, executionProgress: { phase: 'running', sessionId: expect.any(String) } });
  expect(starts).toEqual([first.handoffId, dispatched.receipt.firstTaskId]);
  expect(store.listUnassignedTargets({ includeHandoffIds: true }).find(row => row.id === target.id)).not.toHaveProperty('ceoActiveStage');
  expect(store.db.prepare('SELECT max_dispatches,max_model_requests FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?')
    .get(dispatched.receipt.handoffId)).toMatchObject({ max_dispatches: 4, max_model_requests: 8 });
  const taskId = dispatched.receipt.firstTaskId;
  expect(store.getNativeTextAuthorization(taskId).maxModelRequests).toBe(7);
  expect(dispatched.tokens).toMatchObject({ requests: 0, knownRequests: 0, usage: null });
  const { sessionId, requestId } = store.getHandoff(taskId).execution;
  const request = () => product.authorizeNativeModelRequest({ attemptId: randomUUID(), sessionId, requestId, provider: 'fixed-provider', model });
  const firstRequest = await request();
  expect(firstRequest).toMatchObject({ authorized: true, modelRequest: 1 });
  const attemptId = randomUUID();
  expect(store.recordNativeModelUsageAttempt({ attemptId, binding: { handoffId: taskId, sessionId, requestId,
    authorizationId: store.getNativeTextAuthorization(taskId).authorizationId, modelRequest: firstRequest.modelRequest,
    provider: 'fixed-provider', model } })).toBe(true);
  expect(store.recordNativeModelUsageChunk(attemptId, { inputTokens: 20, outputTokens: 10, totalTokens: 30 })).toBe(true);
  expect(store.finishNativeModelUsageAttempt(attemptId, { finish: 'completed' })).toBe(true);
  for (let index = 1; index < 7; index++) expect(await request()).toMatchObject({ authorized: true, modelRequest: index + 1 });
  expect(await request()).toMatchObject({ authorized: false });
  await complete(taskId, { version: 1, summary: '合成交付内容', metrics: [] });
  const review = await read(target.id);
  expect(review.tokens).toMatchObject({ requests: 7, knownRequests: 1, status: 'partial',
    usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    stages: [{ handoffId: taskId, label: '完成本次交付 · 第 1 轮执行', requests: 7, knownRequests: 1 }],
  });
  expect(review.executionProgress).toMatchObject({ phase: 'running', agentName: '任务拆分与验收 Agent', sessionId: expect.any(String) });
  expect(store.getNativeTextAuthorization(review.executionProgress.handoffId).maxModelRequests).toBe(1);
  const reviewHandoff = store.getHandoff(review.executionProgress.handoffId);
  const context = createGoalWorkflowService(store).getTaskContextForPrompt({ handoff: reviewHandoff,
    sessionId: reviewHandoff.execution.sessionId, requestId: reviewHandoff.execution.requestId });
  expect(JSON.parse(context.split('\n')[1])).toMatchObject({
    role: 'reviewer', goal: target.goal, result: { summary: '合成交付内容' },
    acceptanceItems: expect.arrayContaining([expect.objectContaining({ criterion: expect.stringContaining('原始交办核对') })]),
  });
  expect(context).toContain('用户交办原文');
  expect(context).toContain('产品名、入口、状态、计数和复试建议须有依据');
  expect(context).toContain('分别核对适用阶段、触发条件和随后的动作');
  expect(context).toContain('冲突时引用冲突的两处原句');
  expect(context).toContain('「原始交办核对」项只在 acceptanceItems 已列出时填写');
  expect(context).toContain('工作台收到本回合的最终答复后会登记决定');
  expect(context).toContain('不调用工具');
  expect(context).not.toContain('workbench_manage_goal_workflow');
  expect(context).not.toContain('fileVersion');
  expect(starts).toHaveLength(3);
  expect(await product.authorizeNativeModelRequest({ attemptId: randomUUID(), sessionId: reviewHandoff.execution.sessionId,
    requestId: reviewHandoff.execution.requestId, provider: 'fixed-provider', model })).toMatchObject({ authorized: true });
  expect(await read(target.id)).toMatchObject({ automation: { status: 'in-progress', reason: null },
    executionProgress: { role: 'reviewer', phase: 'running' } });
  store.db.prepare('UPDATE workbench_native_text_authorizations SET expires_at=? WHERE handoff_id=?')
    .run(Date.now() - 1, reviewHandoff.id);
  const expired = createGoalWorkflowService(store).getTaskContextForPrompt({ handoff: reviewHandoff,
    sessionId: reviewHandoff.execution.sessionId, requestId: reviewHandoff.execution.requestId });
  expect(JSON.parse(expired.split('\n')[1])).not.toHaveProperty('goal');
  store.failHandoffExecution(reviewHandoff.id, 'DSH 回合已结束，未收到任务结果正文。', 'failed',
    { reasonKind: 'completed', code: 'RESULT_TEXT_MISSING', retry: null, maxRetries: null });
  await product.onHandoffTerminal(reviewHandoff.id);
  expect(await read(target.id)).toMatchObject({ automation: { status: 'blocked', reason: 'stage-failed' },
    executionProgress: { role: 'reviewer', phase: 'failed', resultMissing: true, sessionId: reviewHandoff.execution.sessionId } });
  expect(store.getHandoff(taskId).execution.result).toMatchObject({ summary: '合成交付内容' });
  expect(starts).toHaveLength(3);
});

it('uses the chosen Douyin measurements throughout planning, execution and review after refresh and retry', async () => {
  const { store, call, read, begin, complete, starts } = await fixture();
  const card = store.saveCard({ title: '合成后台复盘项目', projectName: '合成后台复盘项目', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  const other = store.saveCard({ title: '其他合成项目', projectName: '其他合成项目', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  await call('addOperatingProjectCapability', { cardId: card.id, capability: 'douyin' });
  const importSnapshot = (cardId, accountIdentity, hour, playCount) => call('importDouyinObservation', { cardId, accountIdentity, kind: 'manual', data: {
    sourceLabel: '合成创作者后台', observedAt: `2026-11-10T${hour}:00:00+08:00`, audiencePeriod: '2026-11-03 至 2026-11-09',
    audience: { totalFollowers: 954321 }, works: [{ workId: 'same-work-id', title: '合成作品', releaseDate: '2026-11-09',
      metrics: { playCount, followersGained: 0, likeCount: 319876 } }],
  } });
  const first = (await importSnapshot(card.id, null, '11', 1234)).snapshot;
  const unrelated = (await importSnapshot(other.id, null, '11', 912345)).snapshot;
  const input = { requestId: randomUUID(), goal: '按所选抖音快照复盘', cardId: card.id, capability: 'douyin', sourceSnapshotId: first.id };
  const target = await call('saveProjectCeoTarget', input);
  const evidence = { id: first.id, kind: 'manual', capturedAt: first.observedAt, coverage: 'imported_rows_only', sourceLabel: '合成创作者后台',
    works: [{ workId: 'same-work-id', title: '合成作品', releaseDate: '2026-11-09',
      metrics: { 播放量: '1234', 作品带来关注: '0', 收藏: null, 转发: null, 评论: null } }] };
  expect((await read(target.id)).scope.operating).toMatchObject({ cardId: card.id, source: first.accountIdentity, sourceSnapshotId: first.id,
    evidence: [evidence] });
  const ceo = await begin(target.id);
  const ceoPrompt = buildExecutionPrompt(store.getHandoff(ceo.handoffId).snapshot);
  const operatingLine = ceoPrompt.split('\n').find(line => line.startsWith('来源项目能力与已保存观察依据：'));
  expect(JSON.parse(operatingLine.slice('来源项目能力与已保存观察依据：'.length, operatingLine.indexOf('。据此核对缺项'))).evidence)
    .toEqual([evidence]);
  const newer = (await importSnapshot(card.id, first.accountIdentity, '12', 874321)).snapshot;
  expect(await call('saveProjectCeoTarget', input)).toMatchObject({ id: target.id });
  expect(() => call('saveProjectCeoTarget', { ...input, sourceSnapshotId: newer.id })).toThrow('request-id-conflict');
  expect(() => call('saveProjectCeoTarget', { ...input, requestId: randomUUID(), sourceSnapshotId: unrelated.id }))
    .toThrow('douyin-source-snapshot-unavailable');
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿原项目核对作品', cardRef: 'C1',
    ownerId: DEFAULT_PROJECT_MANAGER_AGENT_ID, steps: oneStep });
  const assigned = await read(target.id);
  expect(assigned).toMatchObject({ status: 'applied', receipt: { cardId: card.id, firstTaskId: expect.any(String) } });
  const observation = { cardId: card.id, accountIdentity: first.accountIdentity, ...evidence };
  expect(store.getHandoff(assigned.receipt.handoffId).snapshot.douyinObservation).toEqual(observation);
  const taskContext = id => {
    const handoff = store.getHandoff(id);
    return createGoalWorkflowService(store).getTaskContextForPrompt({ handoff, ...handoff.execution });
  };
  const executionPrompt = taskContext(assigned.receipt.firstTaskId);
  await complete(assigned.receipt.firstTaskId, { version: 1, summary: '播放 1234，作品带来关注 0，收藏无记录。', metrics: [] });
  const review = await read(target.id);
  expect(review.executionProgress).toMatchObject({ role: 'reviewer', phase: 'running' });
  const reviewPrompt = taskContext(review.executionProgress.handoffId);
  for (const prompt of [executionPrompt, reviewPrompt]) {
    expect(JSON.parse(prompt.split('\n').find(line => line.startsWith('{"rootHandoffId"'))).douyinObservation).toEqual(observation);
    expect(prompt).toContain('null 表示缺项');
  }
  for (const prompt of [ceoPrompt, executionPrompt, reviewPrompt]) {
    for (const excluded of [newer.id, unrelated.id, '874321', '912345', '954321', '319876']) expect(prompt).not.toContain(excluded);
  }
  expect(await begin(target.id)).toMatchObject({ receipt: assigned.receipt });
  expect(starts).toEqual([ceo.handoffId, assigned.receipt.firstTaskId, review.executionProgress.handoffId]);
  expect(store.db.prepare('SELECT count(*) AS n FROM workbench_unassigned_targets').get().n).toBe(1);
});

it('uses the original stable project for a source requirement, human resources review and idempotent approval', async () => {
  const { store, starts, complete, call, read, begin } = await fixture();
  const projectName = '同名合成项目';
  const card = store.saveCard({ title: projectName, projectName, responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  const other = store.saveCard({ title: projectName, projectName, responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  registerOperatingProjectForCard(store, card.id);
  registerOperatingProjectForCard(store, other.id);
  const neighbor = await store.createAgent({ name: '另一同名项目成员', projectName });
  const input = { requestId: randomUUID(), cardId: card.id, capability: 'github', goal: '读取 GitHub 发行并整理摘要' };
  const target = await call('saveProjectCeoTarget', input);
  expect(await call('saveProjectCeoTarget', input)).toMatchObject({ id: target.id, cardId: card.id });
  expect(() => call('saveProjectCeoTarget', { ...input, cardId: other.id })).toThrow('request-id-conflict');
  expect(starts).toEqual([]);
  const ceo = await begin(target.id);
  expect(ceo.scope.cards.map(item => item.id)).toEqual([card.id]);
  expect(ceo.scope.members.map(item => item.id)).not.toContain(neighbor.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿原项目核对来源', cardRef: 'C1', ownerId: DEFAULT_PROJECT_MANAGER_AGENT_ID, steps: oneStep });
  const pending = await read(target.id);
  expect(pending.automation.status).toBe('staffing');
  const hr = store.getHandoff(pending.staffingProgress.handoffId);
  expect(hr.snapshot.ceoStaffingScope.capability).toMatchObject({ cardId: card.id, capability: 'github', kind: 'module', ready: false });
  const candidate = hr.snapshot.ceoStaffingScope.candidates.find(item => item.id === DEFAULT_PROJECT_MANAGER_AGENT_ID);
  await complete(hr.id, { agentRef: candidate.ref, reason: '原项目已有负责人，需要添加 GitHub 观察模块' });
  const blocked = await read(target.id);
  expect(blocked.automation).toMatchObject({ reason: 'operating-capability-required', capability: { cardId: card.id, capability: 'github' } });
  const approval = { targetId: target.id, handoffId: ceo.handoffId, proposalDigest: blocked.proposalDigest, cardId: card.id, capability: 'github' };
  await expect(call('approveCeoOperatingCapability', { ...approval, cardId: other.id })).rejects.toThrow('ceo-plan-capability-changed');
  const added = await call('approveCeoOperatingCapability', approval);
  expect(added).toMatchObject({ status: 'applied', receipt: { targetId: target.id, cardId: card.id, handoffId: expect.any(String) },
    automation: { reason: 'github-source-required' } });
  expect(await call('approveCeoOperatingCapability', approval)).toMatchObject({ receipt: added.receipt });
  expect(store.db.prepare('SELECT card_id FROM workbench_operating_capabilities WHERE capability=?').all('github')).toEqual([{ card_id: card.id }]);
  expect(starts).toEqual([ceo.handoffId, hr.id]);
});

it.each([false, true])('keeps the original project paused when its repository or reviewer is out of scope (%s)', async sourceChanged => {
  const { store, starts, complete, call, read, begin } = await fixture();
  const projectName = '同名来源复核';
  const card = store.saveCard({ title: projectName, projectName, responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  const other = store.saveCard({ title: projectName, projectName, responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  registerOperatingProjectForCard(store, card.id);
  registerOperatingProjectForCard(store, other.id);
  await call('addOperatingProjectCapability', { cardId: card.id, capability: 'github' });
  if (!sourceChanged) {
    store.db.prepare("UPDATE agents SET status='disabled' WHERE project_name IS NULL AND role_label='任务拆分与验收'").run();
    const unrelated = await store.createAgent({ name: '另一同名项目审核岗', projectName });
    store.db.prepare("UPDATE agents SET role_label='任务拆分与验收' WHERE id=?").run(unrelated.id);
    store.saveCard({ ...other, responsibleAgentId: unrelated.id });
  }
  const binding = randomUUID(), at = new Date().toISOString(), observationId = randomUUID();
  store.db.prepare(`INSERT INTO workbench_github_project_bindings (binding_id,project_id,project_card_id,repository_owner,repository_name,
    status,traffic_permission,last_success_at,last_error,created_at,updated_at) VALUES(?,?,?,'synthetic','original','active',0,?,NULL,?,?)`)
    .run(binding, card.id, card.id, at, at, at);
  store.db.prepare(`INSERT INTO workbench_github_project_observations (observation_id,binding_id,project_id,project_card_id,repository_owner,
    repository_name,metric,captured_at,payload_json) VALUES(?,?,?,?,'synthetic','original','releases',?,'[]')`)
    .run(observationId, binding, card.id, card.id, at);
  const target = await call('saveProjectCeoTarget', { requestId: randomUUID(), cardId: card.id, capability: 'github',
    goal: '读取 GitHub 发行并输出简报' });
  const ceo = await begin(target.id);
  expect(ceo.scope.operating).toMatchObject({ cardId: card.id, source: 'synthetic/original', evidence: [{ id: observationId, capturedAt: at }] });
  if (sourceChanged) store.db.prepare("UPDATE workbench_github_project_bindings SET repository_name='other' WHERE binding_id=?").run(binding);
  await complete(ceo.handoffId, { kind: 'existing', reason: '原卡内安排', cardRef: 'C1', ownerId: DEFAULT_PROJECT_MANAGER_AGENT_ID, steps: oneStep });
  const result = await read(target.id);
  expect(result).toMatchObject({ status: 'applied', receipt: { cardId: card.id, firstTaskId: null },
    automation: { reason: sourceChanged ? 'operating-source-changed' : 'independent-reviewer-required' } });
  expect(starts).toEqual([ceo.handoffId]);
});

it('keeps the GitHub observations selected before refresh and binds retries to the same evidence', async () => {
  const { store, call, read, begin, complete, starts, product, restart } = await fixture();
  const card = store.saveCard({ title: '合成发布复盘', projectName: '合成发布复盘', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  const other = store.saveCard({ title: '合成发布复盘', projectName: '合成发布复盘', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  for (const projectCard of [card, other]) {
    registerOperatingProjectForCard(store, projectCard.id);
    await call('addOperatingProjectCapability', { cardId: projectCard.id, capability: 'github' });
  }
  const at = '2026-12-09T03:00:00.000Z', later = '2026-12-09T03:05:00.000Z';
  const addBinding = projectCard => {
    const id = randomUUID();
    store.db.prepare(`INSERT INTO workbench_github_project_bindings (binding_id,project_id,project_card_id,repository_owner,repository_name,
      status,traffic_permission,last_success_at,last_error,created_at,updated_at) VALUES(?,?,?,'synthetic','release','active',1,?,NULL,?,?)`)
      .run(id, projectCard.id, projectCard.id, later, at, later);
    return id;
  };
  const binding = addBinding(card), otherBinding = addBinding(other);
  const addObservation = (projectCard, bindingId, time, metric = 'releases') => {
    const id = randomUUID();
    const tag = time === at ? 'v0.1.73' : 'v0.1.76';
    const data = metric === 'releases' ? [{ id: time === at ? 73 : 76, tag, url: 'https://github.com/synthetic/release/releases/tag/' + tag,
      publishedAt: time, title: '仅本地标题' }] : {
      window: 'last-14-days', views: [], clones: [], viewCount: 17, uniqueVisitors: 8, cloneCount: 0, uniqueCloners: 0,
    };
    store.db.prepare(`INSERT INTO workbench_github_project_observations (observation_id,binding_id,project_id,project_card_id,
      repository_owner,repository_name,metric,captured_at,payload_json) VALUES(?,?,?,?,'synthetic','release',?,?,?)`)
      .run(id, bindingId, projectCard.id, projectCard.id, metric, time, JSON.stringify(data));
    return id;
  };
  const original = addObservation(card, binding, at);
  const foreign = addObservation(other, otherBinding, at);
  const traffic = addObservation(card, binding, at, 'traffic');
  const fresh = addObservation(card, binding, later);
  expect((await call('getGitHubProjectObservations', { bindingId: binding })).metrics.releases.id).toBe(fresh);
  const input = { requestId: randomUUID(), cardId: card.id, capability: 'github', goal: '请按已选证据写三句复盘',
    githubSource: { repository: 'synthetic/release', observationIds: [original, traffic] } };
  expect(() => call('saveProjectCeoTarget', { ...input, githubSource: { ...input.githubSource, observationIds: [foreign] } }))
    .toThrow('github-suggestion-source-unavailable');
  expect(() => call('saveProjectCeoTarget', { ...input, githubSource: { ...input.githubSource, repository: 'synthetic/wrong' } }))
    .toThrow('github-suggestion-source-unavailable');
  const saved = await call('saveProjectCeoTarget', input);
  expect(await call('saveProjectCeoTarget', input)).toMatchObject({ id: saved.id, cardId: card.id });
  expect(() => call('saveProjectCeoTarget', { ...input, githubSource: { ...input.githubSource, observationIds: [fresh] } }))
    .toThrow('request-id-conflict');
  const setTraffic = (enabled, currentStore = store) => currentStore.db.prepare('UPDATE workbench_github_project_bindings SET traffic_permission=? WHERE binding_id=?')
    .run(Number(enabled), binding);
  setTraffic(false);
  const beforePlanning = await begin(saved.id);
  expect(beforePlanning).toMatchObject({ status: 'prepared', automation: { reason: 'github-source-required' } });
  expect(starts).toEqual([]);
  setTraffic(true);
  const ceo = await begin(saved.id);
  expect(ceo.handoffId).toBe(beforePlanning.handoffId);
  const picked = [
    { id: original, capturedAt: at, metric: 'releases', facts: [{ id: 73, tag: 'v0.1.73', publishedAt: at,
      url: 'https://github.com/synthetic/release/releases/tag/v0.1.73' }] },
    { id: traffic, capturedAt: at, metric: 'traffic', facts: { window: 'last-14-days', viewCount: 17, uniqueVisitors: 8,
      cloneCount: 0, uniqueCloners: 0 } },
  ];
  expect(ceo.scope.operating).toMatchObject({ cardId: card.id, source: 'synthetic/release', githubSource: input.githubSource, evidence: picked });
  expect(buildExecutionPrompt(store.getHandoff(ceo.handoffId).snapshot)).not.toContain('仅本地标题');

  setTraffic(false);
  expect(() => call('saveProjectCeoTarget', { ...input, requestId: randomUUID() })).toThrow('github-suggestion-source-unavailable');
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿原卡复盘', cardRef: 'C1', ownerId: DEFAULT_PROJECT_MANAGER_AGENT_ID, steps: oneStep });
  const result = await read(saved.id);
  expect(result).toMatchObject({ status: 'applied', receipt: { cardId: card.id, firstTaskId: null },
    automation: { reason: 'github-source-required' }, operating: { githubSource: input.githubSource, evidence: picked } });
  expect(await call('saveProjectCeoTarget', input)).toMatchObject({ id: saved.id, cardId: card.id });
  expect(starts).toEqual([ceo.handoffId]);

  setTraffic(true);
  const running = await begin(saved.id);
  expect(running.receipt.handoffId).toBe(result.receipt.handoffId);
  const child = store.getHandoff(running.receipt.firstTaskId);
  const taskContext = (handoff, currentProduct = product) => currentProduct.getGoalWorkflowTaskContext({ handoff,
    sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId });
  const packet = (handoff, currentProduct) => JSON.parse(taskContext(handoff, currentProduct).split('\n').find(line => line.startsWith('{"rootHandoffId"')));
  expect(packet(child).githubObservations).toEqual({ repository: 'synthetic/release', observations: picked });
  setTraffic(false);
  expect(() => taskContext(child)).toThrow('github-source-required');
  await complete(child.id, { version: 1, summary: '合成发行复盘', metrics: [] });
  expect((await read(saved.id)).automation).toMatchObject({ reason: 'github-source-required' });
  expect(starts).toEqual([ceo.handoffId, child.id]);
  setTraffic(true);
  const issueNative = store.issueNativeTextAuthorization.bind(store);
  store.issueNativeTextAuthorization = input => {
    const granted = issueNative(input);
    if (input.goalWorkflowStage?.role === 'reviewer') setTraffic(false);
    return granted;
  };
  let pausedBeforeDispatch;
  try {
    pausedBeforeDispatch = await begin(saved.id);
  } finally {
    store.issueNativeTextAuthorization = issueNative;
  }
  expect(pausedBeforeDispatch.automation).toMatchObject({ reason: 'github-source-required' });
  expect(starts).toEqual([ceo.handoffId, child.id]);
  const reserved = store.db.prepare(`SELECT t.handoff_id AS handoffId,t.authorization_id AS authorizationId,
    h.execution_status AS executionStatus,h.execution_request_id AS executionRequestId
    FROM workbench_goal_workflow_continuation_tasks t JOIN workbench_handoffs h ON h.id=t.handoff_id
    WHERE t.root_handoff_id=? AND t.role='reviewer'`).all(result.receipt.handoffId);
  expect(reserved).toEqual([{
    handoffId: expect.any(String), authorizationId: expect.any(String), executionStatus: 'pending', executionRequestId: null,
  }]);
  expect(store.getNativeTextAuthorization(reserved[0].handoffId).modelRequests).toBe(0);
  expect((await begin(saved.id)).automation).toMatchObject({ reason: 'github-source-required' });

  const reopened = await restart();
  expect((await reopened.read(saved.id)).automation).toMatchObject({ reason: 'github-source-required' });
  expect((await reopened.begin(saved.id)).automation).toMatchObject({ reason: 'github-source-required' });
  expect(starts).toEqual([ceo.handoffId, child.id]);
  const pendingReview = reopened.store.getHandoff(reserved[0].handoffId);
  expect(pendingReview.execution).toMatchObject({ status: 'pending', requestId: null });
  expect(reopened.store.getNativeTextAuthorization(pendingReview.id)).toMatchObject({
    authorizationId: reserved[0].authorizationId, modelRequests: 0,
  });

  setTraffic(true, reopened.store);
  const [reviewing, retried] = await Promise.all([reopened.begin(saved.id), reopened.begin(saved.id)]);
  const reviewer = reopened.store.getHandoff(reviewing.executionProgress.handoffId);
  expect(retried.executionProgress.handoffId).toBe(reviewer.id);
  expect(reviewer.id).toBe(reserved[0].handoffId);
  expect(reopened.store.getNativeTextAuthorization(reviewer.id).authorizationId).toBe(reserved[0].authorizationId);
  expect(reviewing.receipt.handoffId).toBe(result.receipt.handoffId);
  expect(packet(reviewer, reopened.product).githubObservations).toEqual({ repository: 'synthetic/release', observations: picked });
  expect(starts).toEqual([ceo.handoffId, child.id, reviewer.id]);
  expect(reopened.store.db.prepare('SELECT count(*) AS n FROM workbench_unassigned_targets').get().n).toBe(1);
});

it('adds one missing project specialist only after the Owner confirms and reuses the original CEO task', async () => {
  const { store, starts, complete, call, read, begin } = await fixture();
  const projectName = '合成办公代码交办';
  const card = store.saveCard({ title: projectName, projectName, responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  registerOperatingProjectForCard(store, card.id);
  await call('addOperatingProjectCapability', { cardId: card.id, capability: 'code' });
  const target = await call('saveProjectCeoTarget', { requestId: randomUUID(), cardId: card.id, capability: 'code',
    goal: '给本项目写 Python 去重脚本。只提供代码片段，不用落盘，不运行。' });
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '项目需要软件开发', cardRef: 'C1',
    missingRole: '软件开发', steps: oneStep });
  const pending = await read(target.id);
  await complete(pending.staffingProgress.handoffId, { agentRef: null, reason: '现有成员没有专职软件开发' });
  const blocked = await read(target.id);
  expect(blocked.automation).toMatchObject({ status: 'needs-staffing', approvalRole: '软件开发' });
  const before = store.listAgents().length;
  const approval = { targetId: target.id, handoffId: ceo.handoffId, proposalDigest: blocked.proposalDigest, projectName,
    input: { requestId: randomUUID(), name: '合成新增开发岗', projectName } };
  const role = await call('createCeoStaffingAgent', approval);
  const repeated = await call('createCeoStaffingAgent', approval);
  expect(repeated.id).toBe(role.id);
  expect(store.listAgents()).toHaveLength(before + 1);
  const result = await read(target.id);
  expect(result).toMatchObject({ status: 'applied', receipt: { targetId: target.id, cardId: card.id, firstTaskId: expect.any(String) } });
  expect(store.getHandoff(result.receipt.firstTaskId).agentId).toBe(role.id);
  expect(starts).toEqual([ceo.handoffId, pending.staffingProgress.handoffId, result.receipt.firstTaskId]);
});

it.each(['将已有口播素材剪成可播放 MP4', '按已确认的 A 版交付，请先核对缺项'])(
  'fills the original video team and keeps the task available for the goal %s', async goal => {
  const { store, starts, complete, call, read, begin } = await fixture();
  const card = store.saveCard({ title: '合成剪辑项目', projectName: '合成剪辑项目', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  registerOperatingProjectForCard(store, card.id);
  const target = await call('saveProjectCeoTarget', { requestId: randomUUID(), cardId: card.id, capability: 'video', goal });
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿原视频项目', cardRef: 'C1', steps: oneStep });
  const pending = await read(target.id);
  await complete(pending.staffingProgress.handoffId, { agentRef: null, reason: '需补齐剪辑组合 Agent' });
  const blocked = await read(target.id);
  expect(blocked.automation.capability).toMatchObject({ cardId: card.id, kind: 'team', ready: false });
  const approval = { targetId: target.id, handoffId: ceo.handoffId, proposalDigest: blocked.proposalDigest, cardId: card.id, capability: 'video' };
  const ready = await call('approveCeoOperatingCapability', approval);
  expect(ready).toMatchObject({ status: 'applied', automation: { reason: 'video-output-unavailable' },
    receipt: { targetId: target.id, cardId: card.id, handoffId: expect.any(String), firstTaskId: null } });
  expect(await call('approveCeoOperatingCapability', approval)).toMatchObject({ receipt: ready.receipt });
  const team = store.db.prepare('SELECT role,agent_id FROM workbench_operating_team WHERE card_id=?').all(card.id);
  expect(team.map(row => row.role).sort()).toEqual(['contentReviewer', 'director', 'editor', 'footage']);
  expect(new Set(team.map(row => row.agent_id)).size).toBe(4);
  expect(store.getHandoff(ready.receipt.handoffId).execution.status).toBe('pending');
  const opened = await call('getVideoTaskState', { handoffId: ready.receipt.handoffId });
  expect(opened).toMatchObject({ handoffId: ready.receipt.handoffId, authorization: null, videoTeam: expect.any(Array) });
  expect(store.listUnassignedTargets({ includeHandoffIds: true }).find(item => item.id === target.id))
    .toMatchObject({ cardId: card.id, handoffId: ready.receipt.handoffId, operatingVideo: true });
  expect(store.hasOperatingVideoTask(ready.receipt.handoffId, 'other-project')).toBe(false);
  expect(starts).toEqual([ceo.handoffId, pending.staffingProgress.handoffId]);
});

it('rechecks a GitHub source gate and resumes the same CEO receipt after binding becomes ready', async () => {
  const { store, save, begin, read, complete, starts, call } = await fixture();
  const cardId = 'dsh-workbench-default-card-v1-workbench';
  registerOperatingProjectForCard(store, cardId);
  await call('addOperatingProjectCapability', { cardId, capability: 'github' });
  const target = await save('读取 AI一人公司 GitHub 发行变化并交付核对结果');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '复用 AI一人公司项目', cardId,
    ownerId: DEFAULT_PROJECT_MANAGER_AGENT_ID, steps: oneStep });
  const blocked = await read(target.id);
  expect(blocked).toMatchObject({ status: 'applied', automation: { status: 'needs-approval', reason: 'github-source-required' },
    receipt: { cardId, handoffId: expect.any(String) } });
  expect(store.db.prepare('SELECT preset FROM workbench_operating_projects WHERE card_id=?').get(cardId)).toEqual({ preset: 'general' });
  expect(starts).toEqual([ceo.handoffId]);
  await call('addOperatingProjectCapability', { cardId, capability: 'github' });
  expect(store.db.prepare('SELECT capability FROM workbench_operating_capabilities WHERE card_id=?').get(cardId))
    .toEqual({ capability: 'github' });

  const bindingId = randomUUID();
  const at = new Date().toISOString();
  store.db.prepare(`INSERT INTO workbench_github_project_bindings
    (binding_id,project_id,project_card_id,repository_owner,repository_name,status,traffic_permission,last_success_at,last_error,created_at,updated_at)
    VALUES(?,?,?,'synthetic-owner','synthetic-repository','active',0,?,NULL,?,?)`)
    .run(bindingId, cardId, cardId, at, at, at);
  store.db.prepare(`INSERT INTO workbench_github_project_observations
    (observation_id,binding_id,project_id,project_card_id,repository_owner,repository_name,metric,captured_at,payload_json)
    VALUES(?,?,?,?,?,?,'releases',?,?)`).run(randomUUID(), bindingId, cardId, cardId,
      'synthetic-owner', 'synthetic-repository', at, JSON.stringify({ releases: [] }));

  const resumed = await begin(target.id);
  expect(resumed.handoffId).toBe(ceo.handoffId);
  const ready = await read(target.id);
  expect(ready).toMatchObject({ status: 'applied', automation: { status: 'in-progress' },
    receipt: { cardId, handoffId: blocked.receipt.handoffId } });
  expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows WHERE handoff_id=?')
    .get(blocked.receipt.handoffId).count)).toBe(1);
  expect(starts).toHaveLength(2);
  await begin(target.id);
  expect(starts).toHaveLength(2);
});

it('finishes two plain-text steps and one routine rework with six native model dispatches and one grant', async () => {
  const { store, save, begin, read, complete, product, starts } = await fixture();
  const target = await save('替 AI一人公司 写公开安装卡和一页自检清单，只交正文');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '用已有业务', cardRef: 'C1',
    steps: [{ title: '安装卡', checks: ['使用已确认的插件名'] }, { title: '自检清单', checks: ['与前一份保持一致'] }] });
  const root = (await read(target.id)).receipt.handoffId;
  const workflow = createGoalWorkflowService(store);
  const grant = () => store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(root);
  const firstGrant = grant().grant_id;
  const finish = async (summary, role) => {
    const id = starts.at(-1);
    const handoff = store.getHandoff(id);
    const stage = store.getNativeTextAuthorization(id).goalWorkflowStage;
    expect(stage.role).toBe(role);
    expect(stage.grantId).toBe(firstGrant);
    expect(await product.authorizeNativeModelRequest({ attemptId: randomUUID(), sessionId: handoff.execution.sessionId,
      requestId: handoff.execution.requestId, provider: 'fixed-provider', model })).toMatchObject({ authorized: true, modelRequest: 1 });
    expect(await read(target.id)).toMatchObject({ automation: { status: 'in-progress', reason: null } });
    await complete(id, { version: 1, summary, metrics: [] });
    return id;
  };
  const assessment = (index, decision) => JSON.stringify({
    decision, note: decision === 'rework' ? '插件名需要修正' : '与已确认的交办事实相符',
    checks: [{ itemId: workflow.get(root).steps[index].acceptanceItems[0].id,
      status: decision === 'rework' ? 'rework' : 'passed', evidence: '逐项查对交付正文中的产品名。' }],
  });
  await finish('安装测试插件。', 'executor');
  const firstReviewer = await finish(assessment(0, 'rework'), 'reviewer');
  const rework = workflow.get(root).steps[0];
  expect(rework.attempt).toBe(2);
  expect(rework.attempts[0].review).toMatchObject({
    decision: 'rework', reviewTask: { handoffId: firstReviewer, reviewerAgentId: store.getHandoff(firstReviewer).agentId },
  });
  expect(workflow.get(root).steps[1].status).toBe('planned');
  await finish('安装 AI一人公司。', 'executor');
  const revisedReviewer = await finish(assessment(0, 'accept'), 'reviewer');
  const accepted = workflow.get(root).steps[0];
  expect(accepted.status).toBe('accepted');
  const next = store.getHandoff(starts.at(-1));
  expect(next.snapshot.workflowContext.precedingStep.summary).toBe('安装 AI一人公司。');
  expect(next.execution.sessionId).not.toBe(store.getHandoff(accepted.childHandoffId).execution.sessionId);
  await finish('工作台检查 AI一人公司 插件。', 'executor');
  const secondReviewer = store.getHandoff(starts.at(-1));
  const context = workflow.getTaskContextForPrompt({ handoff: secondReviewer,
    sessionId: secondReviewer.execution.sessionId, requestId: secondReviewer.execution.requestId });
  expect(context).toContain('宿主已核对：上一步和本步的执行使用了不同的 DSH 会话。内容是否承接上一步，仍需对照两份正文。');
  const packet = JSON.parse(context.split('\n').find(line => line.startsWith('{"rootHandoffId":')));
  expect(packet.precedingStep).toMatchObject({ separateExecutionSession: true, summary: '安装 AI一人公司。' });
  expect(packet.acceptanceItems.map(item => item.criterion)).toEqual(['与前一份保持一致']);
  expect(context).toContain('未单列的缺项写入 note，并将最相关的已有检查项标为不通过或待核实');
  expect(context).toContain('不要自行添加 itemId');
  await finish(assessment(1, 'accept'), 'reviewer');
  await product.onHandoffTerminal(revisedReviewer);
  expect(workflow.get(root).steps.map(step => step.status)).toEqual(['accepted','accepted']);
  expect(grant()).toMatchObject({ grant_id: firstGrant, status: 'complete', max_model_requests: 8, model_requests: 6, dispatches: 6 });
  expect(starts).toHaveLength(7);
});

it('continues an independently returned text step with one explicit renewal and the original review method', async () => {
  const { store, save, begin, read, complete, product, starts, call, workspaceSelection } = await fixture();
  const target = await save('替 AI一人公司 写一张公开安装卡，只交文字正文');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿用业务', cardRef: 'C1', steps: oneStep });
  const handoffId = (await read(target.id)).receipt.handoffId;
  const workflow = createGoalWorkflowService(store);
  const step = () => workflow.get(handoffId).steps[0];
  const finish = async summary => {
    const id = starts.at(-1);
    const { execution } = store.getHandoff(id);
    expect(await product.authorizeNativeModelRequest({ attemptId: randomUUID(), sessionId: execution.sessionId,
      requestId: execution.requestId, provider: 'fixed-provider', model })).toMatchObject({ authorized: true });
    await complete(id, { version: 1, summary, metrics: [] });
  };
  const assessment = decision => JSON.stringify({ decision, note: '查对条件与正文',
    checks: step().acceptanceItems.map(item => ({ itemId: item.id, status: decision === 'rework' ? 'rework' : 'passed',
      evidence: '核对了两段正文。' })) });
  await finish('第一份原稿');
  await finish(assessment('rework'));
  await finish('第二份原稿');
  await finish(assessment('rework'));
  expect(step()).toMatchObject({ status: 'rework', attempt: 2 });
  const returnedReviewHandoffId = starts.at(-1);
  expect(workflow.listActiveWorkflowSteps(store.listHandoffs())[0]).toMatchObject({ handoffId, returnedReviewHandoffId });
  const staleReview = store.listHandoffs().map(item => item.id === returnedReviewHandoffId
    ? { ...item, execution: { ...item.execution, sessionId: 'changed-session' } } : item);
  expect(workflow.listActiveWorkflowSteps(staleReview)[0]).not.toHaveProperty('returnedReviewHandoffId');
  const originalAttempts = structuredClone(step().attempts);
  const originalGrant = await call('getGoalWorkflowContinuation', handoffId);
  expect(originalGrant).toMatchObject({ reason: 'dispatch-budget-exhausted', dispatches: 4, modelRequests: 4 });
  const preview = await call('previewGoalWorkflowContinuation', { handoffId });
  expect(preview).toMatchObject({ finalTextReview: true, usedModelRequests: 4, recommendedModelRequests: 6,
    usedDispatches: 4, maxDispatches: 6 });
  const { workspaceId, permissionPreset } = workspaceSelection;
  const filePreview = await call('previewGoalWorkflowContinuation', { handoffId, fileTools: { workspaceId, permissionPreset } });
  expect(filePreview).not.toHaveProperty('recommendedModelRequests');
  expect(filePreview).not.toHaveProperty('finalTextReview');
  expect(starts).toHaveLength(5);
  await call('issueGoalWorkflowContinuation', { handoffId, expectedPreviewDigest: preview.previewDigest,
    maxDispatches: preview.maxDispatches, maxModelRequests: preview.recommendedModelRequests, expiresAt: Date.now() + 60_000 });
  expect(step()).toMatchObject({ attempt: 3 });
  await finish('修订合成正文');
  const native = store.getNativeTextAuthorization(starts.at(-1));
  expect(native).toMatchObject({ allowDshFileTools: false, goalWorkflowStage: { role: 'reviewer', finalTextReview: true } });
  await finish(assessment('accept'));
  expect(step().status).toBe('accepted');
  expect(step().attempts.slice(0, 2)).toEqual(originalAttempts);
  expect(await call('getGoalWorkflowContinuation', handoffId)).toMatchObject({ status: 'complete', dispatches: 6, modelRequests: 6 });
});

it.each([true, false])('keeps the original executor tool policy on an Owner returned text delivery (tool-free: %s)', async toolFree => {
  const { store, save, begin, read, complete, call, starts, product } = await fixture();
  const target = await save(toolFree ? '替 AI一人公司 写一张操作提示，只交正文，不调用工具。' : '替 AI一人公司 写一张操作提示。');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿用业务', cardRef: 'C1', steps: oneStep });
  const handoffId = (await read(target.id)).receipt.handoffId;
  const workflow = createGoalWorkflowService(store);
  const executor = starts.at(-1);
  expect(store.getNativeTextAuthorization(executor).goalWorkflowStage?.toolFreeExecutor === true).toBe(toolFree);
  await complete(executor, { version: 1, summary: '首份正文', metrics: [] });
  const initial = workflow.get(handoffId).steps[0];
  const review = store.getHandoff(starts.at(-1));
  expect(await product.authorizeNativeModelRequest({ attemptId: randomUUID(), sessionId: review.execution.sessionId,
    requestId: review.execution.requestId, provider: 'fixed-provider', model })).toMatchObject({ authorized: true });
  await complete(review.id, { version: 1, metrics: [], summary: JSON.stringify({ decision: 'accept', note: '正文已检查。',
    checks: initial.acceptanceItems.map(item => ({ itemId: item.id, status: 'passed', evidence: '具体正文内容。' })) }) });
  const returned = workflow.get(handoffId).steps[0];
  expect(returned.status).toBe('accepted');
  await call('updateGoalWorkflow', { handoffId, action: 'return-delivery', stepId: returned.id,
    attempt: returned.attempt, resultDigest: returned.attempts.at(-1).resultDigest, note: '明确保持原交办的输出格式。' });
  const preview = await call('previewGoalWorkflowContinuation', { handoffId });
  expect(preview.finalTextReview).toBe(true);
  expect(preview.toolFreeExecutor === true).toBe(toolFree);
  await call('issueGoalWorkflowContinuation', { handoffId, expectedPreviewDigest: preview.previewDigest,
    maxDispatches: preview.maxDispatches, maxModelRequests: preview.usedModelRequests + 2, expiresAt: Date.now() + 60_000 });
  const rework = store.getNativeTextAuthorization(starts.at(-1));
  expect(rework.goalWorkflowStage).toMatchObject({ role: 'executor', attempt: 2 });
  expect(rework.goalWorkflowStage.toolFreeExecutor === true).toBe(toolFree);
});

it.each(['malformed', 'wrong-check', 'extra-check', 'revoked'])('cannot use a %s native text review to advance a workflow', async variant => {
  const { store, save, begin, read, complete, product, starts } = await fixture();
  const target = await save('替 AI一人公司 写公开安装提示，只交正文');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '用已有业务', cardRef: 'C1', steps: oneStep });
  const root = (await read(target.id)).receipt.handoffId;
  await complete(starts.at(-1), { version: 1, summary: '待复核的正文', metrics: [] });
  const workflow = createGoalWorkflowService(store);
  const reviewer = store.getHandoff(starts.at(-1));
  const native = store.getNativeTextAuthorization(reviewer.id);
  expect(await product.authorizeNativeModelRequest({ attemptId: randomUUID(), sessionId: reviewer.execution.sessionId,
    requestId: reviewer.execution.requestId, provider: 'fixed-provider', model })).toMatchObject({ authorized: true });
  if (variant === 'revoked') store.revokeNativeTextAuthorization(reviewer.id, native.authorizationId);
  const checks = workflow.get(root).steps[0].acceptanceItems.map((item, index) => ({
    itemId: variant === 'wrong-check' && index === 0 ? 'another-review-check' : item.id, status: 'passed', evidence: '核对原文',
  }));
  if (variant === 'extra-check') checks.push({ itemId: 'original_task', status: 'passed', evidence: '核对原交办' });
  const summary = variant === 'malformed' ? '同意' : JSON.stringify({
    decision: 'accept', note: '逐项核对', checks,
  });
  await complete(reviewer.id, { version: 1, summary, metrics: [] });
  expect(store.getHandoff(reviewer.id).execution).toMatchObject({ status: 'completed', result: { summary } });
  expect((await read(target.id)).automation).toMatchObject({ status: 'blocked', reason: 'independent-review-did-not-accept' });
  expect(workflow.get(root).steps[0].status).toBe('submitted');
  expect(workflow.get(root).steps[0].review).toBeUndefined();
  expect(starts).toHaveLength(3);
});

it('keeps a long bound review receipt separate from the ordinary deliverable size', async () => {
  const { store, save, begin, read, complete, product, starts } = await fixture();
  const target = await save('替 AI一人公司 写公开安装提示，只交正文');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '用已有业务', cardRef: 'C1', steps: oneStep });
  const root = (await read(target.id)).receipt.handoffId;
  const executorId = starts.at(-1);
  const executor = store.getHandoff(executorId);
  expect(store.getNativeReviewResultSummaryLimit(executorId, executor.execution.sessionId, executor.execution.requestId)).toBeNull();
  await complete(executorId, { version: 1, summary: '待复核的正文', metrics: [] });
  const workflow = createGoalWorkflowService(store);
  const reviewer = store.getHandoff(starts.at(-1));
  const { sessionId, requestId } = reviewer.execution;
  expect(store.getNativeReviewResultSummaryLimit(reviewer.id, sessionId, 'wrong-request')).toBeNull();
  expect(await product.authorizeNativeModelRequest({ attemptId: randomUUID(), sessionId, requestId,
    provider: 'fixed-provider', model })).toMatchObject({ authorized: true });
  const checks = workflow.get(root).steps[0].acceptanceItems.map(item => ({ itemId: item.id, status: 'passed', evidence: '已核实。'.repeat(255) }));
  const summary = JSON.stringify({ decision: 'accept', note: '逐项核对', checks });
  expect(summary.length).toBeGreaterThan(2000);
  expect(() => parseExecutionOutput(JSON.stringify({ version: 1, summary, metrics: [] }), reviewer.snapshot)).toThrow('超过 2000 字符');
  await complete(reviewer.id, { version: 1, summary, metrics: [] });
  expect(store.getHandoff(reviewer.id).execution.result.summary).toBe(summary);
  expect(workflow.get(root).steps[0]).toMatchObject({ status: 'accepted', review: { decision: 'accept', checks } });
});

it.each([true, false])('waits on mixed review findings and applies the Owner rework text scope (tool-free: %s)', async toolFree => {
  const { store, save, begin, read, complete, product, starts, call } = await fixture();
  const target = await save('替 AI一人公司 写公开安装提示，只交正文');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '用已有业务', cardRef: 'C1',
    steps: [{ title: '完成本次交付', checks: ['覆盖已确认的目标', '核实资料来源'] }] });
  const root = (await read(target.id)).receipt.handoffId;
  await complete(starts.at(-1), { version: 1, summary: '待核对正文', metrics: [] });
  const workflow = createGoalWorkflowService(store);
  const reviewer = store.getHandoff(starts.at(-1));
  expect(await product.authorizeNativeModelRequest({ attemptId: randomUUID(), sessionId: reviewer.execution.sessionId,
    requestId: reviewer.execution.requestId, provider: 'fixed-provider', model })).toMatchObject({ authorized: true });
  const [first, second, original] = workflow.get(root).steps[0].acceptanceItems;
  const checks = [{ itemId: first.id, status: 'rework', evidence: '正文漏掉了安装步骤。' },
    { itemId: second.id, status: 'pending_verification', evidence: '未给出资料来源。' },
    { itemId: original.id, status: 'rework', evidence: '提交的安装提示没有完整覆盖原始交办。' }];
  const summary = JSON.stringify({ decision: 'rework', note: '补齐安装步骤及出处。', checks });
  await complete(reviewer.id, { version: 1, summary, metrics: [] });
  expect(workflow.get(root).steps[0]).toMatchObject({ status: 'submitted', review: { decision: 'pending_verification', checks } });
  expect(store.getHandoff(reviewer.id).execution.result.summary).toBe(summary);
  expect(starts).toHaveLength(3);

  const priorGrant = await call('getGoalWorkflowContinuation', root);
  const reviewed = workflow.get(root).steps[0];
  const ownerNote = toolFree ? '按给定资料补充出处，只交文本，不调用工具、录音、剪辑或落盘。' : '请查看现有资料，再补充安装步骤和出处。';
  await call('updateGoalWorkflow', { handoffId: root, action: 'review', stepId: reviewed.id, decision: 'rework',
    attempt: reviewed.attempt, resultDigest: reviewed.attempts.at(-1).resultDigest, note: ownerNote,
    checks: checks.map(check => ({ ...check, status: 'rework' })) });
  const preview = await call('previewGoalWorkflowContinuation', { handoffId: root });
  expect(preview.toolFreeExecutor === true).toBe(toolFree);
  expect(preview.finalTextReview === true).toBe(toolFree);
  expect(preview.recommendedModelRequests).toBe(toolFree ? priorGrant.maxModelRequests : undefined);
  expect(starts).toHaveLength(3);
  if (toolFree) {
    await call('issueGoalWorkflowContinuation', { handoffId: root, expectedPreviewDigest: preview.previewDigest,
      maxDispatches: preview.maxDispatches, maxModelRequests: preview.recommendedModelRequests, expiresAt: Date.now() + 60_000 });
    const secondExecutor = starts.at(-1);
    expect(store.getNativeTextAuthorization(secondExecutor).goalWorkflowStage).toMatchObject({
      attempt: 2, role: 'executor', toolFreeExecutor: true,
    });
    await complete(secondExecutor, { version: 1, summary: '按给定资料完成修改。', metrics: [] });
    const secondReviewer = store.getHandoff(starts.at(-1));
    expect(store.getNativeTextAuthorization(secondReviewer.id).goalWorkflowStage).toMatchObject({
      attempt: 2, role: 'reviewer', finalTextReview: true,
    });
    const packet = workflow.getTaskContextForPrompt({ handoff: secondReviewer,
      sessionId: secondReviewer.execution.sessionId, requestId: secondReviewer.execution.requestId })
      .split('\n').filter(line => line.startsWith('{"rootHandoffId":')).map(JSON.parse).at(-1);
    expect(packet).toMatchObject({ attempt: 2, ownerReturnNote: ownerNote, sourceHandoffId: secondExecutor });
  }
});

it('reserves enough requests for later stages or pauses before starting an underfunded plan', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const run = async (deliverables) => {
    const target = await save('替 AI一人公司 整理公开材料 ' + deliverables.join('、'));
    const ceo = await begin(target.id);
    await complete(ceo.handoffId, { kind: 'existing', reason: '沿用已有项目', cardRef: 'C1',
      steps: deliverables.map(title => ({ title, checks: ['独立交付可核对的正文'] })) });
    return { target, ceo, state: await read(target.id) };
  };
  const allowed = await run(['Windows 操作卡', '版本发布说明']);
  expect(allowed.state.automation.status).toBe('in-progress');
  expect(store.getNativeTextAuthorization(allowed.state.receipt.firstTaskId).maxModelRequests).toBe(5);
  const blocked = await run(['Windows 操作卡', '版本发布说明', '试用支持分流卡']);
  expect(blocked.state).toMatchObject({ status: 'working', scope: { budgetRetry: { maxSteps: 2 } } });
  await complete(blocked.state.handoffId, { kind: 'revision', groups: [[1], [2], [3]] });
  expect(await read(blocked.target.id)).toMatchObject({ automation: { status: 'needs-approval', reason: 'execution-budget' },
    receipt: { firstTaskId: null } });
  expect(starts).toEqual([allowed.ceo.handoffId, allowed.state.receipt.firstTaskId, blocked.ceo.handoffId, blocked.state.handoffId]);
});

it('replans an over-split operation card once inside the original handoff and keeps the original business and assignee', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const target = await save('给 AI一人公司 写一页合成安全升级操作卡，先核对前置和回退，再写正文交独立复核，只写操作卡，不实际升级。');
  const ceo = await begin(target.id);
  const steps = [
    { title: '核对前置与回退并写入卡片', checks: ['列出前置和回退条件'] },
    { title: '撰写一页操作卡正文', checks: ['一页写清操作和结果'] },
    { title: '交独立复核', checks: ['由独立复核人检查步骤'] },
    { title: '交付可直接使用的版本', checks: ['保留原操作限制'] },
  ];
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿用原业务', cardRef: 'C1', steps });
  const retry = await read(target.id);
  expect(retry.handoffId).not.toBe(ceo.handoffId);
  expect(retry).toMatchObject({ status: 'working', automation: { status: 'planning' },
    scope: { budgetRetry: { maxSteps: 2, plan: { kind: 'existing' } } } });
  expect(starts).toEqual([ceo.handoffId, retry.handoffId]);
  expect(store.getNativeTextAuthorization(retry.handoffId)).toMatchObject({ provider: 'fixed-provider', model,
    maxModelRequests: 1, allowArchiveExcerpts: false, allowDshFileTools: false });
  const original = retry.scope.budgetRetry.plan;
  await complete(retry.handoffId, { kind: 'revision', groups: [[1, 2, 3, 4]] });
  const assigned = await read(target.id);
  expect(assigned).toMatchObject({ status: 'applied', automation: { status: 'in-progress' },
    receipt: { targetId: target.id, cardId: original.cardId, firstTaskId: expect.any(String) } });
  expect(starts).toEqual([ceo.handoffId, retry.handoffId, assigned.receipt.firstTaskId]);
  expect(store.getHandoff(assigned.receipt.firstTaskId).agentId).toBe(original.ownerId);
  expect(createGoalWorkflowService(store).get(assigned.receipt.handoffId).steps).toEqual([expect.objectContaining({
    title: steps.map(step => step.title).join('、'),
    acceptanceItems: [...steps.flatMap(step => step.checks).map(criterion => expect.objectContaining({ criterion })),
      expect.objectContaining({ criterion: expect.stringContaining('原始交办核对：') })],
  })]);
  expect(store.db.prepare('SELECT max_model_requests FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?')
    .get(assigned.receipt.handoffId)).toMatchObject({ max_model_requests: 7 });
});

it('starts a two-step inline source delivery even when the text restriction describes the final output', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const agent = await store.createAgent({ name: '试用包工具开发', roleLabel: '软件开发' });
  const card = store.saveCard({ title: 'Windows 试用支持', projectName: 'Windows 试用支持', description: '', responsibleAgentId: agent.id });
  const goal = '给「Windows 试用支持」做两步纯文本交付。第一步列核对场景。第二步换一个 DSH 会话写可直接保存为 JavaScript ES module 的源码。每步独立复核，最终只贴源码，场景放进注释，不加 Markdown 围栏。纯文本交付，不读取或写入文件，不联网、不执行、不发送。';
  expect(ceoGoalRouting(goal)).toMatchObject({ kind: 'software', needsWorkspace: false });
  expect(ceoGoalRouting(goal.replace('不读取或写入文件', '写入 src/check.mjs')))
    .toMatchObject({ kind: 'software', needsWorkspace: true });
  const target = await save(goal);
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', cardId: card.id, ownerId: agent.id, reason: '沿用试用支持业务',
    steps: ['整理核对场景', '编写源码'].map(title => ({ title, checks: ['按原交办逐项核对'] })) });
  const result = await read(target.id);
  expect(result).toMatchObject({ automation: { status: 'in-progress' }, receipt: { cardId: card.id }, executionProgress: { phase: 'running' } });
  expect(starts).toHaveLength(2);
  const grant = store.getNativeTextAuthorization(starts[1]);
  expect(grant).toMatchObject({ allowDshFileTools: false, allowArchiveExcerpts: false });
});

it('preserves an explicit review and session boundary before requesting additional execution scope', async () => {
  const { store, save, begin, read, complete, starts, call, workspaceSelection } = await fixture();
  const developer = await store.createAgent({ name: '合成测试开发', roleLabel: '软件开发' });
  const card = store.saveCard({ title: '合成发货统计', projectName: '合成发货统计', description: '', responsibleAgentId: developer.id });
  const target = await save('给「合成发货统计」写函数，交付 shipment-totals.mjs。第一步复核通过后，第二步换一个 DSH 会话读取该文件，再交付 shipment-totals-guide.md。');
  const ceo = await begin(target.id);
  const files = ['shipment-totals.mjs', 'shipment-totals-guide.md'];
  await complete(ceo.handoffId, { kind: 'existing', cardId: card.id, ownerId: developer.id, reason: '沿用业务和原步骤',
    steps: files.map(file => ({ title: file, checks: ['核对原交办与指定文件'], executionKind: 'file_write', requiredFiles: [file] })) });
  const saved = await read(target.id);
  expect(saved).toMatchObject({ status: 'applied', automation: { status: 'needs-approval', reason: 'execution-budget' },
    receipt: { cardId: card.id, firstTaskId: null } });
  const handoffId = saved.receipt.handoffId;
  expect(store.listUnassignedTargets({ includeHandoffIds: true }).find(item => item.id === target.id))
    .toMatchObject({ handoffId, ceoBudgetRequired: true });
  expect(starts).toEqual([ceo.handoffId]);
  expect(createGoalWorkflowService(store).get(handoffId).steps.map(step => step.requiredFiles)).toEqual(files.map(file => [file]));
  const { workspaceId, permissionPreset } = workspaceSelection;
  const manualScope = { handoffId, fileTools: { workspaceId, permissionPreset } };
  const rememberedWorkspaceScopeId = randomUUID();
  const workspaceExpiresAt = Date.now() + 120_000;
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO workbench_ceo_project_workspaces
    (card_id,project_name,scope_id,source_handoff_id,source_grant_id,selection_json,selection_digest,expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(card.id, card.projectName, rememberedWorkspaceScopeId, 'fixture-source', 'fixture-grant',
      JSON.stringify(workspaceSelection), createHash('sha256').update(JSON.stringify([card.id, card.projectName, workspaceSelection])).digest('hex'),
      workspaceExpiresAt, now, now);
  const boundScope = { ...manualScope, rememberedWorkspaceScopeId };
  expect(() => call('previewGoalWorkflowContinuation', { ...boundScope, rememberedWorkspaceScopeId: randomUUID() }))
    .toThrow('needs-file-workspace');
  const preview = await call('previewGoalWorkflowContinuation', boundScope);
  expect(preview.recommendedModelRequests).toBe(16);
  const bounds = { expectedPreviewDigest: preview.previewDigest, maxDispatches: preview.maxDispatches,
    maxModelRequests: preview.recommendedModelRequests, expiresAt: workspaceExpiresAt };
  await expect(call('issueGoalWorkflowContinuation', { ...manualScope, ...bounds }))
    .rejects.toThrow('goal-workflow-continuation-preview-stale');
  expect(() => call('issueGoalWorkflowContinuation', { ...boundScope, ...bounds, expiresAt: workspaceExpiresAt + 1 }))
    .toThrow('needs-file-workspace');
  await call('revokeCeoProjectWorkspace', { cardId: card.id });
  expect(() => call('issueGoalWorkflowContinuation', { ...boundScope, ...bounds })).toThrow('needs-file-workspace');
  expect(await call('getGoalWorkflowContinuation', handoffId)).toBeNull();
  expect(starts).toEqual([ceo.handoffId]);
  const fallback = await call('previewGoalWorkflowContinuation', manualScope);
  await call('issueGoalWorkflowContinuation', { ...manualScope, ...bounds, expectedPreviewDigest: fallback.previewDigest });
  expect(starts).toHaveLength(2);
  expect(store.getHandoff(starts[1]).agentId).toBe(developer.id);
  expect(store.listUnassignedTargets({ includeHandoffIds: true }).find(item => item.id === target.id))
    .toMatchObject({ ceoBudgetRequired: true, ceoContinuationIssued: true });
});

it.each(['existing','new'])('retries a wrong %s plan once without asking when the original business is clear', async kind => {
  const { store, save, begin, read, complete, starts, product } = await fixture();
  const intended = store.saveCard({ title: '合成库存项目', projectName: '库存业务', description: '' });
  const other = store.saveCard({ title: '合成门店项目', projectName: '门店业务', description: '' });
  const worker = await store.createAgent({ name: '通用助理', roleLabel: '综合执行' });
  const target = await save('给「合成库存项目」整理一份接手要点');
  const ceo = await begin(target.id);
  const input = kind === 'existing' ? { cardId: other.id } : { title: '新交办', projectName: '通用交办' };
  await complete(ceo.handoffId, { kind, ...input, ownerId: worker.id, reason: '模型选了其他业务', steps: oneStep });
  const retry = await read(target.id);
  expect(retry).toMatchObject({ status: 'working', scope: { businessCardIds: [intended.id], businessRetry: true } });
  expect(retry.handoffId).not.toBe(ceo.handoffId);
  expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
  await Promise.all([begin(target.id), product.onHandoffTerminal(ceo.handoffId)]);
  expect(starts).toEqual([ceo.handoffId, retry.handoffId]);
  await complete(retry.handoffId, { kind: 'existing', cardId: intended.id, ownerId: worker.id, reason: '原业务', steps: oneStep });
  const assigned = await read(target.id);
  expect(assigned).toMatchObject({ status: 'applied', receipt: { targetId: target.id, cardId: intended.id }, automation: { status: 'in-progress' } });
  expect(starts).toEqual([ceo.handoffId, retry.handoffId, assigned.receipt.firstTaskId]);
  expect(store.listCards().some(card => card.title === '新交办')).toBe(false);
  expect(store.db.prepare('SELECT max_model_requests FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?')
    .get(assigned.receipt.handoffId)).toMatchObject({ max_model_requests: 7 });
});

it('stops a second conflicting proposal before staffing or dispatch', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const intended = store.saveCard({ title: '合成库存项目', projectName: '库存业务', description: '' });
  const target = await save('给「合成库存项目」整理一份接手要点');
  const ceo = await begin(target.id);
  const wrong = { kind: 'new', title: '错误新交办', projectName: '通用交办', reason: '错误业务', steps: oneStep };
  await complete(ceo.handoffId, wrong);
  const retry = await read(target.id);
  await complete(retry.handoffId, wrong);
  await begin(target.id);
  expect(await read(target.id)).toMatchObject({ status: 'question', proposal: { businessConflict: true, question: expect.stringContaining(intended.title) },
    automation: { status: 'needs-clarification' } });
  expect(starts).toEqual([ceo.handoffId, retry.handoffId]);
  expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
});

it.each([
  ['major action', '给「合成库存项目」正式上线新版', 'execution-boundary'],
  ['normal action', '给「合成库存项目」整理交接要点', 'ceo-plan-business-changed'],
])('does not spend a retry when blocked by %s', async (label, goal, reason) => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const intended = store.saveCard({ title: '合成库存项目', projectName: '库存业务', description: '' });
  const target = await save(goal);
  const ceo = await begin(target.id);
  if (label === 'normal action') store.saveCard({ title: intended.title, projectName: '二期库存', description: '' });
  await complete(ceo.handoffId, { kind: 'new', title: '错误新交办', projectName: '通用交办', reason: '错误业务', steps: oneStep });
  expect(await read(target.id)).toMatchObject({ automation: { reason } });
  expect(starts).toEqual([ceo.handoffId]);
  expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
});

it('does not auto-retry a model question using the same label as a host conflict', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  store.saveCard({ title: '合成库存项目', projectName: '库存业务', description: '' });
  const target = await save('给「合成库存项目」整理一份接手要点');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'question', reason: '拟案归属与原目标冲突', question: '谁使用这份交接要点？', businessConflict: true });
  expect(await read(target.id)).toMatchObject({ status: 'question', proposal: { question: '谁使用这份交接要点？' } });
  expect(starts).toEqual([ceo.handoffId]);
});

it('does not let a model break a title collision and accepts an explicit project choice', async () => {
  const { store, save, begin, read, complete, starts, call } = await fixture();
  const a = store.saveCard({ title: '合成库存项目', projectName: '合成一期库存', description: '' });
  const b = store.saveCard({ title: '合成库存项目', projectName: '合成二期库存', description: '' });
  const worker = await store.createAgent({ name: '综合助理', roleLabel: '综合执行' });
  const target = await save('为合成库存项目整理一份接手要点');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', cardId: a.id, ownerId: worker.id, reason: '模型猜测归属', steps: oneStep });
  expect(await read(target.id)).toMatchObject({ status: 'question', proposal: { question: expect.stringContaining('同名') } });
  expect(starts).toEqual([ceo.handoffId]);
  const selection = { targetId: target.id, previousHandoffId: ceo.handoffId };
  await expect(call('beginCeoGoal', { ...selection, clarification: a.title })).rejects.toThrow('ceo-plan-business-choice-required');
  expect(starts).toEqual([ceo.handoffId]);
  const answer = { ...selection, clarification: b.projectName };
  const [selected, repeated] = await Promise.all([call('beginCeoGoal', answer), call('beginCeoGoal', answer)]);
  expect(selected.scope.cards.map(card => card.id)).toEqual([b.id]);
  expect(repeated.handoffId).toBe(selected.handoffId);
  expect(starts).toEqual([ceo.handoffId, selected.handoffId]);
  await complete(selected.handoffId, { kind: 'existing', cardId: b.id, ownerId: worker.id, reason: '已明确所属项目', steps: oneStep });
  const assigned = await read(target.id);
  expect(assigned).toMatchObject({ status: 'applied', receipt: { targetId: target.id, cardId: b.id }, automation: { status: 'in-progress' } });
  await call('beginCeoGoal', answer);
  expect(starts).toEqual([ceo.handoffId, selected.handoffId, assigned.receipt.firstTaskId]);
  expect(store.db.prepare('SELECT max_model_requests FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?')
    .get(assigned.receipt.handoffId)).toMatchObject({ max_model_requests: 7 });
});

it('directs indistinguishable business names to explicit card selection instead of another guess', async () => {
  const { store, save, begin, read, complete, starts, call } = await fixture();
  const name = '合成同名库存';
  const first = store.saveCard({ title: name, projectName: name, description: '同名卡甲' });
  store.saveCard({ title: name, projectName: name, description: '同名卡乙' });
  const target = await save('给「合成同名库存」整理一份接手要点');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', cardId: first.id, reason: '错误地猜测同名卡', steps: oneStep });
  expect(await read(target.id)).toMatchObject({ status: 'question', proposal: { question: expect.stringContaining('手动安排') } });
  await expect(call('beginCeoGoal', { targetId: target.id, previousHandoffId: ceo.handoffId, clarification: name }))
    .rejects.toThrow('ceo-plan-retry-unavailable');
  expect(starts).toEqual([ceo.handoffId]);
});
it('does not pick only the first of two explicitly named businesses', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const a = store.saveCard({ title: '合成库存项目', projectName: '库存业务', description: '' });
  store.saveCard({ title: '合成门店项目', projectName: '门店业务', description: '' });
  const target = await save('给「合成库存项目」和「合成门店项目」整理一份接手要点');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'question', reason: '不明确', question: '该怎么做？' });
  expect(await read(target.id)).toMatchObject({ status: 'question', proposal: {
    question: expect.stringMatching(/(?:库存业务.*门店业务|门店业务.*库存业务)/u),
  } });
  expect(starts).toEqual([ceo.handoffId]);
  expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
  expect(store.getCard(a.id).responsibleAgentId).toBeNull();
});
it('asks when a previously selected card conflicts with a named business', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const previous = store.saveCard({ title: '合成旧归属', projectName: '合成旧项目', description: '' });
  store.saveCard({ title: '合成库存项目', projectName: '合成库存业务', description: '' });
  const target = await save('给「合成库存项目」整理一份接手要点');
  store.updateUnassignedTargetCard({ targetId: target.id, cardId: previous.id, expectedCardId: null });
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', cardId: previous.id, reason: '错用旧归属', steps: oneStep });
  expect(await read(target.id)).toMatchObject({ status: 'question', proposal: {
    question: expect.stringMatching(/(?:合成库存业务.*合成旧项目|合成旧项目.*合成库存业务)/u),
  } });
  expect(store.getUnassignedTarget(target.id).cardId).toBe(previous.id);
  expect(starts).toEqual([ceo.handoffId]);
});
it('rechecks a named business before dispatch when a second same-title card appears', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const requested = store.saveCard({ title: '合成库存项目', projectName: '合成一期库存', description: '' });
  const worker = await store.createAgent({ name: '通用助理', roleLabel: '综合执行' });
  const target = await save('为合成库存项目整理一份接手要点');
  const ceo = await begin(target.id);
  store.saveCard({ title: requested.title, projectName: '合成二期库存', description: '' });
  await complete(ceo.handoffId, { kind: 'existing', cardId: requested.id, ownerId: worker.id, reason: '拟案开始时唯一', steps: oneStep });
  expect(await read(target.id)).toMatchObject({ status: 'stale' });
  expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
  expect(starts).toEqual([ceo.handoffId]);
});

it.each([false, true])('uses independent HR skill evidence and stops file work before unapproved access (skill changed: %s)', async changed => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const card = store.saveCard({ title: '合成库存项目', projectName: '合成库存项目', description: '' });
  const exportSkill = store.createSkill({ name: '表格数据导出', description: '合成技能正文不得交给人事模型' });
  const otherSkill = store.createSkill({ name: '数据库查询维护' });
  const programmer = await store.createAgent({ name: '开发成员甲', projectName: '合成库存项目',
    roleLabel: '软件开发', skillIds: [exportSkill.id], instructions: '合成执行指令不得交给人事模型' });
  const other = await store.createAgent({ name: '开发成员乙', projectName: '合成库存项目',
    roleLabel: '软件开发', skillIds: [otherSkill.id] });
  const target = await save('给合成库存项目加一个导出按钮');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿用库存项目并补足编码能力', cardRef: 'C1',
    missingRole: '软件开发', steps: oneStep });
  const staffing = await read(target.id);
  expect(staffing).toMatchObject({ automation: { status: 'staffing' }, staffingProgress: { phase: 'running' }, routing: { kind: 'software' } });
  expect(store.listUnassignedTargets({ includeHandoffIds: true }).find(row => row.id === target.id))
    .toMatchObject({ ceoActiveStage: 'staffing' });
  const hr = store.getHandoff(staffing.staffingProgress.handoffId);
  expect(hr.agentId).toBe(PREVIEW_HR_AGENT_ID);
  const prompt = buildExecutionPrompt(hr.snapshot);
  expect(prompt).toContain('先查能否复用');
  expect(prompt).toContain('候选成员为空时直接返回 agentRef 为 null');
  expect(prompt).toContain('不调用工具，不查询目录、工作区或其他成员名单');
  const candidates = hr.snapshot.ceoStaffingScope.candidates;
  expect(candidates.find(candidate => candidate.id === programmer.id)?.skillNames).toEqual(['表格数据导出']);
  expect(candidates.find(candidate => candidate.id === other.id)?.skillNames).toEqual(['数据库查询维护']);
  expect(prompt).toContain('表格数据导出');
  expect(prompt).not.toContain(exportSkill.description);
  expect(prompt).not.toContain(programmer.instructions);
  const ref = candidates.find(candidate => candidate.id === programmer.id).ref;
  if (changed) store.updateSkill({ id: exportSkill.id, name: '文档排版' });
  await complete(hr.id, { agentRef: ref, reason: '已有专职开发者' });
  if (changed) {
    expect(await read(target.id)).toMatchObject({ automation: { status: 'needs-staffing', reason: 'staffing-scope-changed' } });
    expect(store.listUnassignedTargets({ includeHandoffIds: true }).find(row => row.id === target.id)).not.toHaveProperty('ceoActiveStage');
    expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
    expect(starts).toEqual([ceo.handoffId, hr.id]);
    return;
  }
  expect(await read(target.id)).toMatchObject({ status: 'applied', automation: { status: 'needs-workspace' },
    businessName: '合成库存项目', receipt: { cardId: card.id, firstTaskId: null } });
  expect(starts).toEqual([ceo.handoffId, hr.id]);
  expect(store.listAgents()).toHaveLength(7);
});

it.each([
  ['软件开发', '给合成库存项目写 Python CSV 去重脚本', '实现去重脚本', '软件开发 Agent', '视频剪辑 Agent'],
  ['导演', '给合成库存项目写一段视频脚本与分镜', '写脚本与分镜', '视频导演 Agent', '软件开发 Agent'],
])('checks HR when the CEO assigns specialist work to the project manager (%s)', async (role, goal, title, specialistName, unrelatedName) => {
  const { store, save, begin, read, complete, starts, call, workspaceSelection } = await fixture();
  const projectName = '合成库存项目';
  const card = store.saveCard({ title: projectName, projectName, description: '', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  const specialist = await store.createAgent({ name: specialistName });
  const unrelated = await store.createAgent({ name: unrelatedName, projectName });
  const otherProject = store.saveCard({ title: '隔离外部项目', projectName: '隔离外部项目', description: '' });
  const outside = await store.createAgent({ name: specialistName, projectName: otherProject.projectName });
  const target = await save(goal);
  const ceo = await begin(target.id);
  const step = { ...oneStep[0], title, ...(role === '软件开发' && { executionKind: 'file_write', requiredFiles: ['dedup_csv.py'] }) };
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿用库存项目的负责人', cardId: card.id,
    ownerId: DEFAULT_PROJECT_MANAGER_AGENT_ID, steps: [step] });
  const staffing = await read(target.id);
  expect(staffing).toMatchObject({ status: 'ready', automation: { status: 'staffing' } });
  expect(starts).toHaveLength(2);
  const hr = store.getHandoff(staffing.staffingProgress.handoffId);
  expect(hr.agentId).toBe(PREVIEW_HR_AGENT_ID);
  expect(hr.snapshot.ceoStaffingScope.role).toBe(role);
  expect(hr.snapshot.ceoStaffingScope.candidates.map(member => member.id)).not.toContain(DEFAULT_PROJECT_MANAGER_AGENT_ID);
  expect(hr.snapshot.ceoStaffingScope.candidates.map(member => member.id)).not.toContain(unrelated.id);
  expect(hr.snapshot.ceoStaffingScope.candidates.map(member => member.id)).not.toContain(outside.id);
  const candidate = hr.snapshot.ceoStaffingScope.candidates.find(member => member.id === specialist.id);
  expect(candidate).toBeDefined();
  await complete(hr.id, { agentRef: candidate.ref, reason: '复用当前适合交付的专岗' });
  const assigned = await read(target.id);
  expect(assigned).toMatchObject({ status: 'applied', receipt: { targetId: target.id, cardId: card.id } });
  expect(store.getCard(card.id).responsibleAgentId).toBe(DEFAULT_PROJECT_MANAGER_AGENT_ID);
  if (role === '软件开发') {
    expect(assigned.automation.status).toBe('needs-workspace');
    expect(starts).toHaveLength(2);
    const root = assigned.receipt.handoffId;
    const saved = JSON.parse(store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(root).workflow_json);
    expect(() => call('updateGoalWorkflow', { handoffId: root, action: 'dispatch', stepId: saved.steps[0].id, agentId: specialist.id }))
      .toThrow('goal-workflow-assignee-project-required');
    expect(() => createGoalWorkflowService(store).dispatchAuthorized(root, saved.steps[0].id, randomUUID(), specialist.id))
      .toThrow('goal-workflow-assignee-project-required');
    const { workspaceId, permissionPreset } = workspaceSelection;
    const fileTools = { workspaceId, permissionPreset };
    const preview = await call('previewGoalWorkflowContinuation', { handoffId: root, fileTools });
    await call('issueGoalWorkflowContinuation', { handoffId: root, fileTools, expectedPreviewDigest: preview.previewDigest,
      maxDispatches: preview.maxDispatches, maxModelRequests: 8, expiresAt: Date.now() + 60_000 });
    expect(starts).toHaveLength(3);
    expect(store.getHandoff(starts[2]).agentId).toBe(specialist.id);
  } else {
    expect(assigned).toMatchObject({ automation: { status: 'in-progress' },
      executionProgress: { phase: 'running', agentName: specialistName } });
    expect(starts).toHaveLength(3);
    expect(store.getHandoff(assigned.receipt.firstTaskId).agentId).toBe(specialist.id);
  }
});

it.each(['new', 'existing'])('binds an approved HR recommendation to the original %s project without granting file access', async (kind) => {
  const { store, save, begin, read, complete, starts, call, workspaceSelection } = await fixture();
  const projectName = '代码项目';
  const card = kind === 'existing' && store.saveCard({ title: projectName, projectName, description: '',
    responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
  const target = await save('给代码项目写一个 Python CSV 去重脚本');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind, reason: '需要开发岗', missingRole: '软件开发',
    ...(card ? { cardId: card.id, ownerId: DEFAULT_PROJECT_MANAGER_AGENT_ID } : { projectName, title: projectName }),
    steps: [{ ...oneStep[0], executionKind: 'file_write', requiredFiles: ['dedup_csv.py'] }] });
  const staffing = await read(target.id);
  const hrId = staffing.staffingProgress.handoffId;
  expect(starts).toEqual([ceo.handoffId, hrId]);
  const approval = { targetId: target.id, handoffId: staffing.handoffId, proposalDigest: staffing.proposalDigest,
    projectName, input: { requestId: randomUUID(), name: '隔离开发岗', projectName } };
  const hire = input => call('createCeoStaffingAgent', input);
  await expect(hire(approval)).rejects.toThrow('ceo-plan-staffing-not-ready');
  await complete(hrId, { agentRef: null, reason: '没有可复用的开发岗' });
  expect((await read(target.id)).automation).toMatchObject({ reason: 'staffing-no-match', approvalRole: '软件开发' });
  await expect(hire({ ...approval, projectName: '其他项目', input: { ...approval.input, projectName: '其他项目' } }))
    .rejects.toThrow('ceo-plan-staffing-project-mismatch');
  const expire = store.db.prepare('UPDATE workbench_ceo_goal_automation SET expires_at=? WHERE target_id=?');
  expire.run(Date.now() - 1, target.id);
  expect((await read(target.id)).automation).toMatchObject({ reason: 'staffing-expired' });
  await expect(hire(approval)).rejects.toThrow('ceo-plan-staffing-not-ready');
  expire.run(Date.now() + 60_000, target.id);
  expect(store.listAgents()).toHaveLength(5);
  const [approved, duplicate] = await Promise.all([hire(approval), hire(approval)]);
  expect(approved).toMatchObject({ roleLabel: '软件开发', projectName });
  expect(duplicate.id).toBe(approved.id);
  expect((await hire(approval)).id).toBe(approved.id);
  expect(store.listAgents()).toHaveLength(6);
  const paused = await read(target.id);
  expect(paused).toMatchObject({ status: 'applied', automation: { status: 'needs-workspace' },
    receipt: { targetId: target.id, firstTaskId: null } });
  expect(starts).toEqual([ceo.handoffId, hrId]);
  expect(store.getCard(paused.receipt.cardId).responsibleAgentId).toBe(card ? DEFAULT_PROJECT_MANAGER_AGENT_ID : approved.id);
  const root = paused.receipt.handoffId;
  const { workspaceId, permissionPreset } = workspaceSelection;
  const fileTools = { workspaceId, permissionPreset };
  const preview = await call('previewGoalWorkflowContinuation', { handoffId: root, fileTools });
  await call('issueGoalWorkflowContinuation', { handoffId: root, fileTools, expectedPreviewDigest: preview.previewDigest,
    maxDispatches: preview.maxDispatches, maxModelRequests: 8, expiresAt: Date.now() + 60_000 });
  expect(starts).toHaveLength(3);
  expect(store.getHandoff(starts[2]).agentId).toBe(approved.id);
});

it.each([
  ['正式上线', '将 AI一人公司 新版本正式上线'],
  ['外发动作', '把这张安全升级操作卡对外发给试用者。'],
  ['发给试用者', '把这张操作卡发给试用者。'],
  ['写完再外发', '写一份操作卡，然后把卡对外发给试用者。'],
  ['省略收件人的外发', '写一份对外发给试用者的通知草稿，用户决定后再发送。'],
])('keeps %s unlaunched before a decision', async (_label, goal) => {
  const { save, begin, read, complete, starts } = await fixture();
  const target = await save(goal);
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '请求来自当前业务', cardRef: 'C1', steps: oneStep });
  expect(await read(target.id)).toMatchObject({ status: 'ready',
    automation: { status: 'needs-approval', reason: 'execution-boundary' } });
  expect(starts).toEqual([ceo.handoffId]);
});

it('keeps a paused major proposal out of the normal Owner dispatch path', async () => {
  const { store, save, begin, read, complete, starts, call } = await fixture();
  const goal = '为合成试用项目追加预算 300 元。';
  const target = await save(goal);
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'new', projectName: '合成试用项目', title: '合成试用预算',
    reason: '建议创建预算工作项', memberRef: 'M1', steps: oneStep });
  const paused = await read(target.id);
  expect(paused).toMatchObject({ status: 'ready', automation: { status: 'needs-approval', reason: 'execution-boundary' } });
  const cardsBefore = store.listCards();
  const tasksBefore = store.db.prepare('SELECT id FROM workbench_handoffs ORDER BY rowid').all();
  expect(() => call('applyCeoGoalPlan', { targetId: target.id, handoffId: paused.handoffId,
    proposalDigest: paused.proposalDigest, plan: { ...paused.proposal, ownerId: DEFAULT_PROJECT_MANAGER_AGENT_ID } }))
    .toThrow('ceo-plan-execution-boundary');
  expect(store.listCards()).toEqual(cardsBefore);
  expect(store.db.prepare('SELECT id FROM workbench_handoffs ORDER BY rowid').all()).toEqual(tasksBefore);
  expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
  expect(starts).toEqual([ceo.handoffId]);
  const markup = renderToStaticMarkup(createElement(CeoGoalPlan, {
    adapter: {}, target: { id: target.id, goal, ceoGoalProgress: paused }, agents: store.listAgents(),
  }));
  expect(markup).toContain('执行步骤超出当前授权范围');
  expect(markup).toContain(oneStep[0].title);
  expect(markup).not.toContain('确认方案并派发第一步');
});

it('records an owner decline for a paused major decision without drafting or creating more tasks', async () => {
  const { store, save, begin, read, complete, starts, call } = await fixture();
  const target = await save('把这张合成操作卡对外发给试用者。');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'question', reason: '需要决定是否外发', question: '是否外发？',
    decision: { category: 'data_access', recommendation: '由用户决定', impact: '对外提供操作卡' } });
  const decision = await read(target.id);
  expect(decision.automation).toMatchObject({ status: 'needs-approval', reason: 'execution-boundary' });
  const selection = { targetId: target.id, handoffId: ceo.handoffId, proposalDigest: decision.proposalDigest };
  const saved = store.db.prepare('SELECT id FROM workbench_handoffs ORDER BY rowid').all();
  expect(() => call('prepareCeoGoalPlan', { targetId: target.id, previousHandoffId: ceo.handoffId,
    clarification: '不同意外发' })).toThrow('ceo-plan-execution-boundary');
  expect(() => call('declineCeoGoalDecision', { ...selection, proposalDigest: 'stale' })).toThrow('ceo-plan-stale');
  const declined = await call('declineCeoGoalDecision', selection);
  expect(declined).toMatchObject({ handoffId: ceo.handoffId, proposal: decision.proposal,
    automation: { status: 'declined', reason: 'owner-declined' }, progress: decision.progress });
  expect(await call('declineCeoGoalDecision', selection)).toEqual(declined);
  expect(store.listUnassignedTargets({ includeHandoffIds: true }).find(item => item.id === target.id))
    .toMatchObject({ handoffId: null, ceoDecisionDeclined: true });
  await begin(target.id);
  expect(await read(target.id)).toEqual(declined);
  expect(() => call('prepareCeoGoalPlan', { targetId: target.id, previousHandoffId: ceo.handoffId,
    clarification: '继续' })).toThrow('ceo-plan-execution-boundary');
  expect(() => call('createUnassignedTargetHandoff', { targetId: target.id })).toThrow('ceo-plan-execution-boundary');
  expect(() => call('createUnassignedTargetAttributionHandoff', { targetId: target.id })).toThrow('ceo-plan-execution-boundary');
  expect(store.db.prepare('SELECT id FROM workbench_handoffs ORDER BY rowid').all()).toEqual(saved);
  expect(starts).toEqual([ceo.handoffId]);
});

it('keeps a major business choice paused and lets the owner decline the saved decision after an attribution change', async () => {
  const { store, save, begin, read, complete, starts, call } = await fixture();
  const title = '合成库存项目';
  store.saveCard({ title, projectName: '合成一期库存', description: '' });
  const card = store.saveCard({ title, projectName: '合成二期库存', description: '' });
  const target = await save('给「合成库存项目」把结果对外发给试用者。');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', cardId: card.id, reason: '归属待核对', steps: oneStep });
  const decision = await read(target.id);
  expect(decision).toMatchObject({ status: 'question', proposal: { reason: '目标匹配多张业务卡片' },
    automation: { status: 'needs-approval', reason: 'execution-boundary' } });
  const retry = { targetId: target.id, previousHandoffId: ceo.handoffId, clarification: card.projectName };
  await expect(call('beginCeoGoal', retry)).rejects.toThrow('ceo-plan-execution-boundary');
  store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
  expect(await read(target.id)).toMatchObject({ status: 'stale' });
  await call('declineCeoGoalDecision', { targetId: target.id, handoffId: ceo.handoffId, proposalDigest: decision.proposalDigest });
  await expect(call('beginCeoGoal', retry)).rejects.toThrow('ceo-plan-execution-boundary');
  expect(await read(target.id)).toMatchObject({ status: 'stale', automation: { status: 'declined' } });
  expect(starts).toEqual([ceo.handoffId]);
});

it('requires an external delivery decision even when CEO only asks where to file the task', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const target = await save('把这张安全升级操作卡对外发给试用者。');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'question', reason: '尚未确定现有业务归属。', question: '这张操作卡要归入哪个业务再发给试用者？' });
  expect(await read(target.id)).toMatchObject({
    status: 'question', automation: { status: 'needs-approval', reason: 'execution-boundary' },
  });
  expect(starts).toEqual([ceo.handoffId]);
  expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
});

it.each([
  '写一份对外发给试用者的通知草稿。',
  '写一份对外发给试用者的通知草稿，先不要发送。',
  '写一份对外发给试用者的通知草稿，之后由我发送。',
  '只写操作卡，不对外发给试用者。',
  '写一份追加预算的审批草稿。',
  '请只起草一份正式上线方案，实际操作待我决定。',
  '整理一份追加预算的建议，暂不执行。',
])('runs a draft without opening a business decision: %s', async goal => {
  const { save, begin, read, complete, starts } = await fixture();
  const target = await save(goal);
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '对应业务的文字草稿', cardRef: 'C1', steps: oneStep });
  expect(await read(target.id)).toMatchObject({ status: 'applied', automation: { status: 'in-progress' } });
  expect(starts).toHaveLength(2);
});

it.each([
  '写一份追加预算的审批草稿，再付款 300 元。',
  '写一份追加预算草稿并实际增加预算。',
  '写一份追加预算草稿，实际增加预算 300 元。',
  '写一份正式上线方案，然后按方案执行。',
  '写一份正式上线方案，然后上线。',
  '写一份上线发布方案草稿之后正式上线。',
  '追加预算 300 元，记录成审批草稿。',
  '写一份发给客户的邮件草稿，我确认后，发送。',
  '写一份发给客户的通知草稿，随后发送这份草稿。',
  '写一份对外发给客户的通知草稿，再发送给客户。',
  '把这份通知发送给试用者。',
])('keeps the decision when the same request also asks for action: %s', goal => {
  expect(ceoGoalRequiresDecision(goal)).toBe(true);
});

it.each([
  '整理说明，再发送给内部测试 Agent。',
  '写一份发给试用者的通知草稿，再发给我查看。',
  '写一份发给试用者的通知草稿，再发送给内部审核员。',
])('does not treat internal handoffs as external delivery: %s', goal => {
  expect(ceoGoalRequiresDecision(goal)).toBe(false);
});

it('recognizes code maintenance, scripts and video as work types without treating research as execution', () => {
  for (const goal of ['写一个自动整理 CSV 的 Python 脚本', '给库存项目加一个导出按钮', '修一下登录报错并补测试', '修复升级后启动异常', '开发一个库存管理小程序']) {
    expect(ceoGoalRouting(goal)).toMatchObject({ kind: 'software', needsWorkspace: true });
  }
  expect(ceoGoalRouting('为青石门店写视频脚本和分镜')).toMatchObject({ kind: 'video', needsWorkspace: false });
  expect(ceoGoalRouting('调研如何写 Python 脚本')).toBeNull();
});

it('starts an operation-card revision about upgrade errors without asking for a file workspace', async () => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const support = await store.createAgent({ name: 'Windows 安装支持 Agent', roleLabel: '技术支持' });
  const card = store.saveCard({ title: 'Windows 试用支持', projectName: 'Windows 试用支持', description: '',
    responsibleAgentId: support.id });
  const goal = '在现有「Windows 试用支持」业务修订一页公开的安全升级操作卡，只交一份正文，由原技术支持岗位执行并独立复核。保留原文和步骤，修改处置说明：升级后核对异常时，停止升级并联系维护者，由维护者确认是否回退；已回退后任一核对异常，停止操作、保留现场并联系维护者，不得提示再回退。独立复核须逐项检查第三、四节一致；末句若仍把任何核对不符一律引向回退，必须退回并指出原句。只改文案，无文件操作，无安装，无外发。';
  const target = await save(goal);
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', cardId: card.id, ownerId: support.id, reason: '操作卡文案',
    steps: [{ title: '修订卡片异常处置', checks: ['区分升级异常和回退之后仍异常'] }] });
  const assigned = await read(target.id);
  expect(assigned).toMatchObject({ status: 'applied', automation: { status: 'in-progress' }, receipt: { cardId: card.id } });
  expect(starts).toEqual([ceo.handoffId, assigned.receipt.firstTaskId]);
  expect(store.getHandoff(assigned.receipt.firstTaskId).agentId).toBe(support.id);
  expect(store.getNativeTextAuthorization(assigned.receipt.firstTaskId)).toMatchObject({ allowDshFileTools: false });
});

it.each([
  ['帮「合成门店」写一段视频脚本和分镜，内容介绍代码怎么启动', { kind: 'video', projectName: '合成门店', needsWorkspace: false }],
  ['给「合成门店」做一支 30 秒宣传片', { kind: 'video', projectName: '合成门店', needsWorkspace: true, requiresVideoOutput: true }],
  ['给「合成门店」把已有素材剪成 20 秒的 MP4', { kind: 'video', projectName: '合成门店', needsWorkspace: true, requiresVideoOutput: true }],
  ['写一个 Python 脚本，把视频素材剪成片', { kind: 'software', projectName: '代码项目', needsWorkspace: true }],
  ['给门店写视频脚本介绍 Python', { kind: 'video', needsWorkspace: false }],
  ['开发一个合成短视频网站', { kind: 'software', needsWorkspace: true }],
  ['给「合成门店」写一个视频处理脚本', { kind: 'software', needsWorkspace: true }],
  ['给现有门店系统加一个导出 MP4 成片的按钮', { kind: 'software', needsWorkspace: true }],
  ['给合成发货项目页面加一个 MP4 下载按钮，交付 download_preview.js。', { kind: 'software', needsWorkspace: true }],
  ['给「合成发货统计」编写并在已授权工作区交付 shipment-counts.mjs。导出 JavaScript 函数 countShipmentLabels(labels)。只可写这一个文件。', { kind: 'software', needsWorkspace: true }],
  ['帮我写一个 TypeScript 函数，直接贴完整代码，不用改文件。', { kind: 'software', needsWorkspace: false }],
  ['给「代码项目」写 TypeScript 函数 normalizeMp4Name，只交源码正文，不修改文件。', { kind: 'software', needsWorkspace: false }],
  ['给「代码项目」写 TypeScript 函数，读取仓库中的 src/export.ts，只交源码正文。', { kind: 'software', needsWorkspace: true }],
  ['给「代码项目」写 TypeScript 函数，写入 src/export.ts，并贴完整代码。', { kind: 'software', needsWorkspace: true }],
])('uses the requested deliverable to route %s', (goal, routing) => {
  expect(ceoGoalRouting(goal)).toMatchObject(routing);
});

it('leaves negative requests and independent mixed deliverables to planning', () => {
  expect(ceoGoalRouting('调研现有 A 版素材的节奏', '合成视频项目')).toBeNull();
  expect(ceoGoalRouting('写一页 A 版说明，只交正文，不调用工具。', '合成视频项目')).toBeNull();
  expect(ceoGoalRouting('写口播视频脚本和分镜', '合成视频项目')).toMatchObject({ kind: 'video', needsWorkspace: false });
  expect(ceoGoalRouting('不要写视频脚本')).toBeNull();
  expect(ceoGoalRouting('不要生成 shipment-counts.mjs，只读项目目标。')).toBeNull();
  expect(ceoGoalRouting('写一段介绍 shipment-counts.mjs 的说明。')).toBeNull();
  expect(ceoGoalRouting('做一支合成宣传片，再开发一个门店登录系统')).toBeNull();
});

it('recognizes the previous video and code employee labels without crossing their specialties', () => {
  const software = { kind: 'software' };
  const video = { kind: 'video' };
  const developer = { name: '代码项目 Agent', roleLabel: '' };
  const producer = { name: '合成媒体服务', roleLabel: '视频制作' };
  expect(canExecuteCeoSpecialty(developer, software)).toBe(true);
  expect(canExecuteCeoSpecialty(producer, video)).toBe(true);
  expect(canExecuteCeoSpecialty(developer, video)).toBe(false);
  expect(canExecuteCeoSpecialty(producer, software)).toBe(false);
});

it.each([true, false])('keeps an MP4 delivery paused after HR checks for an editor (available: %s)', async available => {
  const { store, save, begin, read, complete, starts } = await fixture();
  const editor = available && await store.createAgent({ name: '合成视频剪辑 Agent', roleLabel: '视频剪辑' });
  const target = await save('给「合成门店」把已有素材剪成 20 秒的 MP4');
  const ceo = await begin(target.id);
  const before = store.listCards().length;
  await complete(ceo.handoffId, { kind: 'new', reason: '保留原视频目标', title: '合成门店', projectName: '合成门店',
    missingRole: '软件开发', steps: [{ title: '剪出 MP4', checks: ['核对时长及播放'] }] });
  const staffing = await read(target.id);
  expect(staffing).toMatchObject({ automation: { status: 'staffing' }, routing: { kind: 'video', requiresVideoOutput: true } });
  const hr = store.getHandoff(staffing.staffingProgress.handoffId);
  expect(hr.snapshot.ceoStaffingScope.role).toBe('视频剪辑');
  const candidate = editor && hr.snapshot.ceoStaffingScope.candidates.find(item => item.id === editor.id);
  if (editor) expect(candidate?.ref).toBeDefined();
  await complete(hr.id, { agentRef: candidate?.ref ?? null, reason: '完成候选核对' });
  expect(await read(target.id)).toMatchObject({ status: 'ready',
    automation: { status: 'blocked', reason: 'video-output-unavailable' } });
  expect(starts).toEqual([ceo.handoffId, hr.id]);
  expect(store.listCards()).toHaveLength(before);
});

it('reuses the exact previously approved card workspace for a later code task and stops after revocation', async () => {
  const { store, save, begin, read, complete, call, workspaceSelection } = await fixture();
  const card = store.saveCard({ title: '合成代码业务', projectName: '合成代码业务', description: '' });
  const developer = await store.createAgent({ name: '合成脚本开发者', projectName: '合成代码业务', roleLabel: '软件开发' });
  store.saveCard({ ...card, responsibleAgentId: developer.id });
  async function routedCode(suffix) {
    const target = await save('给合成代码业务写一个 Python 脚本' + suffix);
    const ceo = await begin(target.id);
    await complete(ceo.handoffId, { kind: 'existing', reason: '沿用已有代码业务', cardRef: 'C1',
      steps: [{ ...oneStep[0], executionKind: 'file_write', requiredFiles: ['fixture.py'] }] });
    return { target, state: await read(target.id) };
  }
  const first = await routedCode('，交付 fixture.py。只在测试工作区新建这一个文件。');
  expect(first.state.automation.status).toBe('needs-workspace');
  const root = first.state.receipt.handoffId;
  const { workspaceId, permissionPreset } = workspaceSelection;
  const fileTools = { workspaceId, permissionPreset };
  const preview = await call('previewGoalWorkflowContinuation', { handoffId: root, fileTools });
  const grant = await call('issueGoalWorkflowContinuation', { handoffId: root, fileTools, expectedPreviewDigest: preview.previewDigest,
    maxDispatches: preview.maxDispatches, maxModelRequests: 8, expiresAt: Date.now() + 60_000 });
  const firstTaskId = (await read(first.target.id)).receipt.firstTaskId;
  expect(store.getNativeTextAuthorization(firstTaskId).goalWorkflowStage).toMatchObject({ onlyWriteFile: 'fixture.py' });
  await call('approveCeoProjectWorkspace', { cardId: card.id, sourceHandoffId: root, sourceGrantId: grant.grantId,
    expiresAt: Date.now() + 60_000 });
  const second = await routedCode('乙');
  expect(second.state).toMatchObject({ automation: { status: 'in-progress' }, executionProgress: { phase: 'running' } });
  const taskId = second.state.receipt.firstTaskId;
  expect(store.getNativeTextAuthorization(taskId)).toMatchObject({ allowDshFileTools: true, maxModelRequests: 5 });
  expect(store.getManagedSessionExecutionChoice(taskId).nativeSessionSettings).toMatchObject(workspaceSelection);
  expect(await call('getVerifiedHandoffSession', { handoffId: taskId })).toEqual({ handoffId: taskId,
    sessionId: second.state.executionProgress.sessionId });
  const restricted = await routedCode('，交付 fixture.py。只可写这一个文件。');
  const restrictedTaskId = restricted.state.receipt.firstTaskId;
  const native = store.getNativeTextAuthorization(restrictedTaskId);
  expect(native.goalWorkflowStage).toMatchObject({ onlyWriteFile: 'fixture.py' });
  const stored = store.db.prepare('SELECT event_json FROM workbench_goal_workflow_continuation_events WHERE authorization_id=? AND event_type=?')
    .get(native.authorizationId, 'single-file-native-scope');
  expect(JSON.parse(stored.event_json)).toEqual({ file: 'fixture.py' });
  const setEvidence = store.db.prepare('UPDATE workbench_goal_workflow_continuation_events SET event_json=? WHERE event_key=?');
  setEvidence.run('{', `native-single-file:${native.authorizationId}`);
  expect(store.getNativeTextAuthorization(restrictedTaskId).goalWorkflowStage).toMatchObject({ invalidWriteScope: true });
  setEvidence.run(stored.event_json, `native-single-file:${native.authorizationId}`);
  const grantRow = store.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?')
    .get(native.goalWorkflowStage.grantId);
  const wrongPolicy = JSON.parse(grantRow.policy_json);
  delete wrongPolicy.plan[0].onlyWriteFile;
  store.db.prepare('UPDATE workbench_goal_workflow_continuations SET policy_json=? WHERE grant_id=?')
    .run(JSON.stringify(wrongPolicy), native.goalWorkflowStage.grantId);
  expect(store.getNativeTextAuthorization(restrictedTaskId).goalWorkflowStage).toMatchObject({ invalidWriteScope: true });
  store.db.prepare('UPDATE workbench_goal_workflow_continuations SET policy_json=? WHERE grant_id=?')
    .run(grantRow.policy_json, native.goalWorkflowStage.grantId);
  await call('revokeCeoProjectWorkspace', { cardId: card.id });
  const third = await routedCode('丙');
  expect(third.state).toMatchObject({ automation: { status: 'needs-workspace' }, receipt: { firstTaskId: null } });
});

it('releases a cold workflow slot on the bound aborted turn and admits a new assignment without restarting the old task', async () => {
  const { store, save, begin, read, complete, starts, product, executor } = await fixture();
  store.setExecutionConcurrency(1);
  const target = await save('替 AI一人公司 整理合成旧任务');
  const ceo = await begin(target.id);
  await complete(ceo.handoffId, { kind: 'existing', reason: '沿用已有业务', cardRef: 'C1', steps: oneStep });
  const dispatched = await read(target.id);
  await complete(dispatched.receipt.firstTaskId, { version: 1, summary: '旧任务隔离交付', metrics: [] });
  const review = (await read(target.id)).executionProgress;
  const old = store.getHandoff(review.handoffId);
  const { sessionId, requestId } = old.execution;
  store.failHandoffExecution(old.id, 'Host 停止', 'interrupted');
  store.db.prepare("UPDATE workbench_handoffs SET execution_host_json=json_set(execution_host_json,'$.hostInstance',?) WHERE id=?")
    .run(randomUUID(), old.id);
  store.db.prepare("UPDATE workbench_goal_workflow_continuations SET status='paused',reason='host-restarted' WHERE root_handoff_id=?")
    .run(dispatched.receipt.handoffId);
  expect(store.getExecutionSettings().activeCount).toBe(1);
  expect(store.listColdInterruptedWorkflowExecutions().map(task => task.id)).toEqual([old.id]);
  let mode = 'missing-end';
  const calls = [];
  const cold = new HandoffExecutor({ store, cwd: 'isolated', sessionController: {
    async *follow({ address }) {
      calls.push(address.sessionId);
      const events = [
        { type: 'turn/start', seq: 0, data: { turn: 1 } },
        { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: mode === 'wrong-request' ? randomUUID() : requestId } } },
      ];
      const paged = ['history-gap', 'verified-aborted'].includes(mode);
      if (paged) {
        for (let seq = 2; seq < 207; seq++) events.push({ type: 'turn/delta', seq, data: { turn: 1 } });
      }
      if (mode !== 'missing-end') events.push({ type: 'turn/end', seq: events.length, data: { turn: 1, reason: { kind: 'aborted' } } });
      yield { type: 'snapshot', cursor: events.at(-1).seq, hasMore: paged, records: events.slice(paged ? 8 : 0).map(event => ({ event })) };
    },
    async page() {
      const events = [
        { type: 'turn/start', seq: 0, data: { turn: 1 } },
        { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: requestId } } },
      ];
      for (let seq = 2; seq < 8; seq++) {
        if (seq !== 5 || mode !== 'history-gap') events.push({ type: 'turn/delta', seq, data: { turn: 1 } });
      }
      return { hasMore: false, records: events.map(event => ({ event })) };
    },
  } });
  try {
    for (const invalid of ['missing-end', 'wrong-request', 'history-gap']) {
      mode = invalid;
      expect(await cold.reconcileColdWorkflowSlots()).toEqual([]);
      expect(store.getHandoff(old.id).execution).toMatchObject({ status: 'interrupted', sessionId, requestId });
      expect(store.getExecutionSettings().activeCount).toBe(1);
    }
    mode = 'verified-aborted';
    product.attachExecutor({ ...executor, reconcileColdWorkflowSlots: () => cold.reconcileColdWorkflowSlots() });
    const before = starts.length;
    const fresh = await save('替 AI一人公司 整理重开后新任务');
    expect(await begin(fresh.id)).toMatchObject({ progress: { phase: 'running' } });
    expect(starts.slice(before)).toHaveLength(1);
    expect(starts.filter(id => id === old.id)).toHaveLength(1);
    expect(store.getHandoff(old.id).execution).toMatchObject({ status: 'failed', sessionId, requestId,
      diagnostic: { reasonKind: 'aborted' }, queue: { state: 'done' } });
    expect(product.goalWorkflowContinuation.get(dispatched.receipt.handoffId)).toMatchObject({ status: 'failed-result', reason: 'stage-failed' });
    expect(calls).toEqual([sessionId, sessionId, sessionId, sessionId]);
  } finally { await cold.dispose(); }
});
