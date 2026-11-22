import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { buildCardInput, buildMetricInput, metricBaseline, submitHandoff } from '../src/client/actions.mjs';
import { cardInput, handoffInput, metricInput } from '../src/client/schemas.mjs';
import { buildExecutionPrompt } from '../src/host/execution.mjs';

const temporary = [];
const stores = [];

function ownerService(store, kind = 'owner') {
  class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
  const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
  return new Service({ invocation: { peer: { principal: { kind } } } }, store, {});
}

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-test-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return { store, stateDir };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('DSH Workbench host store', () => {
  it('creates a persisted direct query through the Owner Remote DTO without changing ordinary handoffs', async () => {
    const { store } = openStore();
    const card = store.saveCard({ title: '查询卡片', projectName: '查询项目', description: '合成冻结说明' });
    const agent = await store.createAgent({ name: '查询负责人', projectName: '查询项目' });
    const queryInput = handoffInput().parse({ requestId: '42e6b8ac-d156-4b8b-a184-90aa62e6cdf9',
      goal: '直接回答卡片问题', cardId: card.id, agentId: agent.id, query: true });
    const query = await ownerService(store).createHandoff(queryInput);
    expect(query.snapshot.purpose).toBe('query');
    const ordinaryInput = handoffInput().parse({ requestId: '70ff3ab8-1366-4d57-a5ed-90e6a5c1c246',
      goal: '普通交办', cardId: card.id, agentId: agent.id });
    const ordinary = await ownerService(store).createHandoff(ordinaryInput);
    expect(Object.hasOwn(ordinary.snapshot, 'purpose')).toBe(false);
    const intentInput = handoffInput().parse({ requestId: randomUUID(), goal: '保留人工确认的意图', cardId: card.id,
      agentId: agent.id, intent: { value: '做调研', source: 'owner' } });
    expect((await ownerService(store).createHandoff(intentInput)).snapshot.intent).toEqual(intentInput.intent);
    await expect(ownerService(store, 'guest').createHandoff(queryInput)).rejects.toThrow('owner-required');
    expect(() => handoffInput().parse({ ...queryInput, query: false })).toThrow();
    expect(() => handoffInput().parse({ ...queryInput, purpose: 'query' })).toThrow();
    expect(() => handoffInput().parse({ ...queryInput, intent: { value: '做调研', source: 'owner' } })).toThrow();
  });

  it('persists a card and a null metric; snapshots Agent, card, and metrics immutably', async () => {
    const { store, stateDir } = openStore();
    const card = store.saveCard({ title: '内容账号', projectName: '内容项目', description: '播放量按自然口径记录' });
    const metricCard = store.saveMetric({ cardId: card.id, name: '今日增加播放量', value: null, unit: '次', period: '2026-11-03', source: 'manual', sourceLabel: '等待人工核对' });
    expect(metricCard.metrics[0].value).toBeNull();
    expect(metricCard.metrics[0].period).toBe('2026-11-03');
    expect(metricCard.metrics[0].updatedAt).not.toBe('2026-11-03');
    const agent = await store.createAgent({ name: '内容观察员', description: '记录播放指标', projectName: '内容项目' });
    const requestId = '0647e53f-c09d-4b4a-a1e2-4d70677c2f31';
    const handoff = store.createHandoff({ requestId, goal: '核对今天的播放量变化', cardId: card.id, agentId: agent.id });
    expect(handoff.status).toBe('pending_execution_adapter');
    expect(handoff.snapshot.card.metrics[0].value).toBeNull();

    store.saveCard({ ...store.getCard(card.id), title: '后来改过的标题', description: '新说明' });
    store.saveMetric({ ...store.getCard(card.id).metrics[0], cardId: card.id, value: 7, period: '2026-11-04', source: 'manual' });
    expect(store.getHandoff(handoff.id).snapshot.card.title).toBe('内容账号');
    expect(store.getHandoff(handoff.id).snapshot.card.metrics[0].value).toBeNull();

    store.close();
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.getHandoff(handoff.id).snapshot.card.description).toBe('播放量按自然口径记录');
    expect(reopened.getCard(card.id).title).toBe('后来改过的标题');
  });

  it('soft-deletes cards, resets target ownership, and keeps frozen handoff history readable', async () => {
    const { store, stateDir } = openStore();
    const first = store.saveCard({ title: '历史卡', projectName: '历史项目' });
    const second = store.saveCard({ title: '关联卡' });
    store.addCardLink(first.id, second.id);
    const agent = await store.createAgent({ name: '历史 Agent', projectName: '历史项目' });
    const handoff = store.createHandoff({ requestId: 'ecf58165-2730-4e45-a3cb-42919ec65b64', goal: '保留快照', cardId: first.id, agentId: agent.id });
    const target = store.saveUnassignedTarget({ requestId: 'a594a3b2-50f8-45db-9b6b-fd377df76c86', goal: '目标' });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: first.id, expectedCardId: null });

    store.db.exec(`CREATE TRIGGER preview_delete_failure BEFORE UPDATE OF deleted_at ON workbench_cards
      WHEN OLD.id='${first.id}' BEGIN SELECT RAISE(ABORT, 'forced-delete-failure'); END`);
    expect(() => store.deleteCard(first.id)).toThrow('forced-delete-failure');
    expect(store.listCards().some((card) => card.id === first.id)).toBe(true);
    expect(store.listCardLinks(first.id)).toHaveLength(1);
    expect(store.getUnassignedTarget(target.id)).toMatchObject({ cardId: first.id, status: 'associated' });
    store.db.exec('DROP TRIGGER preview_delete_failure');

    expect(store.deleteCard(first.id)).toEqual({ deleted: true });
    expect(store.listCards().map((card) => card.id)).toEqual([second.id]);
    expect(store.listCardLinks(second.id)).toEqual([]);
    expect(store.getUnassignedTarget(target.id)).toMatchObject({ cardId: null, status: 'pending_attribution' });
    expect(Number(store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision)).toBe(2);
    expect(store.listHandoffs().find((item) => item.id === handoff.id).snapshot.card.title).toBe('历史卡');
    expect(store.getCard(first.id)).toBeNull();
    expect(() => store.saveCard({ ...first, title: '复活' })).toThrow('card-not-found');
    expect(() => store.createHandoff({ requestId: 'c9440a37-eac8-4cb8-9b78-8ba2bda40db2', goal: '新任务', cardId: first.id, agentId: agent.id })).toThrow('card-not-found');

    store.close();
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(reopened.listHandoffs().find((item) => item.id === handoff.id).snapshot.card.title).toBe('历史卡');
    expect(reopened.listCards().map((card) => card.id)).toEqual([second.id]);
  });

  it('stores changed metric versions on demand and keeps null, source, period, and timestamps distinct', async () => {
    const { store, stateDir } = openStore();
    const card = store.saveCard({ title: '指标历史卡' });
    const otherCard = store.saveCard({ title: '另一张卡' });
    const first = store.saveMetric({ cardId: card.id, name: '播放量', value: null, unit: '次', period: '2026-11-03', sourceLabel: '人工待核' }).metrics[0];
    const same = store.saveMetric({ ...first, source: 'manual' }).metrics[0];
    expect(same.updatedAt).toBe(first.updatedAt);
    expect(store.listMetricHistory(card.id, first.id)).toEqual([]);

    const zero = store.saveMetric({ ...first, value: 0, period: '2026-11-04', source: 'manual', sourceLabel: '平台截图 A' }).metrics[0];
    store.saveMetric({ ...first, value: 9, period: '2026-11-05', source: 'manual', sourceLabel: '平台截图 B' });
    const history = store.listMetricHistory(card.id, first.id);
    expect(history).toHaveLength(2);
    expect(history.map((item) => item.value)).toEqual([0, null]);
    expect(history[0]).toMatchObject({ name: '播放量', unit: '次', period: '2026-11-04', source: 'manual', sourceLabel: '平台截图 A' });
    expect(history[1]).toMatchObject({ value: null, period: '2026-11-03', sourceLabel: '人工待核' });
    expect(history[0].updatedAt).toBe(zero.updatedAt);
    expect(history[1].updatedAt).toBe(first.updatedAt);
    expect(Number.isNaN(Date.parse(history[0].capturedAt))).toBe(false);
    expect(store.getCard(card.id)).not.toHaveProperty('metricHistory');
    expect(store.getCard(card.id).metrics[0]).not.toHaveProperty('history');
    const agent = await store.createAgent({ name: '历史测试 Agent' });
    const handoff = store.createHandoff({ requestId: 'e28c6889-6bcb-4421-9508-6475b758a3b1', goal: '只读取当前指标', cardId: card.id, agentId: agent.id });
    expect(handoff.snapshot.card.metrics[0].value).toBe(9);
    expect(handoff.snapshot.card.metrics[0]).not.toHaveProperty('history');
    expect(store.listHandoffs()).toEqual([handoff]);
    expect(() => store.listMetricHistory(otherCard.id, first.id)).toThrow('metric-not-found');
    expect(() => store.listMetricHistory(card.id, 'missing-metric')).toThrow('metric-not-found');
    expect(await ownerService(store).listMetricHistory(card.id, first.id)).toEqual({ items: history });
    await expect(ownerService(store, 'guest').listMetricHistory(card.id, first.id)).rejects.toThrow('owner-required');

    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.listMetricHistory(card.id, first.id)).toEqual(history);
  });

  it('rejects concurrent metric edits from two stores while preserving idempotent retry and legacy callers', () => {
    const { store, stateDir } = openStore();
    const otherStore = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(otherStore);
    const card = store.saveCard({ title: '并发指标卡' });
    const original = store.saveMetric({ cardId: card.id, name: '播放量', value: null, unit: '次', period: '今天', sourceLabel: '人工核对' }).metrics[0];
    const staleBaseline = metricBaseline(original);
    const edit = (value, expectedBaseline = staleBaseline) => metricInput().parse(buildMetricInput({
      ...original, value: String(value), expectedBaseline,
    }, card.id, value));
    const firstSaved = store.saveMetric(edit(2)).metrics[0];
    expect(firstSaved.value).toBe(2);
    expect(store.listMetricHistory(card.id, original.id)).toHaveLength(1);

    store.db.prepare('UPDATE workbench_metrics SET updated_at=? WHERE id=? AND card_id=?').run(original.updatedAt, original.id, card.id);
    expect(() => otherStore.saveMetric(edit(3))).toThrow('metric-version-conflict');
    expect(otherStore.getCard(card.id).metrics[0]).toMatchObject({ value: 2, updatedAt: original.updatedAt });
    expect(store.listMetricHistory(card.id, original.id)).toHaveLength(1);

    const retry = otherStore.saveMetric(edit(2)).metrics[0];
    expect(retry.value).toBe(2);
    expect(store.listMetricHistory(card.id, original.id)).toHaveLength(1);

    const legacy = store.saveMetric({ id: original.id, cardId: card.id, name: original.name, value: 0, unit: original.unit, period: original.period, source: 'manual', sourceLabel: '旧客户端' }).metrics[0];
    expect(legacy.value).toBe(0);
    expect(store.listMetricHistory(card.id, original.id)).toHaveLength(2);
  });

  it('replays create-only metric requests across Store reopen without duplicate history or overwriting later edits', () => {
    const { store, stateDir } = openStore();
    const card = store.saveCard({ title: '创建重试卡' });
    const requestId = '03de064b-17ee-42bf-b92e-c3a050ee69d8';
    const input = metricInput().parse(buildMetricInput({ name: ' 播放量 ', value: '', unit: ' 次 ', period: '', sourceLabel: ' ' }, card.id, null, requestId));
    expect(input).toMatchObject({ id: requestId, createOnly: true });
    expect(() => metricInput().parse({ ...input, id: undefined })).toThrow();
    expect(() => metricInput().parse({ ...input, expectedBaseline: metricBaseline({ name: '播放量', value: null, unit: '次', period: '', source: 'manual', sourceLabel: '', updatedAt: 'before' }) })).toThrow();
    expect(() => metricInput().parse({ ...input, createOnly: false })).toThrow();
    expect(() => store.saveMetric({ ...input, expectedBaseline: undefined })).toThrow('invalid-metric-create-only');

    const first = store.saveMetric(input).metrics[0];
    expect(first).toMatchObject({ id: requestId, name: '播放量', value: null, unit: '次', period: '', sourceLabel: '' });
    expect(store.listMetricHistory(card.id, requestId)).toEqual([]);
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    const retry = reopened.saveMetric(input).metrics[0];
    expect(retry).toEqual(first);
    expect(reopened.getCard(card.id).metrics.filter((metric) => metric.id === requestId)).toHaveLength(1);
    expect(reopened.listMetricHistory(card.id, requestId)).toEqual([]);

    const editedCard = reopened.saveMetric({ id: requestId, cardId: card.id, name: '播放量', value: 0, unit: '次', period: '', source: 'manual', sourceLabel: '' });
    const edited = editedCard.metrics.find((metric) => metric.id === requestId);
    expect(edited.value).toBe(0);
    const historyAfterEdit = reopened.listMetricHistory(card.id, requestId);
    expect(historyAfterEdit).toHaveLength(1);
    expect(historyAfterEdit[0]).toMatchObject({ value: null, unit: '次', sourceLabel: '' });
    expect(() => reopened.saveMetric(input)).toThrow('metric-version-conflict');
    expect(reopened.getCard(card.id).metrics.find((metric) => metric.id === requestId)).toEqual(edited);
    expect(reopened.listMetricHistory(card.id, requestId)).toEqual(historyAfterEdit);
    const secondId = 'ec225771-7d70-4e2c-97dc-a7c5ca86dd57';
    const secondInput = metricInput().parse(buildMetricInput({ name: '互动量', value: '0', unit: '次', period: '', sourceLabel: '' }, card.id, 0, secondId));
    expect(reopened.saveMetric(secondInput).metrics.find((metric) => metric.id === secondId)).toMatchObject({ id: secondId, value: 0 });
    const otherCard = reopened.saveCard({ title: '另一张重试卡' });
    expect(() => reopened.saveMetric({ ...secondInput, cardId: otherCard.id })).toThrow('metric-version-conflict');
    expect(reopened.getCard(otherCard.id).metrics).toEqual([]);
  });

  it('rejects a stale manual draft after an Agent metric write and does not duplicate history', async () => {
    const { store } = openStore();
    const card = store.saveCard({ title: 'Agent 指标冲突卡' });
    const original = store.saveMetric({ cardId: card.id, name: '互动量', value: null, unit: '次', period: '今天', sourceLabel: '人工待核' }).metrics[0];
    const agent = await store.createAgent({ name: '指标观察员' });
    const handoff = store.createHandoff({ requestId: 'b413acc0-1a2c-428d-b226-3c367c07b46b', goal: '回写互动量', cardId: card.id, agentId: agent.id });
    store.claimHandoffExecution(handoff.id, 'metric-agent-write');
    const sessionId = 'session-2780447c-c874-4c57-a333-1e83d2f5ad17';
    store.setHandoffSession(handoff.id, sessionId);
    store.markHandoffRunning(handoff.id);
    store.completeHandoffExecution(handoff.id, sessionId, { summary: '合成回写完成', metrics: [{ id: original.id, value: 7, period: '今天' }] });
    const current = store.getCard(card.id).metrics[0];
    const history = store.listMetricHistory(card.id, original.id);
    expect(current).toMatchObject({ value: 7, source: 'agent' });
    expect(history).toHaveLength(1);

    const staleDraft = metricInput().parse(buildMetricInput({ ...original, value: '0', expectedBaseline: metricBaseline(original) }, card.id, 0));
    expect(() => store.saveMetric(staleDraft)).toThrow('metric-version-conflict');
    expect(store.getCard(card.id).metrics[0]).toEqual(current);
    expect(store.listMetricHistory(card.id, original.id)).toEqual(history);

    const agentValueAsManual = { ...staleDraft, value: current.value, period: current.period, sourceLabel: current.sourceLabel };
    expect(() => store.saveMetric(agentValueAsManual)).toThrow('metric-version-conflict');
    expect(store.getCard(card.id).metrics[0]).toEqual(current);
    expect(store.listMetricHistory(card.id, original.id)).toEqual(history);
  });

  it('adds an empty history table to a legacy database without backfilling current metrics', () => {
    const { store, stateDir } = openStore();
    const card = store.saveCard({ title: '旧库卡' });
    const metric = store.saveMetric({ cardId: card.id, name: '旧值', value: 5, unit: '次', period: '2026-11-01', sourceLabel: '旧来源' }).metrics[0];
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const oldDb = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    oldDb.exec("DROP TABLE workbench_metric_history; DROP INDEX idx_workbench_metrics_card; ALTER TABLE workbench_metrics RENAME TO workbench_metrics_legacy; CREATE TABLE workbench_metrics (id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE, name TEXT NOT NULL, value REAL, unit TEXT NOT NULL, period TEXT NOT NULL, source TEXT NOT NULL CHECK (source = 'manual'), source_label TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT; INSERT INTO workbench_metrics SELECT * FROM workbench_metrics_legacy; DROP TABLE workbench_metrics_legacy; CREATE INDEX idx_workbench_metrics_card ON workbench_metrics(card_id, updated_at);");
    oldDb.close();
    const migrated = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(migrated);
    expect(migrated.getCard(card.id).metrics[0]).toEqual(metric);
    expect(migrated.listMetricHistory(card.id, metric.id)).toEqual([]);
  });

  it('uses the fixture history path and refuses a stale baseline without storing it', async () => {
    const adapter = createFixtureAdapter();
    const before = (await adapter.getWorkspace()).cards[0];
    const metric = before.metrics[0];
    const expectedBaseline = metricBaseline(metric);
    expect(await adapter.listMetricHistory(before.id, metric.id)).toEqual([]);
    const input = buildMetricInput({ ...metric, value: '0', sourceLabel: '合成来源', expectedBaseline }, before.id, 0);
    await adapter.saveMetric(input);
    await adapter.saveMetric(input);
    expect(await adapter.listMetricHistory(before.id, metric.id)).toEqual([expect.objectContaining({ value: null, sourceLabel: '待人工核对', period: metric.period })]);
    expect((await adapter.getWorkspace()).cards[0].metrics[0]).toMatchObject({ value: 0, source: 'manual' });
    expect((await adapter.getWorkspace()).cards[0].metrics[0]).not.toHaveProperty('expectedBaseline');
    await expect(adapter.saveMetric({ ...input, value: 5 })).rejects.toThrow('metric-version-conflict');
    expect(await adapter.listMetricHistory(before.id, metric.id)).toHaveLength(1);
  });

  it('applies create-only metric retry semantics to the preview fixture', async () => {
    const adapter = createFixtureAdapter();
    const card = (await adapter.getWorkspace()).cards[0];
    const requestId = '82d83181-f528-4bda-a0ed-b68d9c1e106b';
    const input = metricInput().parse(buildMetricInput({ name: '新建重试指标', value: '', unit: '', period: '', sourceLabel: '' }, card.id, null, requestId));
    const first = (await adapter.saveMetric(input)).metrics.find((metric) => metric.id === requestId);
    const retry = (await adapter.saveMetric(input)).metrics.find((metric) => metric.id === requestId);
    expect(retry).toEqual(first);
    expect(retry).not.toHaveProperty('createOnly');
    expect(await adapter.listMetricHistory(card.id, requestId)).toEqual([]);

    const edit = metricInput().parse(buildMetricInput({ ...first, value: '0', expectedBaseline: metricBaseline(first) }, card.id, 0));
    const edited = (await adapter.saveMetric(edit)).metrics.find((metric) => metric.id === requestId);
    expect(edited.value).toBe(0);
    const historyAfterEdit = await adapter.listMetricHistory(card.id, requestId);
    expect(historyAfterEdit).toHaveLength(1);
    await expect(adapter.saveMetric(input)).rejects.toThrow('metric-version-conflict');
    expect((await adapter.getWorkspace()).cards.find((item) => item.id === card.id).metrics.find((item) => item.id === requestId)).toEqual(edited);
    expect(await adapter.listMetricHistory(card.id, requestId)).toEqual(historyAfterEdit);
  });

  it('keeps the preview CEO as root and cleans references when Agents or cards are deleted', async () => {
    const adapter = createFixtureAdapter();
    const before = await adapter.getWorkspace();
    const ceoId = 'dsh-workbench-default-org-v1-ceo';
    expect(before.agents.filter((agent) => agent.id !== ceoId).every((agent) => agent.managerId)).toBe(true);
    const created = await adapter.createAgent({ name: '预览新 Agent', description: '', managerId: null });
    expect(created.managerId).toBe(ceoId);
    await expect(adapter.updateAgent({ id: ceoId, managerId: created.id })).rejects.toThrow('CEO 不能设置直属上级');
    await expect(adapter.updateAgent({ id: created.id, managerId: null })).rejects.toThrow('直属上级必须归属 CEO 组织');

    await adapter.updateAgent({ id: 'fixture-agent-2', managerId: 'fixture-agent-1' });
    const taskCount = before.handoffs.length;
    await adapter.deleteAgent('fixture-agent-1');
    const afterAgentDelete = await adapter.getWorkspace();
    expect(afterAgentDelete.agents.find((agent) => agent.id === 'fixture-agent-2').managerId).toBe(ceoId);
    expect(afterAgentDelete.cards.find((card) => card.id === 'fixture-card-1').responsibleAgentId).toBeNull();
    expect(afterAgentDelete.handoffs).toHaveLength(taskCount);
    expect(afterAgentDelete.handoffs.find((item) => item.agentId === 'fixture-agent-1').snapshot.agent.id).toBe('fixture-agent-1');

    const target = await adapter.saveUnassignedTarget({ requestId: 'e5f2aac4-6844-47e8-975b-52ba4e9db85d', goal: '待归属目标' });
    await adapter.updateUnassignedTargetCard({ targetId: target.id, cardId: 'fixture-card-1', expectedCardId: null });
    await adapter.deleteCard('fixture-card-1');
    const afterCardDelete = await adapter.getWorkspace();
    expect(afterCardDelete.cards.some((card) => card.id === 'fixture-card-1')).toBe(false);
    expect(afterCardDelete.cardLinks.some((link) => link.cardId === 'fixture-card-1' || link.relatedCardId === 'fixture-card-1')).toBe(false);
    expect(afterCardDelete.unassignedTargets.find((item) => item.id === target.id)).toMatchObject({ cardId: null, status: 'pending_attribution' });
    expect(afterCardDelete.handoffs).toHaveLength(taskCount);
  });

  it('returns the original handoff for an identical request id and refuses a conflicting reuse', async () => {
    const { store } = openStore();
    const card = store.saveCard({ title: '卡片', projectName: '项目A' });
    const agent = await store.createAgent({ name: 'Agent A', projectName: '项目A' });
    const input = { requestId: 'a7e9f186-8df9-4923-8da2-9eb628a0b063', goal: '记录指标', cardId: card.id, agentId: agent.id };
    const initial = store.createHandoff(input);
    store.saveCard({ ...card, title: '新标题' });
    expect(store.createHandoff(input)).toEqual(initial);
    store.queueHandoffExecution(initial.id);
    const queued = store.createHandoff(input);
    expect(queued.execution.status).toBe('queued');
    expect(queued.snapshot).toEqual(initial.snapshot);
    store.cancelQueuedHandoff(initial.id);
    const cancelled = store.createHandoff(input);
    expect(cancelled.execution.status).toBe('cancelled');
    expect(cancelled.snapshot).toEqual(initial.snapshot);
    expect(() => store.createHandoff({ ...input, goal: '不同目标' })).toThrow('request-id-conflict');
  });

  it('freezes optional intent metadata in the handoff signature without granting query permissions', async () => {
    const { store } = openStore();
    const card = store.saveCard({ title: '意图辅助卡', projectName: '项目A' });
    const agent = await store.createAgent({ name: '意图辅助Agent', projectName: '项目A' });
    const input = { requestId: randomUUID(), goal: '整理本次交办', cardId: card.id, agentId: agent.id,
      intent: { value: '安排执行', source: 'owner' } };
    const handoff = store.createHandoff(input);
    expect(handoff.snapshot.intent).toEqual(input.intent);
    expect(buildExecutionPrompt(handoff.snapshot)).toContain('意图辅助说明：安排执行 · Owner确认；仅供理解目标，不扩大权限或自动启动。');
    expect(store.createHandoff(input)).toEqual(handoff);
    expect(() => store.createHandoff({ ...input, intent: { value: '做调研', source: 'owner' } })).toThrow('request-id-conflict');
    expect(() => store.createHandoff({ ...input, requestId: randomUUID(), query: true })).toThrow('handoff-query-temporary-assignment-unsupported');
    const query = store.createHandoff({ requestId: randomUUID(), goal: '只回答问题', cardId: card.id, agentId: agent.id, query: true });
    expect(buildExecutionPrompt(query.snapshot)).not.toContain('意图辅助说明');
    expect(() => store.createHandoff({ ...input, requestId: randomUUID(), intent: { value: '安排执行', source: 'owner', permission: 'archive' } }))
      .toThrow('invalid-handoff-intent');
  });

  it('refuses unavailable or cross-project Agents and exposes write failures', async () => {
    const { store } = openStore();
    const cardA = store.saveCard({ title: 'A', projectName: '项目A' });
    const cardB = store.saveCard({ title: 'B', projectName: '项目B' });
    const agent = await store.createAgent({ name: 'Agent A', projectName: '项目A' });
    expect(() => store.saveCard({ ...cardB, responsibleAgentId: agent.id })).toThrow('agent-project-mismatch');
    expect(() => store.createHandoff({ requestId: 'cac16254-2d5b-4111-92f2-c4c26d63f2ab', goal: '跨项目', cardId: cardB.id, agentId: agent.id })).toThrow('agent-project-mismatch');
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(agent.id);
    expect(() => store.createHandoff({ requestId: '95f3fddf-e867-4f7e-b154-2fdb2f14f829', goal: '已停用', cardId: cardA.id, agentId: agent.id })).toThrow('agent-unavailable');
    store.db.exec("CREATE TRIGGER reject_handoff BEFORE INSERT ON workbench_handoffs BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
    const enabledAgent = await store.createAgent({ name: 'Global', projectName: null });
    expect(() => store.createHandoff({ requestId: '9b3dd300-1e1a-44db-9b05-fd022fa6ecdb', goal: '持久化失败', cardId: cardA.id, agentId: enabledAgent.id })).toThrow();
  });

  it('does not treat a failed Client request as a successful handoff', async () => {
    const adapter = { createHandoff: async () => { throw new Error('fixture write failure'); } };
    await expect(submitHandoff(adapter, { goal: '测试', cardId: 'card', agentId: 'agent' }, 'be16c153-966f-4afc-ae2e-82fa6b610ef7')).rejects.toThrow('fixture write failure');
  });

  it('validates the exact UI write DTOs against the RC5 Zod schemas', () => {
    const card = cardInput().parse(buildCardInput({ title: '账号卡片', projectName: '', responsibleAgentId: null, description: '说明' }));
    expect(card.responsibleAgentId).toBeNull();
    expect(() => cardInput().parse({ ...card, metrics: [], createdAt: 'x' })).toThrow();

    const baseline = { id: 'metric-1', name: '今日增加播放量', value: null, unit: '次', period: '2026-11-03', source: 'agent', sourceLabel: 'Agent 回写', updatedAt: '2026-11-07T00:00:00.000Z' };
    const metric = metricInput().parse(buildMetricInput({ name: '今日增加播放量', value: '', unit: '次', period: '2026-11-03', sourceLabel: '人工核对', id: baseline.id, expectedBaseline: metricBaseline(baseline) }, 'card-1', null));
    expect(metric.value).toBeNull();
    expect(metric.expectedBaseline.source).toBe('agent');
    expect(() => metricInput().parse({ ...metric, updatedAt: 'x' })).toThrow();
    expect(() => metricInput().parse({ ...metric, expectedBaseline: { ...metric.expectedBaseline, extra: true } })).toThrow();
  });

  it('round-trips an unassigned card through Host, UI DTO, RC5 schema, and a second save', () => {
    const { store } = openStore();
    const created = store.saveCard({ title: '未归属卡片' });
    const reread = store.getCard(created.id);
    const secondWrite = cardInput().parse(buildCardInput(reread));
    expect(secondWrite.projectName).toBeNull();
    expect(store.saveCard(secondWrite).projectName).toBeNull();
  });
});
