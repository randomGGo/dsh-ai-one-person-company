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

export function completedWorkflowDeliverySummary(workflow) {
  if (!['complete', 'archived'].includes(workflow?.status) || !workflow.handoffId || !Array.isArray(workflow.steps)) return null;
  const accepted = workflow.steps.flatMap((step) => {
    const attempt = currentReviewedDelivery(step);
    const receipt = attempt?.deliveryAcceptance;
    return attempt && receipt?.resultDigest === attempt.resultDigest && typeof receipt.acceptedAt === 'string'
      && Number.isFinite(Date.parse(receipt.acceptedAt)) && Number.isSafeInteger(attempt.attempt) && attempt.attempt > 0
      ? [{ attempt: attempt.attempt, acceptedAt: receipt.acceptedAt }] : [];
  });
  if (!accepted.length) return null;
  const latest = accepted.reduce((current, item) => Date.parse(item.acceptedAt) > Date.parse(current.acceptedAt) ? item : current);
  return { handoffId: workflow.handoffId, acceptedSteps: accepted.length, totalSteps: workflow.steps.length,
    attempt: workflow.steps.length === 1 ? latest.attempt : null, acceptedAt: latest.acceptedAt };
}
