import { createHash } from 'node:crypto';

export function goalWorkflowPlan(workflow) {
  if (!workflow || !Array.isArray(workflow.steps)) return null;
  return workflow.steps.map((step) => {
    const scenarios = step.acceptanceItems?.filter((item) => item.scenario)
      .map(({ id, criterion, scenario }) => ({ id, criterion, scenario }));
    const roleGuides = step.acceptanceItems?.filter((item) => item.roleGuide)
      .map(({ id, criterion, roleGuide }) => ({ id, criterion, roleGuide }));
    return { id: step.id, title: step.title, acceptance: step.acceptance,
      executionKind: step.executionKind ?? 'local_text', ...(step.requiredFiles ? { requiredFiles: step.requiredFiles } : {}),
      ...(scenarios?.length ? { scenarios } : {}), ...(roleGuides?.length ? { roleGuides } : {}) };
  });
}

export function goalWorkflowPlanDigest(workflow) {
  const plan = goalWorkflowPlan(workflow);
  return plan ? createHash('sha256').update(JSON.stringify(plan), 'utf8').digest('hex') : null;
}

export function goalWorkflowAgentContextDigest(agent) {
  if (!agent || typeof agent.id !== 'string') return null;
  const context = { id: agent.id, name: agent.name ?? '', description: agent.description ?? '',
    projectName: agent.projectName ?? null, roleLabel: agent.roleLabel ?? null,
    position: agent.position ?? null, skills: Array.isArray(agent.skills) ? agent.skills : [] };
  return createHash('sha256').update(JSON.stringify(context), 'utf8').digest('hex');
}
