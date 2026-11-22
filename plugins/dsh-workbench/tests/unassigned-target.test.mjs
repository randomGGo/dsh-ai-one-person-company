import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createUnassignedTargetHandoffService } from '../src/host/unassigned-target-handoff.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { HandoffComposer } from '../src/client/HandoffComposer.jsx';
import { Workbench } from '../src/client/Workbench.jsx';
import { TodoPage } from '../src/client/WorkspacePages.jsx';
import { WORKSPACE_TABS } from '../src/client/workspace-navigation.mjs';
import { unassignedTargetCardInput, unassignedTargetInput } from '../src/client/schemas.mjs';

const dirs = [];
const stores = [];
const requestId = '74da3a81-e4de-47fd-a461-5a2bfc5748f2';
function openStore(options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-unassigned-target-'));
  dirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, options);
  stores.push(store);
  return { store, stateDir };
}
function service(store, kind = 'owner') {
  class Base { constructor(ctx) { this.ctx = ctx; } }
  const Type = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
  return new Type({ invocation: { peer: { principal: { kind } } } }, store, {});
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('unassigned target intake and attribution', () => {
  it('persists optional intent metadata and binds it to the request identity', async () => {
    const { store } = openStore();
    const intent = { value: '做调研', source: 'suggestion' };
    const input = { requestId, goal: '合成待归属研究目标', intent };
    const target = store.saveUnassignedTarget(input);
    expect(target.intent).toEqual(intent);
    expect(store.saveUnassignedTarget(input)).toEqual(target);
    expect(() => store.saveUnassignedTarget({ ...input, intent: { value: '记想法', source: 'owner' } })).toThrow('request-id-conflict');
    expect(unassignedTargetInput().parse(input)).toEqual(input);
    expect(() => unassignedTargetInput().parse({ ...input, intent: { value: '执行并授权', source: 'owner' } })).toThrow();
    const card = store.saveCard({ title: '已归属目标', projectName: '目标项目' });
    const agent = await store.createAgent({ name: '目标负责人', projectName: '目标项目' });
    store.saveCard({ ...card, responsibleAgentId: agent.id });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
    const handoff = createUnassignedTargetHandoffService(store).create(target.id);
    expect(handoff.snapshot.intent).toEqual(intent);
  });

  it('migrates legacy rows, persists attribution changes, protects against stale writes, and never creates a handoff', async () => {
    const { store, stateDir } = openStore();
    store.db.exec(`DROP TABLE workbench_unassigned_targets;
      CREATE TABLE workbench_unassigned_targets (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, request_signature TEXT NOT NULL,
        goal TEXT NOT NULL CHECK (length(trim(goal)) BETWEEN 1 AND 500),
        status TEXT NOT NULL CHECK (status = 'pending_attribution'), created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_workbench_unassigned_targets_created ON workbench_unassigned_targets(created_at DESC);
      INSERT INTO workbench_unassigned_targets VALUES ('legacy-target','126e6a88-3707-4eef-af13-ff3b450b80f1','["旧记录"]','旧记录','pending_attribution','2026-10-01T00:00:00.000Z');`);
    store.close(); stores.splice(stores.indexOf(store), 1);
    const migrated = new WorkbenchStore(stateDir);
    stores.push(migrated);
    const dto = { requestId, goal: '整理待确认事项' };
    expect(unassignedTargetInput().parse(dto)).toEqual(dto);
    expect(() => unassignedTargetInput().parse({ ...dto, cardId: 'must-not-be-attached' })).toThrow();
    const first = migrated.saveUnassignedTarget(dto);
    expect(migrated.saveUnassignedTarget(dto)).toEqual(first);
    expect(() => migrated.saveUnassignedTarget({ ...dto, goal: '不同目标' })).toThrow('request-id-conflict');
    expect(() => migrated.saveUnassignedTarget({ requestId, goal: '   ' })).toThrow('goal');
    expect(() => migrated.saveUnassignedTarget({ requestId, goal: 'x'.repeat(501) })).toThrow('goal');
    expect(migrated.listUnassignedTargets()).toHaveLength(2);
    expect(migrated.listUnassignedTargets().find((item) => item.id === 'legacy-target')).toMatchObject({ status: 'pending_attribution', cardId: null });

    const cardA = migrated.saveCard({ title: '业务卡 A' });
    const cardB = migrated.saveCard({ title: '业务卡 B' });
    const serviceOwner = service(migrated);
    const toA = { targetId: first.id, cardId: cardA.id, expectedCardId: null };
    expect(unassignedTargetCardInput().parse(toA)).toEqual(toA);
    const associatedA = await serviceOwner.updateUnassignedTargetCard(toA);
    expect(associatedA).toMatchObject({ cardId: cardA.id, status: 'associated' });
    expect(await serviceOwner.updateUnassignedTargetCard(toA)).toEqual(associatedA);
    await expect(serviceOwner.updateUnassignedTargetCard({ ...toA, cardId: cardB.id })).rejects.toThrow('unassigned-target-version-conflict');
    await expect(serviceOwner.updateUnassignedTargetCard({ ...toA, targetId: 'missing-target' })).rejects.toThrow('unassigned-target-not-found');
    await expect(serviceOwner.updateUnassignedTargetCard({ ...toA, cardId: 'missing-card', expectedCardId: cardA.id })).rejects.toThrow('card-not-found');
    const associatedB = await serviceOwner.updateUnassignedTargetCard({ targetId: first.id, cardId: cardB.id, expectedCardId: cardA.id });
    expect(associatedB).toMatchObject({ cardId: cardB.id, status: 'associated' });
    expect(migrated.listHandoffs()).toEqual([]);
    migrated.close(); stores.splice(stores.indexOf(migrated), 1);

    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(reopened.listUnassignedTargets().find((item) => item.id === first.id)).toEqual(associatedB);
    expect((await service(reopened).getWorkspace()).unassignedTargets.find((item) => item.id === first.id)).toEqual({ ...associatedB, attributionHandoffId: null, handoffId: null });
    const cleared = await service(reopened).updateUnassignedTargetCard({ targetId: first.id, cardId: null, expectedCardId: cardB.id });
    expect(cleared).toMatchObject({ cardId: null, status: 'pending_attribution' });
    expect(reopened.listHandoffs()).toEqual([]);
  });

  it('applies only the three strict injected synthetic outcomes', async () => {
    const known = openStore({ unassignedTargetAttributionCapability: { syntheticOnly: true, evaluate: ({ cards }) => ({ kind: 'existing_card', cardId: cards[0].id }) } });
    const existingCard = known.store.saveCard({ title: '已知业务卡' });
    const linked = await service(known.store).saveUnassignedTarget({ requestId, goal: '关联已知卡片' });
    expect(linked).toMatchObject({ status: 'associated', cardId: existingCard.id });
    expect(known.store.listHandoffs()).toEqual([]);

    const created = openStore({ unassignedTargetAttributionCapability: { syntheticOnly: true, evaluate: () => ({ kind: 'create_card', title: '合成新卡片', projectName: '合成项目' }) } });
    const newTarget = await service(created.store).saveUnassignedTarget({ requestId: '5a8ed5c2-c77f-4df9-98bc-d094413d0413', goal: '创建最小业务卡' });
    expect(newTarget.status).toBe('associated');
    expect(created.store.getCard(newTarget.cardId)).toMatchObject({ title: '合成新卡片', projectName: '合成项目', responsibleAgentId: null });
    expect(created.store.listHandoffs()).toEqual([]);

    const asked = openStore({ unassignedTargetAttributionCapability: { syntheticOnly: true, evaluate: () => ({ kind: 'question', question: '应归属哪个业务卡？' }) } });
    const question = await service(asked.store).saveUnassignedTarget({ requestId: '41f4608b-3833-4827-8f2c-0c466f26ec16', goal: '存在歧义的目标' });
    expect(question).toMatchObject({ status: 'pending_attribution', cardId: null, attributionQuestion: '应归属哪个业务卡？' });
    expect(asked.store.listHandoffs()).toEqual([]);
    asked.store.close(); stores.splice(stores.indexOf(asked.store), 1);
    const reopened = new WorkbenchStore(asked.stateDir);
    stores.push(reopened);
    expect((await service(reopened).getWorkspace()).unassignedTargets[0].attributionQuestion).toBe('应归属哪个业务卡？');
  });

  it('uses only a unique case-sensitive full-title match in the default Owner path', async () => {
    const unique = openStore();
    const existing = unique.store.saveCard({ title: '完整目标全文' });
    const matched = await service(unique.store).saveUnassignedTarget({ requestId: '86336ced-2e04-484b-8e15-3f1014f77dd9', goal: '完整目标全文' });
    expect(matched).toMatchObject({ cardId: existing.id, status: 'associated', attributionQuestion: null });
    expect(unique.store.listHandoffs()).toEqual([]);

    const duplicate = openStore();
    duplicate.store.saveCard({ title: '重复标题' });
    duplicate.store.saveCard({ title: '重复标题' });
    const ambiguous = await service(duplicate.store).saveUnassignedTarget({ requestId: '76865b52-0648-4267-91aa-110b1a4fdca8', goal: '重复标题' });
    expect(ambiguous).toMatchObject({ cardId: null, status: 'pending_attribution' });
    expect(ambiguous.attributionQuestion).toContain('2 张');
    expect(duplicate.store.listHandoffs()).toEqual([]);

    const partial = openStore();
    partial.store.saveCard({ title: '标题片段' });
    const notMatched = await service(partial.store).saveUnassignedTarget({ requestId: 'a9f6ee6e-10db-4f77-8b2c-4e80f016d686', goal: '前缀标题片段后缀' });
    expect(notMatched).toMatchObject({ cardId: null, status: 'pending_attribution' });
    expect(notMatched.attributionQuestion).toContain('没有标题完全一致');
    expect(partial.store.listHandoffs()).toEqual([]);

    const caseSensitive = openStore();
    caseSensitive.store.saveCard({ title: 'Exact Title' });
    const wrongCase = await service(caseSensitive.store).saveUnassignedTarget({ requestId: '3b7f247e-036e-4666-88cc-1fabf0381daa', goal: 'exact title' });
    expect(wrongCase.status).toBe('pending_attribution');
    expect(wrongCase.attributionQuestion).toBeTruthy();
  });

  it('does not repeat on request retry and does not apply a late result after manual A-to-clear ABA', async () => {
    let calls = 0;
    let resolveEvaluation;
    const { store } = openStore({ unassignedTargetAttributionCapability: { syntheticOnly: true, evaluate: (input) => {
      calls++;
      expect(Object.keys(input).sort()).toEqual(['cards', 'target']);
      expect(Object.keys(input.cards[0]).sort()).toEqual(['id', 'projectName', 'title']);
      return new Promise((resolve) => { resolveEvaluation = resolve; });
    } } });
    const cardA = store.saveCard({ title: '卡片 A' });
    const secondStore = new WorkbenchStore(path.dirname(store.databasePath), { unassignedTargetAttributionCapability: { syntheticOnly: true, evaluate: () => { calls++; return { kind: 'question', question: '不应触发第二次判断' }; } } });
    stores.push(secondStore);
    const dto = { requestId: 'eb332e50-1d5e-45ac-a0e5-07e66c2ef1d0', goal: '迟到判断目标' };
    const owner = service(store);
    const pendingSave = owner.saveUnassignedTarget(dto);
    const target = store.listUnassignedTargets()[0];
    await service(secondStore).saveUnassignedTarget(dto);
    expect(calls).toBe(1);
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: cardA.id, expectedCardId: null });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: null, expectedCardId: cardA.id });
    resolveEvaluation({ kind: 'create_card', title: '不能应用的迟到卡' });
    const final = await pendingSave;
    expect(final).toMatchObject({ cardId: null, status: 'pending_attribution' });
    expect(store.listCards()).toHaveLength(1);
    expect(store.listHandoffs()).toEqual([]);
  });

  it('keeps invalid evaluator outcomes manual and ignores unmarked capabilities', async () => {
    let unmarkedCalls = 0;
    const unmarked = openStore({ unassignedTargetAttributionCapability: { evaluate: () => { unmarkedCalls++; return { kind: 'question', question: '不应运行' }; } } });
    const manual = await service(unmarked.store).saveUnassignedTarget({ requestId: '27ce55e4-a7c7-4524-890a-7e92e677653a', goal: '无合成许可' });
    expect(unmarkedCalls).toBe(0);
    expect(manual).toMatchObject({ status: 'pending_attribution', attributionQuestion: null });

    const invalid = openStore({ unassignedTargetAttributionCapability: { syntheticOnly: true, evaluate: () => ({ kind: 'create_card', title: '非法结果', responsibleAgentId: 'fake-agent' }) } });
    const rejected = await service(invalid.store).saveUnassignedTarget({ requestId: '46da0874-d421-4ed6-99b1-ff9cdceae83a', goal: '非法归属结果' });
    expect(rejected).toMatchObject({ status: 'pending_attribution', cardId: null, attributionQuestion: null });
    expect(invalid.store.listCards()).toEqual([]);
    expect(invalid.store.listHandoffs()).toEqual([]);

    const failed = openStore({ unassignedTargetAttributionCapability: { syntheticOnly: true, evaluate: async () => { throw new Error('synthetic evaluator unavailable'); } } });
    const preserved = await service(failed.store).saveUnassignedTarget({ requestId: '48e11914-5abc-4488-9b25-f83838735723', goal: '判断器失败后手动处理' });
    expect(preserved).toMatchObject({ status: 'pending_attribution', cardId: null, attributionQuestion: null });
  });

  it('rejects guest writes and keeps handoff creation in todo instead of overview', async () => {
    const { store } = openStore();
    await expect(service(store, 'guest').saveUnassignedTarget({ requestId, goal: '合成目标' })).rejects.toThrow('owner-required');
    await expect(service(store, 'guest').updateUnassignedTargetCard({ targetId: 'missing-target', cardId: null, expectedCardId: null })).rejects.toThrow('owner-required');
    expect(store.listUnassignedTargets()).toEqual([]);

    const preview = createFixtureAdapter();
    const handoffCount = (await preview.getWorkspace()).handoffs.length;
    const saved = await preview.saveUnassignedTarget({ requestId, goal: '合成待归属目标' });
    expect((await preview.getWorkspace()).unassignedTargets).toEqual([saved]);
    expect((await preview.getWorkspace()).handoffs).toHaveLength(handoffCount);
    const previewCard = (await preview.getWorkspace()).cards[0];
    const linked = await preview.updateUnassignedTargetCard({ targetId: saved.id, cardId: previewCard.id, expectedCardId: null });
    expect(linked).toMatchObject({ cardId: previewCard.id, status: 'associated' });
    await expect(preview.updateUnassignedTargetCard({ targetId: saved.id, cardId: null, expectedCardId: null })).rejects.toThrow('unassigned-target-version-conflict');
    const unlinked = await preview.updateUnassignedTargetCard({ targetId: saved.id, cardId: null, expectedCardId: previewCard.id });
    expect(unlinked).toMatchObject({ cardId: null, status: 'pending_attribution' });
    expect((await preview.getWorkspace()).handoffs).toHaveLength(handoffCount);

    const common = { agents: [], goal: '目标', onGoalChange() {}, busy: false, canSubmit: true, onCardChange() {}, onSubmit() {}, onSaveUnassigned() {}, onCreateCard() {}, onOpenCard() {}, onCancelDraft() {} };
    const unassignedMarkup = renderToStaticMarkup(React.createElement(HandoffComposer, { ...common, cards: [], selectedCardId: '' }));
    expect(unassignedMarkup).toContain('保存为待归属');
    expect(unassignedMarkup).toContain('标题完全相同且唯一');
    expect(unassignedMarkup).toContain('明确选择归属');
    const cardMarkup = renderToStaticMarkup(React.createElement(HandoffComposer, { ...common, cards: [{ id: 'card', title: '已有关联卡片' }], selectedCardId: 'card' }));
    expect(cardMarkup).toContain('保存交办');
    expect(cardMarkup).not.toContain('保存为待归属');
    const todoMarkup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [], cards: [], busy: false, onViewHandoff() {}, executionStatus: (status) => status, formatDate: () => '',
    }, React.createElement('details', { className: 'todo-handoff-fold', open: true }, React.createElement('summary', null, '新建交办'), React.createElement(HandoffComposer, { ...common, cards: [], selectedCardId: '' }))));
    expect(todoMarkup).toContain('保存为待归属');
    expect(todoMarkup).toContain('待办');
    const overviewMarkup = renderToStaticMarkup(React.createElement(Workbench, { preview: true, adapter: { getWorkspace: async () => ({ cards: [], agents: [], handoffs: [], unassignedTargets: [] }) } }));
    expect(overviewMarkup).toContain('aria-label="工作台主导航"');
    expect(overviewMarkup).toContain('业务卡片与项目状态');
    expect(overviewMarkup).toContain('决策与任务跟进');
    expect(overviewMarkup).not.toContain('保存为待归属');
    expect(overviewMarkup).not.toContain('class="handoff-composer');
    expect(WORKSPACE_TABS.map((tab) => tab.label)).toEqual(['总览', '待办', 'Agent 设置', '工作台设置']);
  });
});
