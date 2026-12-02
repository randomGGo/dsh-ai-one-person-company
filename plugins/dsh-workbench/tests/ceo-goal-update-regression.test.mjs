import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ceoGoalUpdateCases } from './fixtures/ceo-goal-update-cases.mjs';
import { parseExecutionOutput } from '../src/host/execution.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createUnassignedTargetHandoffService } from '../src/host/unassigned-target-handoff.mjs';
import { createCeoGoalPlanning } from '../src/host/ceo-goal-planning.mjs';

const cardNames = { orchid: '兰亭门店巡检', course: '新手摄影微课', catalog: '青禾商品目录', welcome: '星野社群欢迎资料' };
const cardProject = { orchid: '兰亭小店', course: '摄影入门课', catalog: '青禾杂货铺', welcome: '星野社群' };
const cards = Object.keys(cardNames).map(id => ({ id, title: cardNames[id], projectName: cardProject[id], responsibleAgentId: null }));
const members = [{ id: 'synthetic-pm', name: '合成协调员', projectName: null, roleLabel: '项目协调' }];
const stores = [];
const directories = [];

function planFor(test, clarified = false) {
  const expected = clarified ? (test.expected ?? test) : test;
  if (!expected.kind && test.category === 'question') {
    return { kind: 'question', reason: '目标归属不明确', question: test.question };
  }
  const kind = expected.kind ?? (test.category === 'existing' || test.card ? 'existing' : 'new');
  return {
    kind, reason: '合成回归用例',
    ...(kind === 'new' ? { title: clarified ? expected.title : expected.rawTitle ?? expected.title,
      projectName: clarified ? expected.project : expected.rawProject ?? expected.project }
      : { cardRef: 'C' + (cards.findIndex(card => card.id === (clarified ? expected.card : expected.rawCard ?? expected.card ?? test.card)) + 1) }),
    memberRef: test.hire ? null : 'M1',
    ...(test.hire && { missingRole: test.hire }),
    steps: [{ title: clarified ? expected.step : expected.rawStep ?? expected.step,
      acceptance: clarified ? expected.acceptance : expected.rawAcceptance ?? expected.acceptance }],
  };
}

function parse(test, plan, clarification = '') {
  const snapshot = { goal: test.goal, purpose: 'query', ceoPlanScope: { cards, members, chosenCardId: null, clarification } };
  return JSON.parse(parseExecutionOutput(JSON.stringify(plan), snapshot).summary);
}

function editCount(test) {
  if (test.category === 'question') return 0;
  const model = test;
  let changed = 0;
  for (const key of ['title', 'project']) {
    if (model[key] !== undefined && (model['raw' + key[0].toUpperCase() + key.slice(1)] ?? model[key]) !== model[key]) changed++;
  }
  if (model.card !== undefined && (model.rawCard ?? model.card) !== model.card) changed++;
  if ((model.rawStep ?? model.step) !== model.step) changed++;
  if ((model.rawAcceptance ?? model.acceptance) !== model.acceptance) changed++;
  return changed;
}

describe('CEO synthetic goal update regression gate', () => {
  it('keeps the original 12 goals, categories, clarification results, and baseline field edit counts', () => {
    expect(ceoGoalUpdateCases).toHaveLength(12);
    for (const category of ['new', 'existing', 'question', 'staffing']) {
      expect(ceoGoalUpdateCases.filter(test => test.category === category)).toHaveLength(3);
    }

    const editCounts = [];
    for (const test of ceoGoalUpdateCases) {
      if (test.category === 'question') {
        expect(parse(test, planFor(test))).toMatchObject({ kind: 'question', question: test.question });
        expect(test.clarification).toBeTruthy();
        const final = parse(test, planFor(test, true), test.clarification);
        expect(final).toMatchObject({ kind: test.expected.kind, steps: [{ title: test.expected.step, acceptance: test.expected.acceptance }] });
        if (test.expected.kind === 'new') expect(final).toMatchObject({ title: test.expected.title, projectName: test.expected.project });
        else expect(final).toMatchObject({ cardId: cards.find(card => card.id === test.expected.card).id });
        expect(test.clarification).not.toMatch(/授权|批准|同意|预算/u);
      } else {
        const plan = parse(test, planFor(test, true));
        const expectedKind = test.category === 'existing' || test.card ? 'existing' : 'new';
        expect(plan).toMatchObject({ kind: expectedKind, steps: [{ title: test.step, acceptance: test.acceptance }] });
        if (expectedKind === 'new') expect(plan).toMatchObject({ title: test.title, projectName: test.project });
        else expect(plan.cardId).toBe(cards.find(card => card.id === test.card).id);
        if (test.hire) expect(plan).toMatchObject({ ownerId: null, missingRole: test.hire });
      }
      const edits = editCount(test);
      expect(edits).toBe(test.edits);
      editCounts.push(edits);
    }
    expect(editCounts).toEqual([0, 3, 2, 0, 2, 3, 0, 0, 0, 0, 0, 0]);
  });

  it('turns same-turn checks into ordered acceptance lines', () => {
    const test = ceoGoalUpdateCases[0];
    const plan = parse(test, { ...planFor(test), steps: [{ title: test.step, checks: ['逐项检查开店区域', '确认电器关闭', '逐项检查开店区域'] }] });
    expect(plan.steps[0].acceptance).toBe('逐项检查开店区域\n确认电器关闭');
  });

  it('preserves director decisions and leaves ordinary clarification questions un-escalated', () => {
    const question = { kind: 'question', reason: '需要主管决策', question: '是否调整已确认方向？',
      decision: { category: 'direction', recommendation: '保持原方向', impact: '避免项目范围改变' } };
    const ordinary = { kind: 'question', reason: '缺少交付信息', question: '这份资料由谁使用？' };
    expect(parse(ceoGoalUpdateCases[6], question)).toEqual(question);
    expect(parse(ceoGoalUpdateCases[6], ordinary)).toEqual(ordinary);
  });

  it('ties a saved scoped hire to the proposal owner so staffing requires zero manual owner edits', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-goal-update-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '新建海棠门店项目，安排温度登记；须由门店温度记录员执行。' });
    const service = createCeoGoalPlanning({ store, goalWorkflow: createGoalWorkflowService(store),
      unassignedTargetHandoff: createUnassignedTargetHandoffService(store), isOwnerAction: () => true });
    const prepared = service.prepareCeoGoalPlan({ targetId: target.id });
    const proposed = { kind: 'new', title: '海棠温度记录', projectName: '海棠门店', ownerId: null,
      missingRole: '门店温度记录员', reason: '需要岗位匹配的执行人',
      steps: [{ title: '整理温度记录', acceptance: '明确记录时间和单位' }] };
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed', execution_result_json=?, execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: JSON.stringify(proposed), metrics: [] }), new Date().toISOString(), prepared.handoffId);
    const ready = service.getCeoGoalPlan({ targetId: target.id });
    const hire = await service.createCeoStaffingAgent({ targetId: target.id, handoffId: ready.handoffId,
      proposalDigest: ready.proposalDigest, projectName: proposed.projectName,
      input: { requestId: randomUUID(), name: proposed.missingRole, description: '合成用岗位成员', projectName: proposed.projectName } });
    const tied = service.getCeoGoalPlan({ targetId: target.id });
    expect(tied.staffedOwnerId).toBe(hire.id);
    const manualOwnerEdits = Number(tied.staffedOwnerId !== hire.id);
    expect(manualOwnerEdits).toBe(0);
  });
});

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
