const stepPriority = ['rework', 'submitted', 'planned', 'dispatched'];

export function isIdleTaskExecution(execution) {
  return execution?.status === 'pending'
    && !execution.sessionId && !execution.requestId && !execution.promptIntentAt && !execution.queue;
}

export function canShowActiveWorkflowStep(handoff) {
  return handoff?.execution?.status === 'completed' || isIdleTaskExecution(handoff?.execution);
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
      return { handoffId: workflow.handoffId, stepId: step.id, title: step.title, status, attempt, recordedAt };
    }
  }
  return null;
}
