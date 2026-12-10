export function reviewedDeliveryAttempt(step, review) {
  if (step?.status !== 'accepted' || review?.decision !== 'accept' || !Array.isArray(step.attempts)) return null;
  const attempt = step.attempts.at(-1);
  return attempt?.attempt === step.attempt && /^[a-f0-9]{64}$/.test(attempt?.resultDigest ?? '') ? attempt : null;
}

function currentReviewedDelivery(step) {
  const attempt = reviewedDeliveryAttempt(step, step?.review);
  return attempt?.result && attempt.review?.decision === 'accept'
    && JSON.stringify(step.result) === JSON.stringify(attempt.result)
    && JSON.stringify(step.review) === JSON.stringify(attempt.review) ? attempt : null;
}

export function pendingWorkflowDeliveryAcceptances(workflow) {
  if (!['active', 'complete'].includes(workflow?.status) || !workflow.handoffId || !Array.isArray(workflow.steps)) return [];
  return workflow.steps.flatMap((step) => {
    const attempt = currentReviewedDelivery(step);
    if (!attempt || typeof step.id !== 'string' || typeof step.title !== 'string'
      || attempt.deliveryAcceptance) return [];
    return [{ handoffId: workflow.handoffId, stepId: step.id, stepTitle: step.title,
      attempt: attempt.attempt, reviewedAt: attempt.review.reviewedAt ?? null }];
  });
}

export function returnableWorkflowDeliverySteps(workflow, stepId) {
  if (workflow?.status !== 'complete' || !workflow.handoffId || !Array.isArray(workflow.steps)) return [];
  const index = workflow.steps.findIndex((step) => step?.id === stepId);
  if (index < 0) return [];
  const current = workflow.steps[index];
  const currentAttempt = currentReviewedDelivery(current);
  if (!currentAttempt || currentAttempt.status !== 'accepted' || currentAttempt.review?.reviewedBy?.source !== 'agent'
    || currentAttempt.deliveryAcceptance || currentAttempt.result.submittedBy?.source !== 'workflow-continuation') return [];
  const affected = workflow.steps.slice(index);
  if (affected.some((step) => {
    const attempt = currentReviewedDelivery(step);
    return !attempt || attempt.status !== 'accepted' || attempt.review?.reviewedBy?.source !== 'agent'
      || attempt.deliveryAcceptance || attempt.result.submittedBy?.source !== 'workflow-continuation'
      || (step.executionKind !== undefined && step.executionKind !== 'local_text')
      || step.requiredFiles?.length || attempt.result.recoveredFiles
      || step.review.fileDelivery || attempt.review.fileDelivery;
  }) || workflow.steps.some((step) => (step.executionKind !== undefined && step.executionKind !== 'local_text')
    || step.requiredFiles?.length || step.attempts?.some((item) => item.executionKind && item.executionKind !== 'local_text'
      || item.result?.recoveredFiles || item.result && item.result.submittedBy?.source !== 'workflow-continuation'
      || item.review?.fileDelivery))) return [];
  return affected;
}

export function acceptedWorkflowStepReceipt(step) {
  const attempt = currentReviewedDelivery(step);
  const receipt = attempt?.deliveryAcceptance;
  return attempt && receipt?.resultDigest === attempt.resultDigest && typeof receipt.acceptedAt === 'string'
    && Number.isFinite(Date.parse(receipt.acceptedAt)) && Number.isSafeInteger(attempt.attempt) && attempt.attempt > 0
    ? { stepId: step.id, attempt: attempt.attempt, acceptedAt: receipt.acceptedAt } : null;
}

function acceptedDeliveryReceipts(workflow) {
  if (!['complete', 'archived'].includes(workflow?.status) || !workflow.handoffId || !Array.isArray(workflow.steps)) return [];
  return workflow.steps.map(acceptedWorkflowStepReceipt).filter(Boolean);
}

function mostRecentReceipt(receipts) {
  return receipts.reduce((latest, item) => !latest || Date.parse(item.acceptedAt) > Date.parse(latest.acceptedAt) ? item : latest, null);
}

export function latestAcceptedWorkflowDelivery(workflow) {
  return mostRecentReceipt(acceptedDeliveryReceipts(workflow));
}

export function completedWorkflowDeliverySummary(workflow) {
  const accepted = acceptedDeliveryReceipts(workflow);
  if (!accepted.length) return null;
  const latest = mostRecentReceipt(accepted);
  return { handoffId: workflow.handoffId, acceptedSteps: accepted.length, totalSteps: workflow.steps.length,
    attempt: workflow.steps.length === 1 ? latest.attempt : null, acceptedAt: latest.acceptedAt };
}
