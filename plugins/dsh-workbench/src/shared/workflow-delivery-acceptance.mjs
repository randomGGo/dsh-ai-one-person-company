export function reviewedDeliveryAttempt(step, review) {
  if (step?.status !== 'accepted' || review?.decision !== 'accept' || !Array.isArray(step.attempts)) return null;
  const attempt = step.attempts.at(-1);
  return attempt?.attempt === step.attempt && /^[a-f0-9]{64}$/.test(attempt?.resultDigest ?? '') ? attempt : null;
}

export function pendingWorkflowDeliveryAcceptances(workflow) {
  if (!['active', 'complete'].includes(workflow?.status) || !workflow.handoffId || !Array.isArray(workflow.steps)) return [];
  return workflow.steps.flatMap((step) => {
    const attempt = reviewedDeliveryAttempt(step, step?.review);
    if (!attempt?.result || typeof step.id !== 'string' || typeof step.title !== 'string'
      || attempt.deliveryAcceptance || attempt.review?.decision !== 'accept'
      || JSON.stringify(step.result) !== JSON.stringify(attempt.result)
      || JSON.stringify(step.review) !== JSON.stringify(attempt.review)) return [];
    return [{ handoffId: workflow.handoffId, stepId: step.id, stepTitle: step.title,
      attempt: attempt.attempt, reviewedAt: attempt.review.reviewedAt ?? null }];
  });
}
