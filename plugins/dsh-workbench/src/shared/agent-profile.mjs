const OPERATIONS = new Set(['read', 'create', 'update', 'delete']);

export function validAgentTemplateSource(value) {
  return value && Object.keys(value).length === 3
    && typeof value.templateId === 'string' && value.templateId.length <= 80
    && /^(builtin|local):[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.templateId)
    && Number.isSafeInteger(value.version) && value.version >= 1 && value.version <= 1000000
    && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest);
}

export function normalizeAgentProfile(input = {}, existing = {}) {
  const merged = { ...existing, ...input };
  const name = typeof merged.name === 'string' ? merged.name.trim() : '';
  const description = typeof merged.description === 'string' ? merged.description : '';
  if (!name || name.length > 80) throw new Error('invalid-agent-name');
  if (description.length > 600) throw new Error('invalid-agent-description');
  const projectName = typeof merged.projectName === 'string' && merged.projectName.trim() ? merged.projectName.trim() : null;
  const deliverables = typeof merged.deliverables === 'string' ? merged.deliverables.slice(0, 2000) : '';
  const color = typeof merged.color === 'string' && /^#[0-9a-f]{6}$/i.test(merged.color) ? merged.color : null;
  const cardIds = [...new Set(Array.isArray(merged.cardIds) ? merged.cardIds.filter((id) => typeof id === 'string' && id.length <= 120) : [])];
  const archiveGrants = Array.isArray(merged.archiveGrants) ? merged.archiveGrants.flatMap((grant) => {
    if (!grant || typeof grant.path !== 'string') return [];
    const rawPath = grant.path.trim();
    if (!rawPath) return [];
    if (/^[\\/]/.test(rawPath) || /^[A-Za-z]:/.test(rawPath)) throw new Error('invalid-agent-archive-path');
    const path = rawPath.replaceAll('\\', '/').replace(/\/+$/g, '');
    const segments = path.split('/');
    if (segments.some((part) => !part || part === '.' || part === '..' || part.startsWith('.') || /[. ]$/.test(part)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) || part.includes(':'))
      || segments[0] === '99-杂项归档') throw new Error('invalid-agent-archive-path');
    const operations = [...new Set((Array.isArray(grant.operations) ? grant.operations : []).filter((item) => OPERATIONS.has(item)))];
    const archiveBindingId = typeof grant.archiveBindingId === 'string' ? grant.archiveBindingId : null;
    return operations.length ? [{ path, archiveBindingId, operations }] : [];
  }) : [];
  const instructions = typeof merged.instructions === 'string' ? merged.instructions.slice(0, 20000) : '';
  return { name, description, managerId: merged.managerId || null, projectName, deliverables, color, cardIds, archiveGrants, instructions };
}

export function agentInstructionsRelativePath(agentId) {
  if (typeof agentId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(agentId)) throw new Error('invalid-agent-id');
  return `agent-profiles/${agentId}.md`;
}
