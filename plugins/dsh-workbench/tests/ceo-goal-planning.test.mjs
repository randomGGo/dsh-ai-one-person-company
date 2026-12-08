import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createUnassignedTargetHandoffService } from '../src/host/unassigned-target-handoff.mjs';
import { createCeoGoalPlanning } from '../src/host/ceo-goal-planning.mjs';
import { createOperationsWorkspaceActions, registerOperatingProjectForCard } from '../src/host/operations-workspace.mjs';
import { buildExecutionPrompt, parseExecutionOutput } from '../src/host/execution.mjs';
import { buildCeoPlanPrompt, normalizeCeoPlanResponse } from '../src/host/ceo-plan-response.mjs';

const syntheticClarification = {
  kind: 'clarification', reason: '交付结构会影响后续复用',
  terms: [{ term: '验收标准', meaning: '判断成果是否合格的条件', whenToUse: '交付前核对' }],
  approaches: [{ name: '先定结构', description: '先确认交付物和范围', tradeoff: '前置核对多一步，减少返工' }],
  omissions: ['使用对象尚未明确'], uncertainties: [{ question: '是否需要归档？', basis: '原目标未说明保存位置' }], sources: [],
  recommendation: { approach: '先定结构', why: '可先确认交付物和验收' },
  rewrite: { goal: '整理门店交接记录', deliverables: ['交接记录'], acceptance: ['字段完整且可核对'], constraints: ['沿用现有业务'] },
};

it('normalizes a bounded clarification contract and keeps ordinary requests on the plan path', () => {
  const scope = { cards: [], members: [], clarification: '' };
  expect(normalizeCeoPlanResponse(syntheticClarification, { goal: '先帮我弄清楚再做：整理门店交接记录', ceoPlanScope: scope }))
    .toEqual(syntheticClarification);
  expect(() => normalizeCeoPlanResponse({ ...syntheticClarification, terms: [] }, { goal: 'x', ceoPlanScope: scope }))
    .toThrow('ceo-plan-invalid');
  const regular = buildCeoPlanPrompt({ goal: '整理门店交接记录', ceoPlanScope: scope });
  expect(regular).toContain('普通且明确的交办直接拟案，不增加澄清步骤');
  expect(regular).not.toContain('本轮必须先返回 clarification');
  const explicit = buildCeoPlanPrompt({ goal: '先帮我弄清楚再做：整理门店交接记录', ceoPlanScope: scope });
  expect(explicit).toContain('本轮必须先返回 clarification');
  expect(explicit).toContain('用户确认改写前不得生成执行拟案');
});

it('keeps automatic CEO steps focused on deliverables even when a template matches', () => {
  const goal = '写一页安装指南，先核对资料，交独立复核后交付';
  const scope = { cards: [], members: [], clarification: '' };
  const automatic = buildCeoPlanPrompt({ goal, ceoPlanScope: { ...scope, automated: true } });
  expect(automatic).toContain('将所需的资料核对、撰写和整理合成一个执行步骤');
  expect(automatic).toContain('自动派发会为每步安排独立复核');
  expect(automatic).toContain('代码验收保留用户明确要求的实际运行');
  expect(automatic).toContain('将匹配的模板内容用于成果和验收');
  expect(buildCeoPlanPrompt({ goal, ceoPlanScope: scope })).toContain('沿用匹配的分工、交付和复核步骤');
});

it('only lets an automatic budget revision group existing titles, checks and required files in order', () => {
  const snapshot = { purpose: 'query', goal: '交付两个合成脚本', ceoPlanScope: {
    automated: true, cards: [], members: [], clarification: '沿用原路径',
    budgetRetry: { maxSteps: 1, plan: {
      kind: 'existing', reason: '沿用合成业务', cardId: 'original-card', ownerId: 'original-agent',
      steps: ['first.ps1', 'second.ps1'].map(file => ({ title: '编写 ' + file, acceptance: '核对 ' + file + ' 的内容',
        executionKind: 'file_write', requiredFiles: [file] })),
    } },
  } };
  const prompt = buildCeoPlanPrompt(snapshot);
  expect(prompt).toContain('合并为不超过 1 个执行步骤');
  expect(prompt).toContain('沿用原路径');
  const revision = { kind: 'revision', groups: [[1, 2]] };
  expect(JSON.parse(parseExecutionOutput(JSON.stringify(revision), snapshot).summary)).toMatchObject({
    kind: 'existing', cardId: 'original-card', ownerId: 'original-agent',
    steps: [{ title: '编写 first.ps1、编写 second.ps1', acceptance: '核对 first.ps1 的内容\n核对 second.ps1 的内容',
      requiredFiles: ['first.ps1', 'second.ps1'] }],
  });
  expect(() => normalizeCeoPlanResponse({ ...revision, cardId: 'other-card' }, snapshot)).toThrow('ceo-plan-invalid-revision');
  for (const goal of ['第二步换一个 DSH 会话读取原文件', '第一步独立复核通过后，第二步再写说明']) {
    expect(normalizeCeoPlanResponse(revision, { ...snapshot, goal })).toEqual(snapshot.ceoPlanScope.budgetRetry.plan);
  }
  expect(normalizeCeoPlanResponse(revision, { ...snapshot, goal: '交付两个脚本。不用换一个 DSH 会话。' }).steps).toHaveLength(1);
  for (const groups of [[[1]], [[1, 1]], [[2, 1]], [[1], []]]) {
    expect(() => normalizeCeoPlanResponse({ ...revision, groups }, snapshot))
      .toThrow('ceo-plan-invalid-revision');
  }
  const tooLong = structuredClone(snapshot);
  tooLong.ceoPlanScope.budgetRetry.plan.steps[0].acceptance = '前'.repeat(510);
  tooLong.ceoPlanScope.budgetRetry.plan.steps[1].acceptance = '后'.repeat(510);
  expect(normalizeCeoPlanResponse(revision, tooLong)).toEqual(tooLong.ceoPlanScope.budgetRetry.plan);
  expect(() => parseExecutionOutput(JSON.stringify({ version: 1, metrics: [], summary: JSON.stringify(snapshot.ceoPlanScope.budgetRetry.plan) }), snapshot))
    .toThrow('直接查询任务不得回写指标');
});

it('reads direct CEO plan JSON and preserves the legacy response contract', () => {
  const plan = { kind: 'question', reason: '交付对象不明', question: '这份指南给谁使用？' };
  const json = JSON.stringify(plan);
  const snapshot = { purpose: 'query', ceoPlanScope: { cards: [], members: [] } };
  expect(parseExecutionOutput(json, snapshot)).toEqual({ summary: json, metrics: [] });
  const fence = String.fromCharCode(96).repeat(3);
  expect(parseExecutionOutput(fence + 'json\n' + json + '\n' + fence, snapshot)).toEqual({ summary: json, metrics: [] });
  expect(parseExecutionOutput(JSON.stringify({ version: 1, summary: json, metrics: [] }), snapshot))
    .toEqual({ summary: json, metrics: [] });
  expect(() => parseExecutionOutput(JSON.stringify({ ...plan, metrics: [{ id: 'any' }] }), snapshot)).toThrow('不得回写指标');
  expect(() => parseExecutionOutput(json, { purpose: 'query' })).toThrow('不符合结构化结果格式');
});

it('recovers an explicitly requested file attached to a single automatic CEO step with long acceptance', () => {
  const snapshot = { purpose: 'query', goal: '为合成项目编写并交付 Verify-PilotPackage.ps1',
    ceoPlanScope: { automated: true, clarification: '', cards: [{ id: 'workspace-card', projectName: '合成项目' }],
      members: [{ id: 'workspace-owner', projectName: '合成项目' }] } };
  const checks = Array.from({ length: 9 }, (_, index) => `第${index + 1}项验收${'合成要求'.repeat(15)}`);
  const response = { kind: 'existing', reason: '合成项目', cardRef: 'C1', memberRef: 'M1',
    steps: [{ title: '编写校验脚本', checks }], executionKind: 'file_write', requiredFiles: ['Verify-PilotPackage.ps1'] };
  const parsed = JSON.parse(parseExecutionOutput(JSON.stringify(response), snapshot).summary);
  expect(parsed.steps[0]).toMatchObject({ acceptance: checks.join('\n'), executionKind: 'file_write',
    requiredFiles: ['Verify-PilotPackage.ps1'] });
  expect(() => normalizeCeoPlanResponse({ ...response, requiredFiles: ['unrequested.ps1'] }, snapshot)).toThrow('ceo-plan-invalid');
  expect(() => normalizeCeoPlanResponse({ ...response, steps: [...response.steps, { title: '另一步', checks: ['合成验收'] }] }, snapshot))
    .toThrow('ceo-plan-invalid');
});
it('resolves card and member references within the frozen scope', () => {
  const step = { title: '整理清单', acceptance: '列出各项' };
  const snapshot = { goal: '请沿用门店巡检卡', purpose: 'query', ceoPlanScope: {
    cards: [{ id: 'card-a', title: '门店巡检卡', projectName: '门店', responsibleAgentId: 'member-a' },
      { id: 'card-b', title: '图书卡', projectName: '读书会', responsibleAgentId: 'member-b' }],
    members: [{ id: 'member-a', projectName: null }, { id: 'member-b', projectName: '读书会' }],
    chosenCardId: null, clarification: '',
  } };
  const plan = { kind: 'existing', reason: '复用业务', steps: [step] };
  const parse = input => JSON.parse(parseExecutionOutput(JSON.stringify(input), snapshot).summary);
  expect(parse({ ...plan, cardRef: 'C1', memberRef: 'M2' })).toMatchObject({ cardId: 'card-a', ownerId: 'member-a' });
  expect(parse({ ...plan, ownerId: 'card-a' })).toMatchObject({ cardId: 'card-a', ownerId: 'member-a' });
  expect(parse({ ...plan, ownerId: 'card-b' })).toMatchObject({ kind: 'question' });
  expect(parse({ ...plan, cardRef: 'M1', memberRef: 'C1' })).toMatchObject({ kind: 'question' });
  expect(parse({ ...plan, cardRef: 'C1', cardId: 'card-b' })).toMatchObject({ kind: 'question' });
});

it('requires a grounded new project name for staffing and prioritizes explicit clarification', () => {
  const snapshot = { goal: '新建星河项目，缺少登记员', purpose: 'query', ceoPlanScope: {
    cards: [], members: [{ id: 'coordinator', projectName: null }], clarification: '',
  } };
  const plan = { kind: 'new', reason: '目前缺岗', title: '星河登记表', projectName: '星河',
    memberRef: 'M1', missingRole: '登记员', steps: [{ title: '制作登记表', acceptance: '包含登记日期' }] };
  const parse = input => JSON.parse(parseExecutionOutput(JSON.stringify(input), snapshot).summary);
  expect(parse(plan)).toMatchObject({ kind: 'new', projectName: '星河', ownerId: null, missingRole: '登记员' });
  expect(parse({ ...plan, projectName: null })).toMatchObject({ kind: 'question', question: expect.stringContaining('新业务') });
  expect(parse({ ...plan, projectName: '其他项目' })).toMatchObject({ kind: 'question' });
  expect(parse({ ...plan, question: '登记表给哪个班组使用？' })).toEqual({
    kind: 'question', reason: '目前缺岗', question: '登记表给哪个班组使用？',
  });
});

import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const directories = [];
const stores = [];

async function fixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ceo-goal-plan-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  const card = store.saveCard({ title: '合成现有卡', projectName: '合成项目', description: '隔离测试卡' });
  const otherCard = store.saveCard({ title: '合成另一张卡', projectName: '合成项目', description: '隔离测试卡' });
  store.saveCard({ title: '其他项目候选卡', projectName: '另一项目', description: '隔离测试卡' });
  const owner = await store.createAgent({ name: '合成项目负责人', description: '负责合成项目', projectName: '合成项目' });
  const otherOwner = await store.createAgent({ name: '另一位合成负责人', description: '负责合成项目', projectName: '合成项目' });
  const globalOwner = await store.createAgent({ name: '全局合成负责人', description: '可负责任一项目', projectName: null });
  store.saveCard({ ...store.getCard(card.id), responsibleAgentId: owner.id });
  store.saveCard({ ...store.getCard(otherCard.id), responsibleAgentId: owner.id });
  const wrongProjectOwner = await store.createAgent({ name: '其他项目负责人', description: '负责另一项目', projectName: '另一项目' });
  const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '整理并交付合成目标' });
  store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
  const goalWorkflow = createGoalWorkflowService(store);
  const targetHandoff = createUnassignedTargetHandoffService(store);
  const service = createCeoGoalPlanning({ store, goalWorkflow, unassignedTargetHandoff: targetHandoff, isOwnerAction: () => true });
  return { stateDir, store, owner, otherOwner, globalOwner, wrongProjectOwner, card, otherCard, target, goalWorkflow, targetHandoff, service };
}

function completePlan(store, prepared, plan) {
  const handoffId = prepared.handoffId;
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed', execution_result_json=?, execution_completed_at=? WHERE id=?`)
    .run(JSON.stringify({ summary: JSON.stringify(plan), metrics: [] }), new Date().toISOString(), handoffId);
  return serviceState(handoffId);

  function serviceState(id) { return store.getHandoff(id); }
}

function existingPlan(cardId, ownerId) {
  return { reason: '现有卡适合此目标', kind: 'existing', cardId, ownerId,
    steps: [{ title: '整理结果', acceptance: '整理结果可核对' }] };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('CEO goal planning service', () => {
  it('registers a new CEO project under its stable card ID before recording the original-task receipt', async () => {
    const { store, globalOwner, target, goalWorkflow, targetHandoff } = await fixture();
    const operations = createOperationsWorkspaceActions({ store, requireOwner() {} });
    const service = createCeoGoalPlanning({ store, goalWorkflow, unassignedTargetHandoff: targetHandoff,
      isOwnerAction: () => true, registerOperatingProject: input => registerOperatingProjectForCard(store, input.cardId, input.preset) });
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = { kind: 'new', reason: '需要新项目', title: '新建营运项目', projectName: '新建营运项目',
      ownerId: globalOwner.id, steps: [{ title: '完成首个交付', acceptance: '交付可核对' }] };
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    const receipt = service.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan });
    expect(store.db.prepare('SELECT preset FROM workbench_operating_projects WHERE card_id=?').get(receipt.cardId))
      .toEqual({ preset: 'general' });
    expect(operations.listOperatingProjects()).toContainEqual(expect.objectContaining({ cardId: receipt.cardId,
      name: '新建营运项目', preset: 'general' }));
    expect(store.getHandoff(receipt.firstTaskId)).toMatchObject({ cardId: receipt.cardId, execution: { status: 'pending' } });
    expect(service.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan })).toEqual(receipt);
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_operating_projects WHERE card_id=?')
      .get(receipt.cardId).count)).toBe(1);
  });

  it('requires confirmation of the exact clarification result before preparing a CEO proposal', async () => {
    const { store, service } = await fixture();
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '先帮我弄清楚再做：整理门店交接记录' });
    const clarification = service.prepareCeoGoalPlan({ targetId: target.id });
    completePlan(store, clarification, syntheticClarification);
    const result = service.getCeoGoalPlan({ targetId: target.id });
    expect(result).toMatchObject({ status: 'clarification', proposal: syntheticClarification });
    expect(() => service.prepareCeoGoalPlan({ targetId: target.id, previousHandoffId: result.handoffId,
      clarification: JSON.stringify(syntheticClarification.rewrite) })).toThrow('ceo-plan-rewrite-confirmation-required');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_handoffs').get().count)).toBe(1);

    const confirm = { targetId: target.id, previousHandoffId: result.handoffId, confirmedRewriteDigest: result.proposalDigest };
    const confirmed = service.prepareCeoGoalPlan(confirm);
    expect(confirmed.status).toBe('prepared');
    expect(service.prepareCeoGoalPlan(confirm).handoffId).toBe(confirmed.handoffId);
    expect(confirmed.scope.confirmedRewrite).toEqual(syntheticClarification.rewrite);
    const prompt = buildExecutionPrompt(store.getHandoff(confirmed.handoffId).snapshot);
    expect(prompt).toContain('用户已确认以下需求改写');
    expect(prompt).toContain(syntheticClarification.rewrite.goal);
    expect(prompt).toContain('先帮我弄清楚再做');
    expect(prompt).not.toContain('本轮必须先返回 clarification');
    completePlan(store, confirmed, { kind: 'question', reason: '缺项目名', question: '用哪个项目？' });
    const followUp = service.prepareCeoGoalPlan({ targetId: target.id, previousHandoffId: confirmed.handoffId, clarification: '门店交接' });
    expect(followUp.scope.confirmedRewrite).toEqual(syntheticClarification.rewrite);
  });

  it('requires Owner identity before reading or mutating planning state', async () => {
    const { store, target, goalWorkflow, targetHandoff } = await fixture();
    const denied = createCeoGoalPlanning({ store, goalWorkflow, unassignedTargetHandoff: targetHandoff, isOwnerAction: () => false });
    expect(() => denied.saveCeoPlanningTarget({ requestId: randomUUID(), goal: '不应保存' })).toThrow('owner-required');
    expect(() => denied.getCeoGoalPlan({ targetId: target.id })).toThrow('owner-required');
    expect(() => denied.prepareCeoGoalPlan({ targetId: target.id })).toThrow('owner-required');
    expect(() => denied.applyCeoGoalPlan({ targetId: target.id, handoffId: 'x', proposalDigest: 'x', plan: {} }))
      .toThrow('owner-required');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_ceo_goal_plans').get().count)).toBe(0);
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_handoffs').get().count)).toBe(0);
  });

  it('applies once, replays the same confirmation, and leaves the executor task pending', async () => {
    const { store, owner, card, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const query = store.getHandoff(prepared.handoffId);
    expect(query).toMatchObject({ cardId: null, execution: { status: 'pending' }, snapshot: {
      purpose: 'query', queryScope: { version: 1, kind: 'question-only' }, ceoPlanScope: prepared.scope,
    } });
    const prompt = buildExecutionPrompt(query.snapshot);
    expect(prompt).toContain(card.title);
    expect(prompt).not.toContain(card.id);
    expect(prompt).not.toContain(owner.id);
    expect(prompt).toContain('直接输出一个方案 JSON 对象');
    expect(prompt).not.toContain(card.description);
    expect(prompt).not.toContain('指标');

    const plan = existingPlan(card.id, owner.id);
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    expect(ready).toMatchObject({ status: 'ready', proposal: plan });
    const input = { targetId: target.id, handoffId: ready.handoffId, proposalDigest: ready.proposalDigest, plan };
    const receipt = service.applyCeoGoalPlan(input);
    expect(service.applyCeoGoalPlan(input)).toEqual(receipt);
    expect(store.getUnassignedTarget(target.id).cardId).toBe(card.id);
    expect(store.getHandoff(receipt.handoffId).execution.status).toBe('pending');
    expect(store.getHandoff(receipt.firstTaskId).execution.status).toBe('pending');
    expect(service.getCeoGoalPlan({ targetId: target.id })).toMatchObject({ status: 'applied', receipt });
    expect(Number(store.db.prepare("SELECT count(*) AS count FROM workbench_handoffs WHERE execution_status IN ('starting','running','queued')").get().count)).toBe(0);
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(1);
  });

  it('rejects a repeated confirmation that changes any part of the applied plan', async () => {
    const { store, owner, card, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = existingPlan(card.id, owner.id);
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    const input = { targetId: target.id, handoffId: ready.handoffId, proposalDigest: ready.proposalDigest, plan };
    service.applyCeoGoalPlan(input);
    expect(() => service.applyCeoGoalPlan({ ...input, plan: { ...plan, reason: '改过的确认' } }))
      .toThrow('ceo-plan-already-applied');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(1);
  });

  it('rejects application after the target revision changes', async () => {
    const { store, owner, card, otherCard, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = existingPlan(card.id, owner.id);
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: otherCard.id, expectedCardId: card.id });
    expect(service.getCeoGoalPlan({ targetId: target.id }).status).toBe('stale');
    expect(() => service.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan })).toThrow('ceo-plan-stale');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(0);
    expect(store.getUnassignedTarget(target.id).cardId).toBe(otherCard.id);
  });

  it('rejects a card-owner change since the candidate scope was frozen', async () => {
    const { store, owner, otherOwner, card, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = existingPlan(card.id, owner.id);
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    store.saveCard({ ...store.getCard(card.id), responsibleAgentId: otherOwner.id });
    expect(() => service.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan })).toThrow('ceo-plan-stale');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(0);
    expect(store.getUnassignedTarget(target.id).cardId).toBe(card.id);
  });

  it('revalidates a different card explicitly selected by the Owner', async () => {
    const { store, owner, otherOwner, otherCard, card, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const modelPlan = existingPlan(card.id, owner.id);
    completePlan(store, prepared, modelPlan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    store.saveCard({ ...store.getCard(otherCard.id), responsibleAgentId: otherOwner.id });
    expect(service.getCeoGoalPlan({ targetId: target.id }).status).toBe('ready');
    const ownerSelectedPlan = existingPlan(otherCard.id, otherOwner.id);
    expect(() => service.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan: ownerSelectedPlan })).toThrow('ceo-plan-card-changed');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(0);
  });

  it('allows explicit Owner selection of a live eligible new hire while rejecting disabled, wrong-project, or CEO assignments', async () => {
    const { store, card, globalOwner, wrongProjectOwner, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = { reason: '新卡草案', kind: 'new', title: '合成新卡', projectName: '合成项目', ownerId: globalOwner.id,
      steps: [{ title: '整理结果', acceptance: '整理结果可核对' }] };
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    expect(ready.status).toBe('ready');
    const lateOwner = await store.createAgent({ name: '冻结后新增负责人', description: '合成范围外', projectName: null });
    expect(prepared.scope.members.some(member => member.id === lateOwner.id)).toBe(false);
    const disabled = await store.createAgent({ name: '停用负责人', description: '', projectName: null });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(disabled.id);
    const apply = ownerId => service.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan: { ...plan, ownerId } });
    expect(() => apply(DEFAULT_CEO_AGENT_ID)).toThrow('ceo-plan-owner-required');
    expect(() => apply(wrongProjectOwner.id)).toThrow('agent-project-mismatch');
    expect(() => apply(disabled.id)).toThrow('agent-unavailable');
    const receipt = apply(lateOwner.id);
    expect(store.getCard(receipt.cardId)).toMatchObject({ title: plan.title, projectName: plan.projectName, responsibleAgentId: lateOwner.id });
    expect(store.getHandoff(receipt.firstTaskId).execution.status).toBe('pending');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(1);
  });

  it('saves a staffing hire into the exact ready new-project scope and replays the same request', async () => {
    const { store, globalOwner, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const projectName = 'CEO 拟案新项目';
    const plan = { reason: '新项目需要专属负责人', kind: 'new', title: '新项目交付卡', projectName,
      ownerId: globalOwner.id, steps: [{ title: '完成首个交付', acceptance: '交付可核对' }] };
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    const initialCards = Number(store.db.prepare('SELECT count(*) AS count FROM workbench_cards').get().count);
    const initialHandoffs = Number(store.db.prepare('SELECT count(*) AS count FROM workbench_handoffs').get().count);
    const staffingInput = { requestId: randomUUID(), name: '新项目专属负责人', description: '负责新项目交付', projectName };
    const saved = await service.createCeoStaffingAgent({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, projectName, input: staffingInput });
    expect(await service.createCeoStaffingAgent({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, projectName, input: staffingInput })).toEqual(saved);
    expect(saved.projectName).toBe(projectName);
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_cards').get().count)).toBe(initialCards);
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_handoffs').get().count)).toBe(initialHandoffs);
    await expect(store.createAgent({ name: '越权项目成员', projectName: '未拟案项目' })).rejects.toThrow();

    const receipt = service.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan: { ...plan, ownerId: saved.id } });
    expect(store.getCard(receipt.cardId)).toMatchObject({ projectName, responsibleAgentId: saved.id });
    expect(store.getHandoff(receipt.firstTaskId).execution.status).toBe('pending');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(1);
  });

  it.each(['new', 'existing'])('assigns the saved hire through the CEO proposal for %s projects', async kind => {
    const { stateDir, store, otherCard, target, service } = await fixture();
    const projectName = kind === 'new' ? '拟建合成业务' : otherCard.projectName;
    if (kind === 'existing') store.saveCard({ ...store.getCard(otherCard.id), responsibleAgentId: null });
    const proposed = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = { kind, reason: '缺专岗', ownerId: null, missingRole: '演示执行岗',
      ...(kind === 'new' ? { title: '拟建卡', projectName } : { cardId: otherCard.id }),
      steps: [{ title: '制作交付', acceptance: '完成交付核对' }] };
    completePlan(store, proposed, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    const counts = () => ['workbench_cards', 'workbench_handoffs'].map(table =>
      store.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total);
    const initial = counts();
    const input = { targetId: target.id, handoffId: ready.handoffId, proposalDigest: ready.proposalDigest,
      projectName, input: { requestId: randomUUID(), name: '演示执行岗', projectName } };
    const [saved, replay] = await Promise.all([service.createCeoStaffingAgent(input), service.createCeoStaffingAgent(input)]);
    expect(replay).toEqual(saved);
    expect(counts()).toEqual(initial);
    const staffed = service.getCeoGoalPlan({ targetId: target.id });
    expect(staffed).toMatchObject({ status: 'ready', proposalDigest: ready.proposalDigest, staffedOwnerId: saved.id });
    expect(staffed.scope).toEqual(ready.scope);
    expect(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workbench_ceo_plan_staffing'").get()).toBeUndefined();
    if (kind === 'existing') {
      store.db.exec(`CREATE TABLE workbench_ceo_plan_staffing (
        handoff_id TEXT PRIMARY KEY REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL, project_name TEXT NOT NULL
      ) STRICT`);
      store.db.prepare('INSERT INTO workbench_ceo_plan_staffing VALUES (?,?,?)').run(ready.handoffId, saved.id, projectName);
      store.db.prepare("UPDATE workbench_ceo_goal_plans SET scope_json=json_remove(scope_json, '$.staffing') WHERE handoff_id=?").run(ready.handoffId);
    }
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    const reloadedPlanner = createCeoGoalPlanning({ store: reopened, goalWorkflow: createGoalWorkflowService(reopened),
      unassignedTargetHandoff: createUnassignedTargetHandoffService(reopened), isOwnerAction: () => true });
    expect(reloadedPlanner.getCeoGoalPlan({ targetId: target.id }).staffedOwnerId).toBe(saved.id);
    await expect(reloadedPlanner.createCeoStaffingAgent({ ...input, input: { ...input.input, requestId: randomUUID(), name: '重复演示执行岗' } }))
      .rejects.toThrow('ceo-plan-staffing-already-filled');
    const receipt = service.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan: { ...plan, ownerId: staffed.staffedOwnerId } });
    expect(store.getCard(receipt.cardId)).toMatchObject({ projectName, responsibleAgentId: saved.id });
    expect(store.getHandoff(receipt.firstTaskId)).toMatchObject({ agentId: saved.id, execution: { status: 'pending' } });
  });

  it('keeps ordinary clarification and a board decision separate, and reads itemized acceptance', () => {
    const snapshot = { purpose: 'query', goal: '给青河写一份安装指南',
      queryScope: { version: 1, kind: 'question-only' },
      ceoPlanScope: { cards: [], members: [], clarification: '' } };
    const read = value => JSON.parse(parseExecutionOutput(JSON.stringify(value), snapshot).summary);
    const question = { kind: 'question', reason: '对象不清', question: '指南给谁看？' };
    expect(read(question)).toEqual(question);
    const decision = { category: 'budget', recommendation: '先按现有投入完成首批',
      impact: '新增环境需要额外投入' };
    expect(read({ ...question, decision })).toEqual({ ...question, decision });
    expect(() => read({ ...question, decision: { ...decision, category: 'routine_rework' } }))
      .toThrow('ceo-plan-invalid');
    const plan = { kind: 'new', reason: '新业务', title: '安装指南', projectName: '青河',
      steps: [{ title: '写指南', checks: ['确认可见成功结果', '保留回退路径', '保留回退路径'] }] };
    expect(() => read({ ...plan, decision })).toThrow('ceo-plan-invalid');
    expect(read(plan).steps[0].acceptance).toBe('确认可见成功结果\n保留回退路径');
    expect(buildExecutionPrompt(snapshot)).toContain('本次目标已有本地流程模板');
  });

  it('rejects staffing when the CEO proposal became stale before save', async () => {
    const { store, globalOwner, card, otherCard, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = { reason: '拟新建项目', kind: 'new', title: '新项目卡', projectName: '待建项目',
      ownerId: globalOwner.id, steps: [{ title: '首步', acceptance: '完成首步' }] };
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: otherCard.id, expectedCardId: card.id });
    await expect(service.createCeoStaffingAgent({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, projectName: plan.projectName,
      input: { requestId: randomUUID(), name: '过期方案成员', projectName: plan.projectName } }))
      .rejects.toThrow('ceo-plan-stale');
    expect(store.listAgents().some(agent => agent.name === '过期方案成员')).toBe(false);
  });

  it('rejects a staffing save for a project name different from the ready proposal', async () => {
    const { store, globalOwner, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = { reason: '拟新建项目', kind: 'new', title: '新项目卡', projectName: '拟案项目',
      ownerId: globalOwner.id, steps: [{ title: '首步', acceptance: '完成首步' }] };
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    expect(() => service.createCeoStaffingAgent({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, projectName: plan.projectName,
      input: { requestId: randomUUID(), name: '项目不匹配成员', projectName: '其他项目' } }))
      .toThrow('ceo-plan-staffing-project-mismatch');
    expect(store.listAgents().some(agent => agent.name === '项目不匹配成员')).toBe(false);
  });

  it('marks a model plan invalid when its owner was not in the frozen prompt scope', async () => {
    const { store, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const lateOwner = await store.createAgent({ name: '模型范围外负责人', description: '', projectName: null });
    const plan = { reason: '新项目草案', kind: 'new', title: '合成新卡', projectName: '新合成项目', ownerId: lateOwner.id,
      steps: [{ title: '整理结果', acceptance: '整理结果可核对' }] };
    completePlan(store, prepared, plan);
    expect(service.getCeoGoalPlan({ targetId: target.id }).status).toBe('invalid');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(0);
  });

  it('marks a candidate with an escaping required-file path invalid', async () => {
    const { store, owner, card, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = { ...existingPlan(card.id, owner.id), steps: [{ title: '写入结果', acceptance: '文件可读取',
      executionKind: 'file_write', requiredFiles: ['../outside.md'] }] };
    completePlan(store, prepared, plan);
    expect(service.getCeoGoalPlan({ targetId: target.id }).status).toBe('invalid');
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(0);
  });

  it('keeps a normal target handoff from appearing current for a prepared CEO plan', async () => {
    const { store, target, targetHandoff, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    expect(store.isCurrentCeoGoalPlanHandoff(prepared.handoffId)).toBe(true);
    targetHandoff.create(target.id);
    expect(service.getCeoGoalPlan({ targetId: target.id }).status).toBe('stale');
    expect(store.isCurrentCeoGoalPlanHandoff(prepared.handoffId)).toBe(false);
  });

  it('replays the durable confirmation receipt after reopening the isolated store', async () => {
    const { stateDir, store, owner, card, target, service } = await fixture();
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const plan = existingPlan(card.id, owner.id);
    completePlan(store, prepared, plan);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    const input = { targetId: target.id, handoffId: ready.handoffId, proposalDigest: ready.proposalDigest, requestId: randomUUID(), plan };
    const receipt = service.applyCeoGoalPlan(input);
    expect(receipt.requestId).toBe(input.requestId);
    stores.splice(stores.indexOf(store), 1);
    store.close();

    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    const goalWorkflow = createGoalWorkflowService(reopened);
    const targetHandoff = createUnassignedTargetHandoffService(reopened);
    const reopenedService = createCeoGoalPlanning({ store: reopened, goalWorkflow, unassignedTargetHandoff: targetHandoff,
      isOwnerAction: () => true });
    expect(reopenedService.getCeoGoalPlan({ targetId: target.id })).toMatchObject({ status: 'applied', receipt });
    expect(reopenedService.applyCeoGoalPlan(input)).toEqual(receipt);
    expect(() => reopenedService.applyCeoGoalPlan({ ...input, requestId: randomUUID() })).toThrow('ceo-plan-already-applied');
    expect(reopened.listUnassignedTargets({ includeHandoffIds: true }).find(item => item.id === target.id))
      .toMatchObject({ ceoPlanApplied: true, handoffId: receipt.handoffId });
    expect(Number(reopened.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(1);
    expect(Number(reopened.db.prepare('SELECT count(*) AS count FROM workbench_unassigned_target_handoffs').get().count)).toBe(1);
  });

  it('rolls back card, target link, workflow, and handoffs when dispatch fails', async () => {
    const { store, globalOwner, target, card, goalWorkflow, targetHandoff } = await fixture();
    const prepared = createCeoGoalPlanning({ store, goalWorkflow, unassignedTargetHandoff: targetHandoff, isOwnerAction: () => true })
      .prepareCeoGoalPlan({ targetId: target.id });
    const plan = { reason: '新卡草案', kind: 'new', title: '回滚专用新卡', projectName: '合成项目', ownerId: globalOwner.id,
      steps: [{ title: '整理结果', acceptance: '整理结果可核对' }] };
    completePlan(store, prepared, plan);
    const ready = createCeoGoalPlanning({ store, goalWorkflow, unassignedTargetHandoff: targetHandoff, isOwnerAction: () => true })
      .getCeoGoalPlan({ targetId: target.id });
    const failingWorkflow = { ...goalWorkflow, update(input) {
      if (input.action === 'dispatch') throw new Error('synthetic-dispatch-failure');
      return goalWorkflow.update(input);
    } };
    const failingService = createCeoGoalPlanning({ store, goalWorkflow: failingWorkflow,
      unassignedTargetHandoff: targetHandoff, isOwnerAction: () => true });
    const initialCards = Number(store.db.prepare('SELECT count(*) AS count FROM workbench_cards').get().count);
    const initialHandoffs = Number(store.db.prepare('SELECT count(*) AS count FROM workbench_handoffs').get().count);
    expect(() => failingService.applyCeoGoalPlan({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, plan })).toThrow('synthetic-dispatch-failure');
    expect(store.getUnassignedTarget(target.id).cardId).toBe(card.id);
    expect(store.getCardByTitle?.(plan.title) ?? store.db.prepare('SELECT id FROM workbench_cards WHERE title=?').get(plan.title)).toBeFalsy();
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_cards').get().count)).toBe(initialCards);
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_handoffs').get().count)).toBe(initialHandoffs);
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_goal_workflows').get().count)).toBe(0);
    expect(Number(store.db.prepare('SELECT count(*) AS count FROM workbench_unassigned_target_handoffs').get().count)).toBe(0);
  });
});
