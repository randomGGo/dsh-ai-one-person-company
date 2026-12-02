import { GOAL_WORKFLOW_CHILD_GOAL_LIMIT, GOAL_WORKFLOW_MAX_STEPS, goalWorkflowAcceptanceLines } from './goal-workflow-acceptance.mjs';

export const CEO_DECISION_LABELS = Object.freeze({
  direction: '方向变更',
  permanent_staffing: '新增长期岗位',
  budget: '追加投入',
  data_access: '扩大资料范围',
});

function text(value, maximum) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maximum) throw new Error('ceo-plan-invalid');
  return value.trim();
}

export function normalizeCeoGoalPlan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('ceo-plan-invalid');
  const reason = text(input.reason, 240);
  if (input.kind === 'question') {
    const question = { kind: 'question', reason, question: text(input.question, 240) };
    const decision = input.decision;
    if (decision == null) return question;
    if (typeof decision !== 'object' || Array.isArray(decision)
      || !Object.hasOwn(CEO_DECISION_LABELS, decision.category)) throw new Error('ceo-plan-invalid');
    return { ...question, decision: { category: decision.category,
      recommendation: text(decision.recommendation, 240), impact: text(decision.impact, 240) } };
  }
  if (!['existing', 'new'].includes(input.kind) || !Array.isArray(input.steps) || !input.steps.length
    || input.steps.length > GOAL_WORKFLOW_MAX_STEPS) throw new Error('ceo-plan-invalid');
  const steps = input.steps.map(step => {
    const title = text(step?.title, 200);
    const acceptance = text(step?.acceptance, 1000);
    const executionKind = step?.executionKind ?? 'local_text';
    const files = step.requiredFiles;
    if (!['local_text', 'file_write'].includes(executionKind)
      || `分步：${title}。验收：${acceptance}`.length > GOAL_WORKFLOW_CHILD_GOAL_LIMIT
      || goalWorkflowAcceptanceLines(acceptance).length > 20
      || files !== undefined && (!Array.isArray(files) || files.length > 20)
      || (executionKind === 'file_write') !== Boolean(files?.length)) {
      throw new Error('ceo-plan-invalid');
    }
    return { title, acceptance, executionKind,
      ...(files?.length ? { requiredFiles: files.map(file => text(file, 240)) } : {}) };
  });
  const ownerId = input.ownerId == null || input.ownerId === '' ? null : text(input.ownerId, 80);
  return { kind: input.kind, reason, ownerId, steps,
    ...(input.kind === 'existing' ? { cardId: text(input.cardId, 80) }
      : { title: text(input.title, 120), projectName: input.projectName?.trim() ? text(input.projectName, 120) : null }),
    ...(input.missingRole?.trim() ? { missingRole: text(input.missingRole, 80) } : {}) };
}

export function parseCeoGoalPlan(summary) {
  try { return normalizeCeoGoalPlan(JSON.parse(summary)); }
  catch { return null; }
}
