export function canAssignCardAgent(agent, projectName) {
  return agent?.status === 'enabled' && (agent.projectName == null || agent.projectName === (projectName || null));
}

export function savedGoalNextStep(target, cardsById, agentsById) {
  if (!target.cardId) {
    if (target.attributionQuestion) return '待确认归属';
    return cardsById.size ? '待选业务卡片' : '待新建业务卡片';
  }
  const card = cardsById.get(target.cardId);
  if (!card) return '待重新选卡';
  if (!card.responsibleAgentId) return '待设置负责人';
  if (!canAssignCardAgent(agentsById.get(card.responsibleAgentId), card.projectName)) return '待更换负责人';
  return '待创建交办';
}
