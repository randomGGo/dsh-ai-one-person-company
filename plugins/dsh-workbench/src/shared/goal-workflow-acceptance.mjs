export const WORKFLOW_SCENARIO_FIELDS = Object.freeze(['input', 'action', 'expected']);
export const WORKFLOW_SCENARIO_FIELD_LIMIT = 300;

export function goalWorkflowAcceptanceLines(acceptance) {
  return acceptance.split(/\r?\n/u).map((criterion) => criterion.trim()).filter(Boolean);
}

export function goalWorkflowRoleGuideCriterion(guide) {
  return `${guide.roleLabel}职责 v${guide.version} · ${guide.review}`;
}
