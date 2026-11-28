export function hasReviewableTaskResult(handoff) {
  const execution = handoff?.execution;
  return handoff?.snapshot?.purpose !== 'query' && execution?.status === 'completed' && Boolean(execution.sessionId
    && typeof execution.result?.summary === 'string' && execution.result.summary.trim());
}

export function currentWorkflowReview(step) {
  const review = step.review;
  if (!review?.checks?.length) return review;
  const resultDigest = step.attempts?.at(-1)?.resultDigest;
  return resultDigest && review.resultDigest === resultDigest && review.attempt === step.attempt ? review : null;
}

export function matchingWorkflowReviewAssignment(workflow, input) {
  if (!Number.isSafeInteger(input.attempt) || !/^[a-f0-9]{64}$/.test(input.resultDigest ?? '')
    || workflow?.handoffId !== input.handoffId || !Array.isArray(workflow.steps)) return null;
  const step = workflow.steps.find((entry) => entry.id === input.stepId);
  const attempt = step?.attempts?.at(-1);
  const assignment = step?.reviewAssignment;
  return step?.attempt === input.attempt && attempt?.attempt === input.attempt && attempt?.resultDigest === input.resultDigest
    && assignment?.attempt === input.attempt && assignment.resultDigest === input.resultDigest
    && assignment.reviewerAgentId === input.reviewerAgentId && assignment.reviewRound === 1
    && typeof assignment.handoffId === 'string' && assignment.handoffId && assignment.status !== 'missing'
    && (workflow.reviewHandoffId == null || workflow.reviewHandoffId === assignment.handoffId) ? assignment : null;
}

export function workflowDispatchStep(workflow, { handoffId, stepId, attempt }) {
  if (workflow?.handoffId !== handoffId || !Array.isArray(workflow.steps) || !Number.isSafeInteger(attempt)) return null;
  const step = workflow.steps.find(entry => entry.id === stepId);
  return Number.isSafeInteger(step?.attempt) && step.attempt >= attempt ? step : null;
}

export function matchingWorkflowDispatch(step, { attempt, agentId }) {
  const dispatched = step?.attempts?.at(-1);
  return step?.attempt === attempt + 1 && dispatched?.attempt === step.attempt && step.assigneeId === agentId
    && dispatched.assigneeId === agentId && typeof step.childHandoffId === 'string' && step.childHandoffId
    && dispatched.childHandoffId === step.childHandoffId ? dispatched : null;
}

export function deliveryAcceptanceId(stepId) {
  return `workflow-delivery-acceptance-${stepId}`;
}

export function buildTaskReviewEvidenceDraft(handoff, workspaceRevision = null) {
  const execution = handoff?.execution ?? {};
  return [
    '验收证据草稿（待填写，不代表已通过）',
    `目标：${handoff?.goal || '未提供，请补充当前目标'}`,
    `任务：${handoff?.id || '未提供'}`,
    `Session：${execution.sessionId || '未提供'}`,
    `请求：${execution.requestId || '未提供'}`,
    `工作区绑定修订：${workspaceRevision ?? '未读取'}`,
    '',
    '实际改动与归属：[填写本次差异，区分预存改动]',
    '逐项检查：[填写场景、预期和实际结果]',
    '文件版本与证据：[填写提交号或 SHA-256 指纹、可复查的记录位置]',
    '静态审阅：[填写阅读文件或差异所得的证据]',
    '实际运行：[填写实际操作与结果；尚未运行时标为待核验]',
    '失败与返修：[填写失败、修复及同一目标的复验；没有则写无]',
    '未知与未接受项：[填写尚缺的证明，不用合成检查替代真实体验]',
    '结论与下一步：[按证据填写，不把任务结束当作业务完成]',
    '',
    '此草稿随当前任务生成；目标、结果、请求或工作区改变后须重新核对。',
    '复用未变化的有效证据，按差异与风险选择检查；不要求每次全套测试或多轮审阅。',
  ].join('\n');
}
