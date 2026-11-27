// Shared by local file previews and the Host template registry. Names are references,
// not downloadable dependencies; only one exact local match can be selected.
export const MAX_AGENT_SKILLS = 12;

export function inspectAgentPresetSkills(names, skills = []) {
  return names.map((name) => {
    const matches = skills.filter((skill) => skill.name === name);
    if (matches.length === 1) return matches[0].catalog?.status === 'disabled'
      ? { name, status: 'disabled' } : { name, status: 'matched', skillId: matches[0].id };
    return { name, status: matches.length ? 'ambiguous' : 'missing' };
  });
}

export function resolveAgentPresetSkills(names, skills = [], { allowManualSelection = false } = {}) {
  const references = inspectAgentPresetSkills(names, skills);
  const skillIds = references.filter(reference => reference.status === 'matched').map(reference => reference.skillId);
  if (skillIds.length > MAX_AGENT_SKILLS) {
    if (allowManualSelection) return { skillIds: [], unresolvedSkills: [...names], requiresSkillSelection: true };
    throw new Error(`匹配到的技能超过 ${MAX_AGENT_SKILLS} 项，请先精简配置包。`);
  }
  const unresolvedSkills = references.filter(reference => reference.status !== 'matched').map(reference => reference.name);
  return { skillIds, unresolvedSkills };
}
