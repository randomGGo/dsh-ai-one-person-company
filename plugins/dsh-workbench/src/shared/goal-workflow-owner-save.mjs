export function goalWorkflowOwnerSaveBinding(step) {
  const attempt = step.attempts?.at(-1);
  return {
    attempt: step.attempt,
    childHandoffId: step.childHandoffId ?? null,
    resultDigest: attempt?.resultDigest ?? null,
    reviewedAt: attempt?.review?.reviewedAt ?? null,
    reviewSaveId: attempt?.review?.ownerSaveId ?? null,
  };
}

export function goalWorkflowOwnerSaveMatches(step, binding) {
  return !!step && Object.entries(goalWorkflowOwnerSaveBinding(step))
    .every(([key, value]) => Object.hasOwn(binding ?? {}, key) && binding[key] === value);
}
