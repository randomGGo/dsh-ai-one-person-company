import { GOAL_WORKFLOW_MAX_STEPS, goalWorkflowAcceptanceLines } from './goal-workflow-acceptance.mjs';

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

export const CEO_BUSINESS_CLARIFICATION = {
  ambiguous: '目标匹配多张业务卡片',
  conflict: '拟案归属与原目标冲突',
};

export function ceoBusinessChoiceNames(cards) {
  return cards.map(card => [card.projectName, card.title].find(name => name
    && !cards.some(other => other.id !== card.id && (other.title === name || other.projectName === name)))).filter(Boolean);
}
export function canRetryCeoBusiness(state) {
  return state?.status === 'question' && state.scope?.automated && !state.scope.businessRetry && !state.scope.budgetRetry
    && !state.proposal?.decision && Object.values(CEO_BUSINESS_CLARIFICATION).includes(state.proposal?.reason)
    && (state.proposal.reason !== CEO_BUSINESS_CLARIFICATION.ambiguous || ceoBusinessChoiceNames(state.scope.cards).length > 0);
}
export function ceoGoalRequiresSeparateSteps(goal) {
  const separateSession = /(?:另开|另起|换(?:到)?(?:一个)?|(?:在|使用)(?:一个)?(?:新(?:的)?|另一个|不同(?:的)?))\s*(?:DSH\s*)?会话/iu;
  const approvedPredecessor = /(?:复核|验收)(?:通过|合格)后[，,\s]*(?:再[\s：:]*)?(?:第[二三四五六2-6]步|下一步)/u;
  return approvedPredecessor.test(goal) || goal.split(/[，,。！？；;\n]/u).some(clause =>
    !/^(?:请\s*)?(?:无需|不用|不必|不要|禁止|不需要)/u.test(clause.trim()) && separateSession.test(clause));
}
export function normalizeCeoGoalPlan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('ceo-plan-invalid');
  const reason = text(input.reason, 240);
  if (input.kind === 'clarification') {
    const items = (value, maximum, normalize) => {
      if (!Array.isArray(value) || !value.length || value.length > maximum) throw new Error('ceo-plan-invalid');
      return value.map(normalize);
    };
    const terms = items(input.terms, 12, item => ({
      term: text(item?.term, 80), meaning: text(item?.meaning, 240), whenToUse: text(item?.whenToUse, 240),
    }));
    const approaches = items(input.approaches, 6, item => ({
      name: text(item?.name, 100), description: text(item?.description, 400), tradeoff: text(item?.tradeoff, 240),
    }));
    if (!Array.isArray(input.omissions) || input.omissions.length > 8) throw new Error('ceo-plan-invalid');
    const omissions = input.omissions.map(item => text(item, 240));
    const uncertainties = Array.isArray(input.uncertainties) && input.uncertainties.length <= 6
      ? input.uncertainties.map(item => ({ question: text(item?.question, 240), basis: text(item?.basis, 240) }))
      : (() => { throw new Error('ceo-plan-invalid'); })();
    if (!Array.isArray(input.sources) || input.sources.length > 8) throw new Error('ceo-plan-invalid');
    const sources = input.sources.map(item => ({
      title: text(item?.title, 160), publisher: text(item?.publisher, 120), url: text(item?.url, 500),
      supports: text(item?.supports, 240),
    }));
    const recommendation = {
      approach: text(input.recommendation?.approach, 100), why: text(input.recommendation?.why, 400),
    };
    const rewrite = {
      goal: text(input.rewrite?.goal, 500), deliverables: items(input.rewrite?.deliverables, 8, item => text(item, 240)),
      acceptance: items(input.rewrite?.acceptance, 8, item => text(item, 240)),
      constraints: Array.isArray(input.rewrite?.constraints) && input.rewrite.constraints.length <= 8
        ? input.rewrite.constraints.map(item => text(item, 240))
        : (() => { throw new Error('ceo-plan-invalid'); })(),
    };
    return { kind: 'clarification', reason, terms, approaches, omissions, uncertainties, sources, recommendation, rewrite };
  }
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
  try {
    const result = JSON.parse(summary);
    const plan = normalizeCeoGoalPlan(result);
    return result.businessConflict === true && plan.kind === 'question' && plan.reason === CEO_BUSINESS_CLARIFICATION.conflict
      ? { ...plan, businessConflict: true } : plan;
  }
  catch { return null; }
}

export function requestsCeoClarification(goal) {
  return /先帮我弄清楚[\s，,、]*再做/u.test(goal);
}
