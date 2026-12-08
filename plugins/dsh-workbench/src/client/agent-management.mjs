import { agentBranchIds } from './workspace-navigation.mjs';
import { DEFAULT_CEO_AGENT_ID, displayAgentDescription } from '../shared/default-organization.mjs';
import { normalizeAgentProfile } from '../shared/agent-profile.mjs';

export function agentManagementDraftFromProfile(agent, { includeTemplateSource = false } = {}) {
  return {
    id: agent.id, name: agent.name, description: displayAgentDescription(agent), managerId: agent.managerId ?? null,
    projectName: agent.projectName ?? null, positionId: agent.positionId ?? null, skillIds: agent.skillIds ?? [],
    deliverables: agent.deliverables ?? '', color: agent.color ?? null, cardIds: agent.cardIds ?? [],
    archiveGrants: agent.archiveGrants ?? [], instructions: agent.instructions ?? '',
    ...(includeTemplateSource && { templateSource: agent.templateSource ?? null }),
  };
}

export function rebaseAgentManagementDraft(baseline, draft, current, keepConflicts = false) {
  const next = { ...current };
  delete next.templateSource;
  const conflicts = [];
  for (const [field, value] of Object.entries(draft)) {
    if (field === 'id') continue;
    const original = JSON.stringify(baseline[field]);
    const mine = JSON.stringify(value);
    const theirs = JSON.stringify(current[field]);
    if (mine === original || mine === theirs) continue;
    if (theirs === original || keepConflicts) next[field] = value;
    if (theirs !== original) conflicts.push(field);
  }
  return { draft: next, conflicts };
}

export function agentEditMatchesConfiguration(input, agent) {
  if (!agent || input.id !== agent.id || agent.status !== 'enabled') return false;
  if (Object.hasOwn(input, 'templateSource') && !sameTemplateSource(input.templateSource, agent.templateSource)) return false;
  const comparable = (value) => {
    const profile = normalizeAgentProfile(value);
    return JSON.stringify({ ...profile,
      cardIds: [...profile.cardIds].sort(),
      archiveGrants: profile.archiveGrants.map(grant => JSON.stringify([grant.path, grant.archiveBindingId, [...grant.operations].sort()])).sort(),
      positionId: value.positionId ?? null,
      skillIds: [...new Set(value.skillIds ?? [])].sort(),
    });
  };
  try { return comparable(input) === comparable(agent); }
  catch { return false; }
}

export function agentManagementDraftDirty(draft, agents) {
  if (!draft) return false;
  const agent = draft.id ? agents.find((item) => item.id === draft.id) : null;
  if (draft.id && !agent) return true;
  if (!agent) return Object.entries(draft).some(([key, value]) => !['id'].includes(key) && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0));
  return (Object.hasOwn(draft, 'templateSource') && !sameTemplateSource(draft.templateSource, agent.templateSource))
    || draft.name !== agent.name
    || draft.description !== displayAgentDescription(agent)
    || (draft.positionId ?? null) !== (agent.positionId ?? null)
    || JSON.stringify(draft.skillIds ?? []) !== JSON.stringify(agent.skillIds ?? [])
    || (draft.managerId ?? null) !== (agent.managerId ?? null)
    || (draft.projectName ?? null) !== (agent.projectName ?? null)
    || (draft.deliverables ?? '') !== (agent.deliverables ?? '')
    || (draft.color ?? null) !== (agent.color ?? null)
    || JSON.stringify(draft.cardIds ?? []) !== JSON.stringify(agent.cardIds ?? [])
    || JSON.stringify(draft.archiveGrants ?? []) !== JSON.stringify(agent.archiveGrants ?? [])
    || (draft.instructions ?? '') !== (agent.instructions ?? '');
}

function sameTemplateSource(left, right) {
  return left?.templateId === right?.templateId && left?.version === right?.version && left?.digest === right?.digest;
}

export function applyAgentProfileVersionToDraft(draft, version, organizationCatalog, savedTemplateSource) {
  if (!draft?.id || version?.agentId !== draft.id || !version.profile || typeof version.instructions !== 'string') {
    throw new Error('agent-profile-version-invalid');
  }
  const profile = version.profile;
  const positions = new Set((organizationCatalog?.positions ?? []).map((item) => item.id));
  const skills = new Set((organizationCatalog?.skills ?? [])
    .filter((item) => item.catalog?.status !== 'disabled' || (draft.skillIds ?? []).includes(item.id))
    .map((item) => item.id));
  if (profile.positionId && !positions.has(profile.positionId)) throw new Error('agent-profile-version-position-unavailable');
  if (!Array.isArray(profile.skillIds) || profile.skillIds.some((id) => !skills.has(id))) throw new Error('agent-profile-version-skill-unavailable');
  return { ...draft,
    name: profile.name, description: profile.description, deliverables: profile.deliverables,
    color: profile.color, positionId: profile.positionId, skillIds: [...profile.skillIds], instructions: version.instructions,
    ...(profile.templateSource || savedTemplateSource ? { templateSource: profile.templateSource ?? null } : {}),
  };
}

export function eligibleAgentManagers(agentId, agents) {
  const excluded = agentId ? agentBranchIds(agentId, agents) : new Set();
  return agents.filter((agent) => !excluded.has(agent.id));
}

export const AGENT_TEMPLATES = [
  { key: 'project-management', name: '项目管理 Agent', description: '跟踪项目进度与待办，记录阻塞，整理阶段结果并协助验收。' },
  { key: 'archive', name: '协作档案 Agent', description: '整理协作档案，核对资料来源与版本，汇总变更并提交审核。' },
];

export function agentCreationDraft(initial, agents) {
  const name = (initial?.name ?? '').slice(0, 80);
  const duplicate = agents.some((agent) => agent.name === name);
  return { name: duplicate && name ? `${name.slice(0, 73)}（新建）` : name, description: initial?.description ?? '', managerId: DEFAULT_CEO_AGENT_ID, projectName: null, positionId: initial?.positionId ?? null, skillIds: initial?.skillIds ?? [], deliverables: '', color: null, cardIds: [], archiveGrants: [], instructions: '' };
}
