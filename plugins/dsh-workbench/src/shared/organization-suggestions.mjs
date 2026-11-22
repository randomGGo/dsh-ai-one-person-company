const text = (value) => typeof value === 'string' ? value.trim() : '';
const id = (value) => typeof value === 'string' && value.trim() ? value : null;
const containsName = (goal, name) => Boolean(name && goal.toLocaleLowerCase().includes(name.toLocaleLowerCase()));

function scopedAgents({ projectName, agents, cards }) {
  const byId = new Map(agents.filter((agent) => id(agent?.id)).map((agent) => [agent.id, agent]));
  const projectCards = cards.filter((card) => card?.projectName === projectName && id(card.id));
  const allowed = new Map(agents.filter((agent) => agent?.projectName === projectName && id(agent.id)).map((agent) => [agent.id, agent]));
  const addLineage = (startId) => {
    const visited = new Set();
    let current = byId.get(startId);
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      if (current.projectName !== projectName && current.projectName !== null) break;
      allowed.set(current.id, current);
      current = current.managerId ? byId.get(current.managerId) : null;
    }
  };
  for (const agent of allowed.values()) addLineage(agent.id);
  for (const card of projectCards) if (card.responsibleAgentId) addLineage(card.responsibleAgentId);
  return { agents: [...allowed.values()].sort((a, b) => a.id.localeCompare(b.id)), cards: projectCards };
}

export function suggestOrganizationForTask({ projectName, goal, agents = [], cards = [], organizationCatalog = {},
  requestedPositionIds = [], requestedSkillIds = [] } = {}) {
  const project = text(projectName);
  const request = text(goal);
  const recommendations = [];
  if (!project || !request) {
    return { projectName: project || null, recommendations, needsClarification: ['请先选择项目并说明目标。'] };
  }

  const scoped = scopedAgents({ projectName: project, agents: Array.isArray(agents) ? agents : [], cards: Array.isArray(cards) ? cards : [] });
  const positions = (Array.isArray(organizationCatalog?.positions) ? organizationCatalog.positions : []).filter((item) => id(item?.id));
  const skills = (Array.isArray(organizationCatalog?.skills) ? organizationCatalog.skills : [])
    .filter((item) => id(item?.id) && item.catalog?.status !== 'disabled');
  const requestedPositionsValid = Array.isArray(requestedPositionIds)
    && requestedPositionIds.every((value) => typeof value === 'string' && positions.some((item) => item.id === value));
  const requestedSkillsValid = Array.isArray(requestedSkillIds)
    && requestedSkillIds.every((value) => typeof value === 'string' && skills.some((item) => item.id === value));
  if (!requestedPositionsValid || !requestedSkillsValid) {
    return { projectName: project, recommendations, needsClarification: ['岗位或技能目录已变化；请重新选择当前已保存的需求后再查看建议。'] };
  }
  const selectedPositionIds = new Set((Array.isArray(requestedPositionIds) ? requestedPositionIds : [])
    .filter((value) => typeof value === 'string' && positions.some((item) => item.id === value)));
  const selectedSkillIds = new Set((Array.isArray(requestedSkillIds) ? requestedSkillIds : [])
    .filter((value) => typeof value === 'string' && skills.some((item) => item.id === value)));
  const matchedPositions = positions.filter((item) => selectedPositionIds.has(item.id) || containsName(request, text(item.name)))
    .sort((a, b) => a.id.localeCompare(b.id));
  const matchedSkills = skills.filter((item) => selectedSkillIds.has(item.id) || containsName(request, text(item.name)))
    .sort((a, b) => a.id.localeCompare(b.id));
  const matchedPositionIds = new Set(matchedPositions.map((item) => item.id));
  const matchedSkillIds = new Set(matchedSkills.map((item) => item.id));
  const matchedCards = scoped.cards.filter((card) => containsName(request, text(card.title))).sort((a, b) => a.id.localeCompare(b.id));
  const matchedAgentNames = scoped.agents.filter((agent) => containsName(request, text(agent.name)));
  const enabled = scoped.agents.filter((agent) => agent.status === 'enabled');
  const disabled = scoped.agents.filter((agent) => agent.status === 'disabled');
  const positionById = new Map(positions.map((item) => [item.id, item]));
  const skillById = new Map(skills.map((item) => [item.id, item]));
  const agentMatchesCatalog = (agent) => matchedPositionIds.has(agent.positionId)
    || (Array.isArray(agent.skillIds) && agent.skillIds.some((skillId) => matchedSkillIds.has(skillId)));
  const coversExplicitNeeds = (agent) => [...selectedPositionIds].every((positionId) => agent.positionId === positionId)
    && [...selectedSkillIds].every((skillId) => (agent.skillIds ?? []).includes(skillId));

  const reusable = new Map();
  for (const agent of matchedAgentNames) if (agent.status === 'enabled') reusable.set(agent.id, agent);
  for (const card of matchedCards) {
    const owner = scoped.agents.find((agent) => agent.id === card.responsibleAgentId);
    if (owner?.status === 'enabled') reusable.set(owner.id, owner);
  }
  for (const agent of enabled) if (agentMatchesCatalog(agent)) reusable.set(agent.id, agent);

  const explicitNeeds = selectedPositionIds.size > 0 || selectedSkillIds.size > 0;
  const reuseRecommendations = [...reusable.values()].map((agent) => {
    const evidenceSkills = (Array.isArray(agent.skillIds) ? agent.skillIds : []).filter((skillId) => matchedSkillIds.has(skillId));
    const evidencePosition = matchedPositionIds.has(agent.positionId) ? positionById.get(agent.positionId) : null;
    const cardsForAgent = matchedCards.filter((card) => card.responsibleAgentId === agent.id);
    const missingPositionIds = [...selectedPositionIds].filter((positionId) => agent.positionId !== positionId);
    const missingSkillIds = [...selectedSkillIds].filter((skillId) => !(agent.skillIds ?? []).includes(skillId));
    const matchedNeedCount = selectedPositionIds.size - missingPositionIds.length + selectedSkillIds.size - missingSkillIds.length;
    return {
      kind: 'reuse-agent',
      agentId: agent.id,
      evidence: {
        agentName: agent.name,
        position: evidencePosition ? { id: evidencePosition.id, name: evidencePosition.name, description: evidencePosition.description ?? '' } : null,
        skills: evidenceSkills.map((skillId) => skillById.get(skillId)).filter(Boolean)
          .map((skill) => ({ id: skill.id, name: skill.name, description: skill.description ?? '' })),
        cards: cardsForAgent.map((card) => ({ id: card.id, title: card.title })),
        goalMatchedAgentName: matchedAgentNames.some((item) => item.id === agent.id) ? agent.name : null,
        ...(explicitNeeds ? {
          requestedPositionIds: [...selectedPositionIds], requestedSkillIds: [...selectedSkillIds],
          missingPositionIds, missingSkillIds,
          coverage: matchedNeedCount === selectedPositionIds.size + selectedSkillIds.size ? 'complete' : 'partial',
        } : {}),
      },
    };
  }).sort((a, b) => {
    if (explicitNeeds && a.evidence.coverage !== b.evidence.coverage) return a.evidence.coverage === 'complete' ? -1 : 1;
    const missingA = (a.evidence.missingPositionIds?.length ?? 0) + (a.evidence.missingSkillIds?.length ?? 0);
    const missingB = (b.evidence.missingPositionIds?.length ?? 0) + (b.evidence.missingSkillIds?.length ?? 0);
    return missingA - missingB || a.agentId.localeCompare(b.agentId);
  });
  recommendations.push(...reuseRecommendations);

  const explicitlyNamedAgents = new Map(matchedAgentNames.filter((agent) => agent.status === 'enabled').map((agent) => [agent.id, agent]));
  for (const card of matchedCards) {
    const owner = scoped.agents.find((agent) => agent.id === card.responsibleAgentId);
    if (owner?.status === 'enabled') explicitlyNamedAgents.set(owner.id, owner);
  }
  if (explicitNeeds) for (const agent of reusable.values()) explicitlyNamedAgents.set(agent.id, agent);
  for (const agent of explicitlyNamedAgents.values()) {
    const missingSkillIds = [...matchedSkillIds].filter((skillId) => !(agent.skillIds ?? []).includes(skillId));
    if (missingSkillIds.length) {
      recommendations.push({
        kind: 'add-existing-skill', agentId: agent.id,
        evidence: {
          agentName: agent.name,
          skills: missingSkillIds.map((skillId) => skillById.get(skillId)).filter(Boolean)
            .map((skill) => ({ id: skill.id, name: skill.name, description: skill.description ?? '' })),
          cards: matchedCards.filter((card) => card.responsibleAgentId === agent.id).map((card) => ({ id: card.id, title: card.title })),
        },
      });
    }
  }

  const disabledMatches = disabled.filter((agent) => agentMatchesCatalog(agent) || matchedAgentNames.some((item) => item.id === agent.id));
  for (const agent of disabledMatches) {
    recommendations.push({
      kind: 'review-disabled-agent', agentId: agent.id,
      evidence: {
        agentName: agent.name,
        goalMatchedAgentName: matchedAgentNames.some((item) => item.id === agent.id) ? agent.name : null,
        position: matchedPositionIds.has(agent.positionId) ? { id: agent.positionId, name: positionById.get(agent.positionId)?.name ?? '' } : null,
        skillIds: (agent.skillIds ?? []).filter((skillId) => matchedSkillIds.has(skillId)),
      },
    });
  }

  const needsTemporary = matchedCards.filter((card) => {
    const owner = scoped.agents.find((agent) => agent.id === card.responsibleAgentId);
    return !owner || owner.status !== 'enabled';
  });
  for (const card of needsTemporary) {
    const owner = scoped.agents.find((agent) => agent.id === card.responsibleAgentId);
    const candidates = enabled.filter((agent) => agent.projectName === card.projectName
      && agent.id !== owner?.id && (explicitNeeds ? coversExplicitNeeds(agent) : agentMatchesCatalog(agent)));
    if (candidates.length) {
      recommendations.push({
        kind: 'temporary-executor', cardId: card.id,
        evidence: {
          card: { id: card.id, title: card.title, responsibleAgentId: card.responsibleAgentId ?? null },
          candidateAgentIds: candidates.map((agent) => agent.id),
          positionIds: [...matchedPositionIds].filter((positionId) => candidates.some((agent) => agent.positionId === positionId)),
          skillIds: [...matchedSkillIds].filter((skillId) => candidates.some((agent) => (agent.skillIds ?? []).includes(skillId))),
        },
      });
    }
  }

  if (!reusable.size && !disabledMatches.length && (matchedPositions.length || matchedSkills.length)) {
    const position = matchedPositions.length === 1 ? matchedPositions[0] : null;
    recommendations.push({
      kind: 'conditional-long-term-role',
      requiresOwnerConfirmation: true,
      rationale: '当前项目快照没有可复用的启用Agent或待复核的同岗停用Agent；一次目标不足以证明持续用人需求。',
      evidence: {
        positions: matchedPositions.map((item) => ({ id: item.id, name: item.name, description: item.description ?? '' })),
        skills: matchedSkills.map((item) => ({ id: item.id, name: item.name, description: item.description ?? '' })),
        projectAgentIds: scoped.agents.filter((agent) => agent.projectName === project).map((agent) => agent.id),
        noReusableEnabledAgent: true,
        noDisabledSameRoleToReview: true,
      },
      draft: {
        name: position?.name ?? '',
        description: position?.description ?? '',
        projectName: project,
        positionId: position?.id ?? null,
        skillIds: matchedSkills.map((item) => item.id),
        cardIds: [],
        archiveGrants: [],
      },
    });
  }

  const needsClarification = recommendations.length ? [] : ['现有项目人员、岗位、技能或卡片中没有与目标名称直接匹配的证据；请明确所需职责或技能。'];
  return { projectName: project, recommendations, needsClarification };
}
