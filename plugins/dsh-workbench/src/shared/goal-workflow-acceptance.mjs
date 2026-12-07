export const WORKFLOW_SCENARIO_FIELDS = Object.freeze(['input', 'action', 'expected']);
export const WORKFLOW_SCENARIO_FIELD_LIMIT = 300;
export const GOAL_WORKFLOW_MAX_STEPS = 12;
export const GOAL_WORKFLOW_CHILD_GOAL_LIMIT = 500;
export const GOAL_WORKFLOW_RESULT_SUMMARY_LIMIT = 4000;
export const GOAL_WORKFLOW_REVIEW_NOTE_LIMIT = 1000;
export const GOAL_WORKFLOW_REVIEW_EVIDENCE_LIMIT = 2000;

export function handoffResultSummaryLimit(snapshot) {
  return snapshot?.purpose !== 'query' && snapshot?.workflowContext?.version === 1
    ? GOAL_WORKFLOW_RESULT_SUMMARY_LIMIT : 2000;
}

export function goalWorkflowTaskGoal({ title, acceptance }, role = 'executor') {
  const prefix = role === 'reviewer' ? `独立复核：${title}。` : `分步：${title}。验收：`;
  const goal = prefix + acceptance;
  return goal.length <= GOAL_WORKFLOW_CHILD_GOAL_LIMIT ? goal : prefix + '请逐项按当前工作流保存的完整验收条件处理。';
}

export function goalWorkflowAcceptanceLines(acceptance) {
  return acceptance.split(/\r?\n/u).map((criterion) => criterion.trim()).filter(Boolean);
}

export function goalWorkflowRoleGuideCriterion(guide) {
  return `${guide.roleLabel}职责 v${guide.version} · ${guide.review}`;
}
