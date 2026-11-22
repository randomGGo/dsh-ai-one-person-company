import { createHash } from 'node:crypto';

const SCHEMA = `CREATE TABLE IF NOT EXISTS workbench_topic_candidate_handoffs (
  candidate_id TEXT PRIMARY KEY REFERENCES workbench_topic_candidates(id) ON DELETE CASCADE,
  handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  card_id TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT`;

function requestId(candidateId) {
  const bytes = createHash('sha256').update(`dsh-workbench:topic-candidate-task:v1:${candidateId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createTopicCandidateHandoffService(store) {
  if (!store?.db || typeof store.createHandoff !== 'function') throw new Error('topic-candidate-handoff-store-required');
  store.db.exec(SCHEMA);
  const getHandoffId = (candidateId) => {
    const row = store.db.prepare('SELECT handoff_id FROM workbench_topic_candidate_handoffs WHERE candidate_id=?').get(candidateId);
    return row?.handoff_id ?? null;
  };
  const getHandoff = (candidateId) => {
    const handoffId = getHandoffId(candidateId);
    return handoffId ? store.getHandoff(handoffId) : null;
  };
  const getCandidateForHandoff = (handoffId, { offset = 0, limit = 5 } = {}) => {
    if (typeof handoffId !== 'string' || !handoffId.trim() || handoffId.length > 80) throw new Error('invalid-topic-candidate-handoff');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 5) {
      throw new Error('topic-candidate-source-page-invalid');
    }
    const link = store.db.prepare('SELECT candidate_id AS candidateId,card_id AS cardId FROM workbench_topic_candidate_handoffs WHERE handoff_id=?').get(handoffId);
    if (!link) throw new Error('topic-candidate-handoff-unlinked');
    const handoff = store.getHandoff(handoffId);
    const candidate = store.db.prepare('SELECT * FROM workbench_topic_candidates WHERE id=?').get(link.candidateId);
    const card = store.getCard(link.cardId);
    if (!handoff || !candidate || !card || handoff.cardId !== card.id || handoff.agentId !== card.responsibleAgentId
      || handoff.agentId !== handoff.snapshot?.agent?.id) throw new Error('topic-candidate-handoff-stale');
    const sources = JSON.parse(candidate.sources_json);
    const sourcePage = sources.slice(offset, offset + limit);
    if (Buffer.byteLength(JSON.stringify(sourcePage), 'utf8') > 16000) throw new Error('topic-candidate-source-page-too-large');
    return { candidateId: candidate.id, handoffId, cardId: link.cardId, topic: candidate.topic, title: candidate.title,
      status: candidate.status, totalSources: sources.length, offset, nextOffset: offset + sourcePage.length < sources.length ? offset + sourcePage.length : null,
      sources: sourcePage, createdAt: candidate.created_at, updatedAt: candidate.updated_at };
  };
  return {
    getHandoff,
    getCandidateForHandoff,
    create(candidateId, cardId) {
      if (typeof candidateId !== 'string' || !candidateId.trim() || candidateId.length > 80
        || typeof cardId !== 'string' || !cardId.trim() || cardId.length > 80) throw new Error('invalid-topic-candidate-handoff');
      const candidate = store.db.prepare('SELECT * FROM workbench_topic_candidates WHERE id=?').get(candidateId);
      if (!candidate) throw new Error('topic-candidate-not-found');
      const existing = store.db.prepare('SELECT handoff_id,card_id FROM workbench_topic_candidate_handoffs WHERE candidate_id=?').get(candidateId);
      if (existing) {
        if (existing.card_id !== cardId) throw new Error('topic-candidate-already-adopted');
        return store.getHandoff(existing.handoff_id);
      }
      if (candidate.status !== 'pending_evaluation') throw new Error('topic-candidate-not-adoptable');
      const card = store.getCard(cardId);
      const owner = card?.responsibleAgentId ? store.getEnabledAgentProfile(card.responsibleAgentId) : null;
      if (!card || !owner) throw new Error('topic-candidate-card-owner-required');
      const goal = '手动采纳的单主题评估任务。先使用 workbench_manage_goal_workflow 的 read-topic-candidate 读取本任务关联的主题及已登记来源；只核对这些证据，说明来源限制、去重判断和下一步建议，不要联网或发布。';
      return store.createHandoff({ requestId: requestId(candidate.id), goal, cardId: card.id, agentId: owner.id }, (handoff) => {
        const live = store.db.prepare('SELECT status FROM workbench_topic_candidates WHERE id=?').get(candidate.id);
        if (live?.status !== 'pending_evaluation') throw new Error('topic-candidate-not-adoptable');
        const prior = store.db.prepare('SELECT handoff_id,card_id FROM workbench_topic_candidate_handoffs WHERE candidate_id=?').get(candidate.id);
        if (prior) {
          if (prior.handoff_id !== handoff.id || prior.card_id !== card.id) throw new Error('topic-candidate-adoption-conflict');
          return;
        }
        store.db.prepare('INSERT INTO workbench_topic_candidate_handoffs (candidate_id,handoff_id,card_id,created_at) VALUES (?,?,?,?)')
          .run(candidate.id, handoff.id, card.id, new Date().toISOString());
      });
    },
  };
}
