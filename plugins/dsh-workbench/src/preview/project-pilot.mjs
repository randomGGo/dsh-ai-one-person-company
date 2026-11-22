import { ACTIVE_PROJECT_NAME } from '../shared/default-organization.mjs';

export const PROJECT_PILOT_CARD = Object.freeze({
  id: 'preview-project-pilot-card-v1',
  title: `${ACTIVE_PROJECT_NAME}合成试点`,
  projectName: `${ACTIVE_PROJECT_NAME}合成试点`,
  responsibleAgentId: 'dsh-workbench-default-org-v1-project-manager',
  description: '当前进展：合成试点卡片与本地交办链路已准备。\n阻塞：无真实项目数据接入，结果仅用于验证工作台流程。\n下一步：确认结果已保存并可从交办记录查看。',
});

export const PROJECT_PILOT_AGENT_ID = 'dsh-workbench-default-org-v1-project-manager';

export function seedProjectPilotCard(store) {
  const card = store.getCard(PROJECT_PILOT_CARD.id);
  if (!card) return store.saveCard(PROJECT_PILOT_CARD);
  if (card.title !== PROJECT_PILOT_CARD.title || card.projectName !== PROJECT_PILOT_CARD.projectName
    || card.description !== PROJECT_PILOT_CARD.description || card.responsibleAgentId !== PROJECT_PILOT_CARD.responsibleAgentId) {
    throw new Error('project-pilot-card-identity-conflict');
  }
  return store.saveCard(PROJECT_PILOT_CARD);
}

export function projectPilotHandoff(store, handoffId) {
  if (typeof handoffId !== 'string' || handoffId.length > 80) throw new Error('project-pilot-handoff-id-invalid');
  const handoff = store.getHandoff(handoffId);
  if (!handoff || handoff.cardId !== PROJECT_PILOT_CARD.id || handoff.agentId !== PROJECT_PILOT_AGENT_ID
    || handoff.snapshot?.card?.id !== PROJECT_PILOT_CARD.id
    || handoff.snapshot.card.title !== PROJECT_PILOT_CARD.title
    || handoff.snapshot.card.projectName !== PROJECT_PILOT_CARD.projectName
    || handoff.snapshot.card.description !== PROJECT_PILOT_CARD.description
    || handoff.snapshot.card.responsibleAgentId !== PROJECT_PILOT_CARD.responsibleAgentId
    || handoff.snapshot.agent?.id !== PROJECT_PILOT_AGENT_ID || handoff.snapshot.temporaryAssignment
    || handoff.snapshot.goal !== handoff.goal || handoff.execution.queue || !handoff.goal.trim()) throw new Error('project-pilot-handoff-not-eligible');
  if (handoff.execution.status === 'completed') {
    if (handoff.execution.requestId !== `project-pilot:${handoff.id}`
      || handoff.execution.sessionId !== `synthetic-project-pilot:${handoff.id}`
      || !handoff.execution.result?.summary?.startsWith('【合成试点结果】')
      || handoff.execution.result.metrics?.length !== 0) throw new Error('project-pilot-completed-result-unverified');
    return handoff;
  }
  if (handoff.execution.status !== 'pending' || handoff.execution.sessionId || handoff.execution.requestId) throw new Error('project-pilot-handoff-not-pending');
  return handoff;
}

export function generateProjectPilotResult(handoff) {
  const source = handoff.snapshot.card.description;
  const fields = ['当前进展', '阻塞', '下一步'].map((label) => {
    const match = source.match(new RegExp(`(?:^|\\n)${label}：([^\\n]*)`));
    if (!match?.[1]) throw new Error('project-pilot-frozen-fields-invalid');
    return `${label}：${match[1]}`;
  });
  return { summary: `【合成试点结果】${fields.join(' ')}`, metrics: [] };
}

export async function runProjectPilotResult({ store, handoffId, setIsolationHandoffId }) {
  const handoff = projectPilotHandoff(store, handoffId);
  if (handoff.execution.status === 'completed') return handoff;
  const result = generateProjectPilotResult(handoff);
  const requestId = `project-pilot:${handoff.id}`;
  setIsolationHandoffId(handoff.id);
  try {
    const claim = store.claimHandoffExecution(handoff.id, requestId);
    if (!claim.claimed) {
      if (claim.handoff.execution.status === 'completed') return claim.handoff;
      throw new Error('project-pilot-claim-conflict');
    }
    const sessionId = `synthetic-project-pilot:${handoff.id}`;
    store.setHandoffSession(handoff.id, sessionId);
    return store.completeHandoffExecution(handoff.id, sessionId, result);
  } catch (error) {
    store.failHandoffExecution(handoff.id, error, 'failed');
    throw error;
  } finally {
    setIsolationHandoffId(null);
  }
}
