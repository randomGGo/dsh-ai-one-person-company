import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';

const stateDirs = [];
const stores = [];
const products = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-card-archive-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return { store, stateDir };
}

afterEach(async () => {
  for (const product of products.splice(0)) await product.close?.();
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('card archive Host contract', () => {
  it('reads only the current archived Agent’s receipt date, even after restart', async () => {
    const { store, stateDir } = openStore();
    ensureDefaultOrganization(store);
    const agent = await store.createAgent({ name: '归档轮次合成成员' });
    const legacy = await store.createAgent({ name: '旧停用合成成员' });
    const legacyDisable = store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?");
    const readDate = (fromStore, id) => fromStore.getOrganizationCatalog().inactiveAgents.find(item => item.id === id)?.archivedAt;
    const setDate = store.db.prepare('UPDATE workbench_agent_retirement_receipts SET created_at=? WHERE receipt_id=?');
    function retire(at) {
      const preview = store.previewAgentRetirement(agent.id);
      const receipt = store.retireAgent({ agentId: agent.id, expectedPreviewDigest: preview.previewDigest });
      setDate.run(at, receipt.receiptId);
    }
    function reactivate() {
      const preview = store.previewAgentReactivation(agent.id);
      store.reactivateAgent({ agentId: agent.id, expectedPreviewDigest: preview.previewDigest });
    }

    legacyDisable.run(legacy.id);
    expect(readDate(store, legacy.id)).toBeNull();
    retire('2026-11-27T07:00:00.000Z');
    expect(readDate(store, agent.id)).toBe('2026-11-27T07:00:00.000Z');
    reactivate();
    expect(readDate(store, agent.id)).toBeUndefined();
    legacyDisable.run(agent.id);
    expect(readDate(store, agent.id)).toBeNull();
    reactivate();
    retire('2026-11-27T06:30:00.000Z');
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(readDate(reopened, agent.id)).toBe('2026-11-27T06:30:00.000Z');
    expect(readDate(reopened, legacy.id)).toBeNull();
  });

  it('restores with an explicit eligible owner when the archived card’s original owner has retired', async () => {
    const { store } = openStore();
    ensureDefaultOrganization(store);
    const original = await store.createAgent({ name: '合成原负责人' });
    const replacement = await store.createAgent({ name: '合成新负责人' });
    const retiredCandidate = await store.createAgent({ name: '合成已停用候选' });
    store.saveCard({ title: '其他项目卡片', projectName: '其他项目' });
    const outside = await store.createAgent({ name: '合成其他项目候选', projectName: '其他项目' });
    const card = store.saveCard({ title: '负责人退役前已归档', responsibleAgentId: original.id });
    const archived = store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt });
    for (const agent of [original, retiredCandidate]) {
      const preview = store.previewAgentRetirement(agent.id);
      store.retireAgent({ agentId: agent.id, expectedPreviewDigest: preview.previewDigest });
    }
    const restore = { cardId: card.id, archived: false, expectedUpdatedAt: archived.updatedAt };
    expect(() => store.setCardArchived(restore)).toThrow('card-restore-owner-required');
    expect(() => store.setCardArchived({ ...restore, restoreOwnerId: retiredCandidate.id })).toThrow('card-restore-owner-unavailable');
    expect(() => store.setCardArchived({ ...restore, restoreOwnerId: outside.id })).toThrow('card-restore-owner-unavailable');
    expect(store.getCard(card.id)).toEqual(archived);
    const restored = store.setCardArchived({ ...restore, restoreOwnerId: replacement.id });
    expect(restored).toMatchObject({ id: card.id, archivedAt: null, responsibleAgentId: replacement.id });
    expect(store.setCardArchived({ ...restore, restoreOwnerId: replacement.id })).toEqual(restored);
    expect(() => store.setCardArchived({ ...restore, restoreOwnerId: null })).toThrow('card-archive-conflict');
    const again = store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: restored.updatedAt });
    const withoutOwner = store.setCardArchived({ ...restore, expectedUpdatedAt: again.updatedAt, restoreOwnerId: null });
    expect(withoutOwner).toMatchObject({ id: card.id, archivedAt: null, responsibleAgentId: null });
  });

  it('migrates an older workbench_cards schema additively', () => {
    const { store, stateDir } = openStore();
    const card = store.saveCard({ title: '旧库卡片' });
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const oldDb = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    oldDb.exec('ALTER TABLE workbench_cards DROP COLUMN archived_at');
    oldDb.close();

    const migrated = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(migrated);
    expect(migrated.getCard(card.id)).toMatchObject({ id: card.id, archivedAt: null });
    expect(migrated.db.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok');
    expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('archives reversibly while retaining metrics, links, assigned owner and history', () => {
    const { store } = openStore();
    ensureDefaultOrganization(store);
    const owner = store.listAgents().find((agent) => agent.id === 'dsh-workbench-default-org-v1-ceo');
    const card = store.saveCard({ title: '待归档卡', projectName: '归档项目', responsibleAgentId: owner.id });
    const linked = store.saveCard({ title: '关联卡' });
    store.addCardLink(card.id, linked.id);
    const metricId = randomUUID();
    const metric = store.saveMetric({ id: metricId, cardId: card.id, name: '指标', value: 2, unit: '次', period: '本周', sourceLabel: '人工', createOnly: true }).metrics[0];
    store.saveMetric({ ...metric, value: 3, source: 'manual' });
    const receiptMetric = store.saveMetric({ id: randomUUID(), cardId: card.id, name: '幂等指标', value: 1, unit: '次', period: '本周', sourceLabel: '人工', createOnly: true }).metrics[0];

    const first = store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt });
    expect(first.archivedAt).toBeTruthy();
    expect(Date.parse(first.updatedAt)).toBeGreaterThan(Date.parse(card.updatedAt));
    expect(store.listCards().map((item) => item.id)).not.toContain(card.id);
    expect(store.listArchivedCards()).toContainEqual(expect.objectContaining({ id: card.id, archivedAt: first.archivedAt,
      responsibleAgentId: owner.id, metrics: expect.arrayContaining([expect.objectContaining({ id: metricId, value: 3 }), expect.objectContaining({ id: receiptMetric.id, value: 1 })]) }));
    expect(store.getCard(card.id)).toMatchObject({ archivedAt: first.archivedAt, responsibleAgentId: owner.id });
    expect(store.listCardLinks(card.id)).toEqual([{ cardId: card.id < linked.id ? card.id : linked.id,
      relatedCardId: card.id < linked.id ? linked.id : card.id }]);
    expect(store.listMetricHistory(card.id, metricId)).toHaveLength(1);
    expect(store.saveMetric({ ...receiptMetric, createOnly: true })).toMatchObject({ id: card.id, archivedAt: first.archivedAt });
    expect(() => store.saveCard({ ...first, title: '不能编辑' })).toThrow('card-archived');
    expect(() => store.saveMetric({ ...metric, value: 4, source: 'manual' })).toThrow('card-archived');
    expect(() => store.addCardLink(card.id, linked.id)).toThrow('card-archived');
    expect(() => store.deleteCard(card.id)).toThrow('card-archived');

    const replay = store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt });
    expect(replay).toEqual(first);
    expect(() => store.setCardArchived({ cardId: card.id, archived: false, expectedUpdatedAt: card.updatedAt }))
      .toThrow('card-archive-conflict');
    const restored = store.setCardArchived({ cardId: card.id, archived: false, expectedUpdatedAt: first.updatedAt });
    expect(restored).toMatchObject({ archivedAt: null, responsibleAgentId: owner.id });
    expect(Date.parse(restored.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
    expect(store.listCards().some((item) => item.id === card.id)).toBe(true);
    expect(store.listArchivedCards().some((item) => item.id === card.id)).toBe(false);
    expect(store.listMetricHistory(card.id, metricId)).toHaveLength(1);
  });

  it('blocks unfinished work, associated targets and workflow acceptance, but permits a completed open query history', async () => {
    const { store, stateDir } = openStore();
    ensureDefaultOrganization(store);
    const card = store.saveCard({ title: '有关联工作的卡片' });
    const agent = store.listAgents().find((item) => item.id === 'dsh-workbench-default-org-v1-ceo');
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '待归属目标' });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
    expect(() => store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt }))
      .toThrow('card-archive-blocked');
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: null, expectedCardId: card.id });

    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '未完成任务', cardId: card.id, agentId: agent.id });
    expect(() => store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt }))
      .toThrow('card-archive-blocked');
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed' WHERE id=?").run(handoff.id);
    store.db.exec(`CREATE TABLE workbench_goal_workflows (handoff_id TEXT PRIMARY KEY, binding_json TEXT NOT NULL, workflow_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT`);
    store.db.prepare('INSERT INTO workbench_goal_workflows VALUES (?,?,?,?)').run(handoff.id, '{}', JSON.stringify({ handoffId: handoff.id, status: 'active', steps: [] }), new Date().toISOString());
    expect(() => store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt }))
      .toThrow('card-archive-blocked');
    store.db.prepare('DELETE FROM workbench_goal_workflows WHERE handoff_id=?').run(handoff.id);

    const acceptance = { handoffId: handoff.id, status: 'complete', steps: [{ id: 'step-1', title: '验收步骤', status: 'accepted', attempt: 1,
      result: { summary: '已审核结果' }, review: { decision: 'accept' }, attempts: [{ attempt: 1, resultDigest: 'a'.repeat(64),
        result: { summary: '已审核结果' }, review: { decision: 'accept' } }] }] };
    store.db.prepare('INSERT INTO workbench_goal_workflows VALUES (?,?,?,?)').run(handoff.id, '{}', JSON.stringify(acceptance), new Date().toISOString());
    expect(() => store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt }))
      .toThrow('card-archive-blocked');
    store.db.prepare('DELETE FROM workbench_goal_workflows WHERE handoff_id=?').run(handoff.id);

    const query = store.createHandoff({ requestId: randomUUID(), goal: '完成的问题', cardId: card.id, agentId: agent.id, query: true });
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
      .run(JSON.stringify({ summary: '历史答案' }), query.id);
    const beforeArchive = store.getCard(card.id);
    const archived = store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: beforeArchive.updatedAt });
    expect(archived.archivedAt).toBeTruthy();
    expect(store.getHandoff(query.id).execution.result.summary).toBe('历史答案');
    const replay = store.createHandoff({ requestId: query.requestId, goal: query.goal, cardId: card.id, agentId: agent.id, query: true });
    expect(replay.id).toBe(query.id);
    expect(() => store.createHandoff({ requestId: randomUUID(), goal: '不能开始', cardId: card.id, agentId: agent.id }))
      .toThrow('card-archived');
    expect(() => store.createQueryFollowup({ threadId: query.snapshot.queryThread.threadId, goal: '不能续问',
      requestId: randomUUID(), expectedParentHandoffId: query.id })).toThrow('card-archived');
    expect(store.listHandoffs().map((item) => item.id)).toContain(query.id);
    expect(store.getCard(card.id).archivedAt).toBe(archived.archivedAt);

    const cancelledCard = store.saveCard({ title: '已取消任务卡' });
    const cancelled = store.createHandoff({ requestId: randomUUID(), goal: '已取消任务', cardId: cancelledCard.id, agentId: agent.id });
    store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'cancelled',?)")
      .run(cancelled.id, new Date().toISOString());
    expect(store.setCardArchived({ cardId: cancelledCard.id, archived: true, expectedUpdatedAt: cancelledCard.updatedAt }).archivedAt).toBeTruthy();

  });

  it.each([true, false])('archives the card and original Agent after the workflow is closed (owner accepted: %s)', async (ownerAccepted) => {
    const { store } = openStore();
    ensureDefaultOrganization(store);
    const agent = await store.createAgent({ name: '分工负责人' });
    const card = store.saveCard({ title: '分工卡', responsibleAgentId: agent.id });
    const root = store.createHandoff({ requestId: randomUUID(), goal: '分步完成的工作', cardId: card.id, agentId: agent.id });
    const service = createGoalWorkflowService(store);
    const plan = service.update({ handoffId: root.id, action: 'plan', steps: [{ title: '核对资料', acceptance: '给出核对结果' }] });
    const input = { handoffId: root.id, stepId: plan.steps[0].id };
    const archiveCard = () => store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt });
    const preview = () => store.previewAgentRetirement(agent.id);
    expect(preview().retirementAllowed).toBe(false);
    expect(archiveCard).toThrow('card-archive-blocked');

    const dispatched = service.update({ ...input, action: 'dispatch' }).steps[0];
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
      .run(JSON.stringify({ version: 1, summary: '离线合成结果', metrics: [] }), dispatched.childHandoffId);
    service.update({ ...input, action: 'submit' });
    const reviewed = service.update({ ...input, action: 'review', decision: 'accept', note: '合成复核通过' });
    expect(reviewed.status).toBe('complete');
    expect(preview().retirementAllowed).toBe(false);
    expect(archiveCard).toThrow('card-archive-blocked');

    if (ownerAccepted) {
      service.recordDeliveryAcceptance({ ...input, attempt: 1, resultDigest: reviewed.steps[0].attempts[0].resultDigest });
      expect(preview().handoffs).toContainEqual({ id: root.id, status: 'workflow-completed' });
      expect(store.cardArchiveBlockers(card.id)).toEqual([]);
    }
    const closed = service.update({ handoffId: root.id, action: 'archive' });
    if (!ownerAccepted) expect(closed.steps[0].attempts[0].deliveryAcceptance).toBeUndefined();
    store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'queued',?)")
      .run(root.id, new Date().toISOString());
    expect(preview().blockers).toContainEqual({ kind: 'handoff', id: root.id, status: 'queued' });
    expect(archiveCard).toThrow('card-archive-blocked');
    store.db.prepare('DELETE FROM workbench_execution_queue WHERE handoff_id=?').run(root.id);

    const updateBinding = store.db.prepare('UPDATE workbench_goal_workflows SET binding_json=? WHERE handoff_id=?');
    const binding = store.db.prepare('SELECT binding_json FROM workbench_goal_workflows WHERE handoff_id=?').get(root.id).binding_json;
    updateBinding.run('{}', root.id);
    expect(preview().retirementAllowed).toBe(false);
    expect(archiveCard).toThrow('card-archive-blocked');
    updateBinding.run(binding, root.id);

    expect(archiveCard().archivedAt).toBeTruthy();
    const retirement = preview();
    expect(retirement).toMatchObject({ retirementAllowed: true, blockers: [] });
    expect(retirement.handoffs).toContainEqual({ id: root.id, status: 'workflow-archived' });
    expect(store.retireAgent({ agentId: agent.id, expectedPreviewDigest: retirement.previewDigest })).toMatchObject({ retired: true });
    expect(store.getHandoff(root.id)).toMatchObject({ agentId: agent.id, execution: { status: 'pending', sessionId: null } });
    expect(service.get(root.id)).toEqual(closed);
  });

  it('archives manually delivered steps without starting either attempt or ignoring an unrelated pending task', async () => {
    const { store } = openStore();
    ensureDefaultOrganization(store);
    const manager = await store.createAgent({ name: '分工负责人' });
    const executor = await store.createAgent({ name: '未启动子交办的成员' });
    const card = store.saveCard({ title: '人工交付卡', responsibleAgentId: manager.id });
    const root = store.createHandoff({ requestId: randomUUID(), goal: '由负责人录入交付结果', cardId: card.id, agentId: manager.id });
    const service = createGoalWorkflowService(store);
    const plan = service.update({ handoffId: root.id, action: 'plan', steps: [{ title: '汇总资料', acceptance: '提供可核对的摘要' }] });
    const input = { handoffId: root.id, stepId: plan.steps[0].id };
    const first = service.update({ ...input, action: 'dispatch', agentId: executor.id }).steps[0].childHandoffId;
    service.update({ ...input, action: 'submit', summary: '手动录入第一轮结果' });
    service.update({ ...input, action: 'review', decision: 'rework', note: '补全第二类金额' });
    const second = service.update({ ...input, action: 'dispatch', agentId: executor.id }).steps[0].childHandoffId;
    service.update({ ...input, action: 'submit', summary: '手动录入补全后的结果' });
    const reviewed = service.update({ ...input, action: 'review', decision: 'accept', note: '核对通过' });
    const preview = () => store.previewAgentRetirement(executor.id);
    expect(preview().retirementAllowed).toBe(false);
    service.recordDeliveryAcceptance({ ...input, attempt: 2, resultDigest: reviewed.steps[0].attempts[1].resultDigest });

    const ordinary = store.createHandoff({ requestId: randomUUID(), goal: '真正待启动的独立任务', cardId: card.id, agentId: executor.id });
    store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'queued',?)")
      .run(first, new Date().toISOString());
    expect(preview().blockers).toContainEqual({ kind: 'handoff', id: first, status: 'queued' });
    expect(store.cardArchiveBlockers(card.id)).toContainEqual({ kind: 'unfinished-handoff', id: first, status: 'pending' });
    store.db.prepare('DELETE FROM workbench_execution_queue WHERE handoff_id=?').run(first);

    expect(preview().blockers).toEqual([{ kind: 'handoff', id: ordinary.id, status: 'pending' }]);
    expect(store.cardArchiveBlockers(card.id)).toEqual([{ kind: 'unfinished-handoff', id: ordinary.id, status: 'pending' }]);
    store.cancelQueuedHandoff(ordinary.id);
    const retirement = preview();
    expect(retirement.retirementAllowed).toBe(true);
    expect(retirement.handoffs).toEqual(expect.arrayContaining([first, second].map(id => ({ id, status: 'workflow-manual-delivery' }))));
    expect(store.retireAgent({ agentId: executor.id, expectedPreviewDigest: retirement.previewDigest })).toMatchObject({ retired: true });
    expect(store.setCardArchived({ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt }).archivedAt).toBeTruthy();
    for (const id of [first, second]) expect(store.getHandoff(id).execution).toMatchObject({ status: 'pending', sessionId: null, queue: null });
    expect(service.get(root.id).steps[0].attempts.map(attempt => attempt.result.summary))
      .toEqual(['手动录入第一轮结果', '手动录入补全后的结果']);
  });

  it('exposes archive actions only through Owner product actions and advertises Host capability', async () => {
    const { store, stateDir } = openStore();
    ensureDefaultOrganization(store);
    const product = await createDesktopProduct({ store, stateDir });
    products.push(product);
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const guest = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);
    const card = store.saveCard({ title: 'Owner action card' });
    expect((await owner.getWorkspace()).cardArchiveCapability).toBe(true);
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '未处理的目标' });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
    const archive = { method: 'setCardArchived', args: [{ cardId: card.id, archived: true, expectedUpdatedAt: card.updatedAt }] };
    expect((await owner.invokeProductAction(archive)).value).toEqual({ status: 'blocked', cardId: card.id, reasons: ['pending-target'] });
    expect(store.getCard(card.id).archivedAt).toBeNull();
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: null, expectedCardId: card.id });
    const archived = await owner.invokeProductAction(archive);
    expect(archived.value).toMatchObject({ id: card.id, archivedAt: expect.any(String) });
    expect((await owner.invokeProductAction({ method: 'listArchivedCards', args: [] })).value).toContainEqual(expect.objectContaining({ id: card.id }));
    await expect(guest.invokeProductAction({ method: 'listArchivedCards', args: [] })).rejects.toThrow('owner-required');
    const restoration = { method: 'setCardArchived', args: [{ cardId: card.id, archived: false,
      expectedUpdatedAt: archived.value.updatedAt, restoreOwnerId: null }] };
    await expect(guest.invokeProductAction(restoration)).rejects.toThrow('owner-required');
    expect((await owner.invokeProductAction(restoration)).value).toMatchObject({ id: card.id, archivedAt: null, responsibleAgentId: null });
  });
});
