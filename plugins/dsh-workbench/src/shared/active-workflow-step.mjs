const stepPriority = ['rework', 'submitted', 'planned', 'dispatched'];
const taskExecutionStatuses = new Set(['pending', 'queued', 'queued_paused', 'starting', 'running', 'completed', 'failed', 'interrupted', 'cancelled']);

export function isIdleTaskExecution(execution) {
  return execution?.status === 'pending'
    && !execution.sessionId && !execution.requestId && !execution.promptIntentAt && !execution.queue;
}

export const MANUAL_DELIVERY_STATUS = 'manual_delivery';
export const MANUAL_DELIVERY_LABEL = '本轮已由手工成果交付';

export function projectManualDeliveryStatus(handoff) {
  return isIdleTaskExecution(handoff.execution) && !handoff.execution.slotPark
    ? { ...handoff, execution: { ...handoff.execution, status: MANUAL_DELIVERY_STATUS } }
    : handoff;
}

export function workflowRootBinding({ id, goal, cardId, agentId, snapshot }) {
  return { handoffId: id, goal, cardId, agentId, snapshot };
}

export function canShowActiveWorkflowStep(handoff) {
  return handoff?.execution?.status === 'completed' || isIdleTaskExecution(handoff?.execution);
}

export function workflowExecutionProgress(step, root, child) {
  if (step?.status !== 'dispatched' || !root?.cardId || !child || child.cardId !== root.cardId
    || child.id !== step.childHandoffId || !step.assigneeId || child.agentId !== step.assigneeId) return null;
  const attempt = Array.isArray(step.attempts) ? step.attempts.at(-1) : null;
  if (!Number.isSafeInteger(step.attempt) || step.attempt < 1 || attempt?.attempt !== step.attempt
    || attempt.childHandoffId !== child.id || attempt.assigneeId !== child.agentId) return null;
  const execution = child.execution;
  if (!taskExecutionStatuses.has(execution?.status) || execution.slotPark?.status === 'parked'
    || execution.slotParkStatus === 'parked-awaiting-governance') return null;
  return { assigneeId: child.agentId, status: execution.status };
}

export function workflowReviewProgress(step, assignment = step?.reviewAssignment) {
  if (step?.status !== 'submitted' || !step.result || !assignment || assignment.attempt !== step.attempt) return null;
  const attempt = Array.isArray(step.attempts) ? step.attempts.at(-1) : null;
  if (!Number.isSafeInteger(step.attempt) || step.attempt < 1 || attempt?.attempt !== step.attempt
    || !/^[a-f0-9]{64}$/.test(attempt.resultDigest ?? '') || assignment.resultDigest !== attempt.resultDigest) return null;
  const { reviewerAgentId, reviewRound, status } = assignment;
  if (typeof assignment.handoffId !== 'string' || !assignment.handoffId || typeof reviewerAgentId !== 'string'
    || !reviewerAgentId || reviewerAgentId === step.assigneeId || !Number.isSafeInteger(reviewRound)
    || reviewRound < 1 || !taskExecutionStatuses.has(status)) return null;
  return { reviewerAgentId, reviewRound, status };
}

export function workflowReturnedReviewHandoffId(step, root, reviewer) {
  if (step?.status !== 'rework' || step.review?.reviewedBy?.source !== 'agent' || step.review.attempt !== step.attempt) return null;
  const receipt = step.review.reviewTask;
  if (!root?.cardId || !receipt?.handoffId || reviewer?.id !== receipt.handoffId || reviewer.cardId !== root.cardId
    || reviewer.execution?.status !== 'completed' || reviewer.agentId !== receipt.reviewerAgentId || reviewer.agentId === step.assigneeId
    || !receipt.sessionId || reviewer.execution.sessionId !== receipt.sessionId
    || !receipt.requestId || reviewer.execution.requestId !== receipt.requestId) return null;
  return reviewer.id;
}

export function activeWorkflowStep(workflow, updatedAt) {
  if (workflow?.status !== 'active' || !workflow.handoffId || !Array.isArray(workflow.steps)) return null;
  for (const status of stepPriority) {
    const step = workflow.steps.find(item => item?.status === status && typeof item.id === 'string'
      && item.id && typeof item.title === 'string' && item.title.trim());
    if (step) {
      const attempt = Number.isSafeInteger(step.attempt) && step.attempt > 0 ? step.attempt : null;
      const recordedAt = [updatedAt, step.review?.reviewedAt, step.result?.submittedAt]
        .find(value => typeof value === 'string' && Number.isFinite(Date.parse(value))) ?? null;
      const reviewProgress = workflowReviewProgress(step);
      return { handoffId: workflow.handoffId, stepId: step.id, title: step.title, status, attempt, recordedAt,
        ...(reviewProgress && { reviewProgress }) };
    }
  }
  return null;
}
