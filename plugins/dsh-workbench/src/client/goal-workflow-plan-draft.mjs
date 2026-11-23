import { goalWorkflowAcceptanceLines, goalWorkflowRoleGuideCriterion, WORKFLOW_SCENARIO_FIELDS, WORKFLOW_SCENARIO_FIELD_LIMIT } from '../shared/goal-workflow-acceptance.mjs';

const MAX_REQUIRED_FILES = 20;
const MAX_REQUIRED_FILE_PATH = 240;

export function emptyGoalWorkflowStepDraft() {
  return { title: '', acceptance: '', executionKind: 'local_text', requiredFilesText: '', scenarioDrafts: {} };
}

export function goalWorkflowStepDraft(step) {
  const scenarioDrafts = Object.fromEntries((step.acceptanceItems ?? []).filter((item) => item.scenario)
    .map(({ criterion, scenario }) => [criterion, scenario]));
  return { title: step.title ?? '', acceptance: step.acceptance ?? '', executionKind: step.executionKind ?? 'local_text',
    requiredFilesText: Array.isArray(step.requiredFiles) ? step.requiredFiles.join('\n') : '',
    scenarioDrafts, scenariosEnabled: Object.keys(scenarioDrafts).length > 0 };
}

export function goalWorkflowDraftScenario(step, criterion) {
  return Object.hasOwn(step.scenarioDrafts, criterion) ? step.scenarioDrafts[criterion] : {};
}

export function goalWorkflowScenarioComplete(scenario) {
  return WORKFLOW_SCENARIO_FIELDS.every((field) => {
    const length = scenario[field]?.trim().length ?? 0;
    return length > 0 && length <= WORKFLOW_SCENARIO_FIELD_LIMIT;
  });
}

export function goalWorkflowDraftScenariosValid(step) {
  if (!step.scenariosEnabled) return true;
  const lines = goalWorkflowAcceptanceLines(step.acceptance);
  return lines.length > 0 && new Set(lines).size === lines.length
    && lines.every((criterion) => goalWorkflowScenarioComplete(goalWorkflowDraftScenario(step, criterion)));
}

export function goalWorkflowDraftRequiredFiles(step) {
  return (typeof step.requiredFilesText === 'string' ? step.requiredFilesText : '')
    .split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
}

export function updateGoalWorkflowDraftAcceptance(step, acceptance) {
  const lines = goalWorkflowAcceptanceLines(acceptance);
  const acceptanceRoleGuides = (step.acceptanceRoleGuides ?? []).filter(({ criterion }) =>
    lines.filter(line => line === criterion).length === 1);
  return { ...step, acceptance, acceptanceRoleGuides };
}

export function goalWorkflowDraftWithRoleGuide(step, guide) {
  const criterion = goalWorkflowRoleGuideCriterion(guide);
  const lines = goalWorkflowAcceptanceLines(step.acceptance);
  const acceptance = [step.acceptance.trim(), criterion].filter(Boolean).join('\n');
  if (lines.includes(criterion) || lines.length >= 20 || `分步：${step.title.trim()}。验收：${acceptance}`.length > 500) return step;
  if (!guide.roleKey) return { ...step, acceptance };
  return { ...step, acceptance, acceptanceRoleGuides: [...(step.acceptanceRoleGuides ?? []),
    { criterion, roleKey: guide.roleKey, version: guide.version }] };
}

export function goalWorkflowPlanInput(steps) {
  return steps.map((step) => {
    const requiredFiles = goalWorkflowDraftRequiredFiles(step);
    const { acceptanceRoleGuides } = updateGoalWorkflowDraftAcceptance(step, step.acceptance);
    const acceptanceScenarios = step.scenariosEnabled ? goalWorkflowAcceptanceLines(step.acceptance).map((criterion) => {
      const scenario = goalWorkflowDraftScenario(step, criterion);
      return { criterion, ...Object.fromEntries(WORKFLOW_SCENARIO_FIELDS.map((field) => [field, scenario[field]?.trim() ?? ''])) };
    }) : null;
    return { title: step.title.trim(), acceptance: step.acceptance.trim(), executionKind: step.executionKind ?? 'local_text',
      ...(requiredFiles.length ? { requiredFiles } : {}), ...(acceptanceScenarios ? { acceptanceScenarios } : {}),
      ...(acceptanceRoleGuides.length ? { acceptanceRoleGuides } : {}) };
  });
}

export function goalWorkflowDraftRequiredFilesValid(steps) {
  return steps.every((step) => {
    const requiredFiles = goalWorkflowDraftRequiredFiles(step);
    return requiredFiles.length <= MAX_REQUIRED_FILES && requiredFiles.every((item) => item.length <= MAX_REQUIRED_FILE_PATH);
  });
}

export function goalWorkflowStepValidation(step) {
  const title = step.title.trim();
  const acceptance = step.acceptance.trim();
  const requiredFiles = goalWorkflowDraftRequiredFiles(step);
  const childGoalLength = `分步：${title}。验收：${acceptance}`.length;
  const overlongFile = requiredFiles.find((item) => item.length > MAX_REQUIRED_FILE_PATH);
  return {
    title: title ? '' : '请填写任务标题。',
    acceptance: acceptance ? '' : '请填写验收标准。',
    acceptanceCount: goalWorkflowAcceptanceLines(acceptance).length > 20 ? '验收标准最多 20 项，请合并或删除多余条目。' : '',
    childGoalLength: childGoalLength > 500 ? `标题与验收标准合计 ${childGoalLength} 字，超过子任务目标 500 字上限；请缩短验收标准或标题。` : '',
    requiredFiles: requiredFiles.length > MAX_REQUIRED_FILES
      ? `当前有 ${requiredFiles.length} 个文件路径，最多 20 个；请删除多余行。`
      : overlongFile ? `路径“${overlongFile}”有 ${overlongFile.length} 字，最多 240 字；请缩短此行。` : '',
    scenarios: goalWorkflowDraftScenariosValid(step) ? '' : '逐项验收场景未填齐或有重复验收标准，请补全本步骤的场景字段。',
  };
}
