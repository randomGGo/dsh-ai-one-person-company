import { createHash } from 'node:crypto';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';

const LINK_SCHEMA = `
  CREATE TABLE IF NOT EXISTS workbench_unassigned_target_handoffs (
    target_id TEXT PRIMARY KEY REFERENCES workbench_unassigned_targets(id) ON DELETE CASCADE,
    handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  ) STRICT;
`;

function requestIdForTarget(targetId) {
  const bytes = createHash('sha256').update(`dsh-workbench:unassigned-target-handoff:v1:${targetId}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function requestIdForAttribution(targetId, revision) {
  const bytes = createHash('sha256').update(`dsh-workbench:unassigned-target-attribution:v1:${targetId}:${revision}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createUnassignedTargetHandoffService(store) {
  if (!store?.db || typeof store.createHandoff !== 'function') throw new Error('unassigned-target-handoff-store-required');
  store.db.exec(LINK_SCHEMA);
  store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_unassigned_target_attribution_handoffs (
    target_id TEXT NOT NULL REFERENCES workbench_unassigned_targets(id) ON DELETE CASCADE,
    target_revision INTEGER NOT NULL,
    handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY(target_id,target_revision)
  ) STRICT`);

  function getHandoffId(targetId) {
    if (typeof targetId !== 'string' || !targetId.trim() || targetId.length > 80) throw new Error('invalid-unassigned-target-id');
    const row = store.db.prepare('SELECT handoff_id FROM workbench_unassigned_target_handoffs WHERE target_id=?').get(targetId);
    return row?.handoff_id ?? null;
  }

  function get(targetId) {
    const handoffId = getHandoffId(targetId);
    return handoffId ? store.getHandoff(handoffId) : null;
  }

  function create(targetId, douyinObservation = null) {
    const existing = get(targetId);
    if (existing) return existing;
    const target = store.getUnassignedTarget(targetId);
    if (!target) throw new Error('unassigned-target-not-found');
    if (!target.cardId) throw new Error('unassigned-target-needs-card');
    const card = store.getCard(target.cardId);
    if (!card) throw new Error('unassigned-target-card-unavailable');
    if (!card.responsibleAgentId) throw new Error('unassigned-target-card-needs-owner');
    try {
      return store.createHandoff({
        requestId: requestIdForTarget(target.id),
        goal: target.goal,
        cardId: card.id,
        agentId: card.responsibleAgentId,
        ...(target.intent ? { intent: target.intent } : {}),
      }, (handoff) => {
        const currentTarget = store.getUnassignedTarget(target.id);
        if (!currentTarget || currentTarget.goal !== target.goal || currentTarget.cardId !== target.cardId) {
          throw new Error('unassigned-target-attribution-changed');
        }
        const currentCard = store.getCard(card.id);
        if (!currentCard || currentCard.projectName !== card.projectName || currentCard.responsibleAgentId !== card.responsibleAgentId) {
          throw new Error('unassigned-target-card-owner-changed');
        }
        const linked = store.db.prepare('SELECT handoff_id FROM workbench_unassigned_target_handoffs WHERE target_id=?').get(target.id);
        if (linked) {
          if (linked.handoff_id === handoff.id) return;
          throw new Error('unassigned-target-already-handed-off');
        }
        store.db.prepare('INSERT INTO workbench_unassigned_target_handoffs (target_id,handoff_id,created_at) VALUES (?,?,?)')
          .run(target.id, handoff.id, new Date().toISOString());
      }, { douyinObservation });
    } catch (error) {
      const winner = get(target.id);
      if (winner) return winner;
      throw error;
    }
  }

  function getTargetForAttributionHandoff(handoffId) {
    if (typeof handoffId !== 'string' || !handoffId.trim() || handoffId.length > 80) throw new Error('invalid-handoff-id');
    const row = store.db.prepare(`SELECT target_id,target_revision FROM workbench_unassigned_target_attribution_handoffs
      WHERE handoff_id=?`).get(handoffId);
    if (!row) return null;
    const target = store.getUnassignedTarget(row.target_id);
    if (!target) return null;
    const current = store.db.prepare('SELECT revision,card_id FROM workbench_unassigned_targets WHERE id=?').get(row.target_id);
    return { target, targetRevision: row.target_revision, currentRevision: current?.revision ?? null,
      currentCardId: current?.card_id ?? null, current: current?.revision === row.target_revision && current?.card_id === null };
  }

  function createAttributionHandoff(targetId) {
    if (typeof targetId !== 'string' || !targetId.trim() || targetId.length > 80) throw new Error('invalid-unassigned-target-id');
    const target = store.getUnassignedTarget(targetId);
    if (!target) throw new Error('unassigned-target-not-found');
    if (target.cardId) throw new Error('unassigned-target-already-attributed');
    const row = store.db.prepare('SELECT revision,card_id FROM workbench_unassigned_targets WHERE id=?').get(targetId);
    const prior = store.db.prepare(`SELECT handoff_id FROM workbench_unassigned_target_attribution_handoffs
      WHERE target_id=? AND target_revision=?`).get(targetId, row.revision);
    if (prior) return store.getHandoff(prior.handoff_id);
    const adminCard = store.getCard('dsh-workbench-default-card-v1-workbench');
    if (!adminCard || adminCard.projectName !== 'AI一人公司' || !store.getEnabledAgentProfile(DEFAULT_CEO_AGENT_ID)) throw new Error('ceo-attribution-card-unavailable');
    return store.createHandoff({ requestId: requestIdForAttribution(targetId, row.revision),
      goal: `CEO 目标归属判断（必须语义核对，不按标题规则猜测）。先调用 workbench_manage_goal_workflow 的 inspect-target 读取已授权的当前目标与候选卡片元数据；明确后调用 attribute-target，证据不足或有歧义时提交 kind=question。仅做归属判断，不执行目标业务、不创建交办或团队。归属操作后结束本任务，按标准结果外壳返回 summary 与空 metrics 数组。`,
      cardId: adminCard.id, agentId: DEFAULT_CEO_AGENT_ID }, (handoff) => {
      const current = store.db.prepare('SELECT revision,card_id FROM workbench_unassigned_targets WHERE id=?').get(targetId);
      if (!current || current.revision !== row.revision || current.card_id !== null) throw new Error('unassigned-target-attribution-changed');
      const linked = store.db.prepare(`SELECT handoff_id FROM workbench_unassigned_target_attribution_handoffs
        WHERE target_id=? AND target_revision=?`).get(targetId, row.revision);
      if (linked) {
        if (linked.handoff_id !== handoff.id) throw new Error('unassigned-target-attribution-handoff-conflict');
        return;
      }
      store.db.prepare(`INSERT INTO workbench_unassigned_target_attribution_handoffs
        (target_id,target_revision,handoff_id,created_at) VALUES (?,?,?,?)`).run(targetId, row.revision, handoff.id, new Date().toISOString());
    });
  }

  return { create, get, createAttributionHandoff, getTargetForAttributionHandoff };
}
