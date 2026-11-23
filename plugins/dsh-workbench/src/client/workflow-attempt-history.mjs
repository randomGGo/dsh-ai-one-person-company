/** Trust only the exact read-back parent workflow and stage's explicit attempt ledger. */
export function workflowAttemptHistory(workflow, handoffId, stepId, selectedNumber) {
  if (!handoffId || !stepId || workflow?.handoffId !== handoffId || !Array.isArray(workflow.steps)) return null;
  const steps = workflow.steps.filter(step => step?.id === stepId);
  if (steps.length !== 1) return null;
  const step = steps[0];
  if (!Array.isArray(step.attempts) || step.attempts.length < 2) return null;
  const attempts = [...step.attempts];
  if (attempts.some(entry => !Number.isSafeInteger(entry?.attempt) || entry.attempt < 1)
    || new Set(attempts.map(entry => entry.attempt)).size !== attempts.length) return null;
  attempts.sort((a, b) => b.attempt - a.attempt);
  if (attempts[0].attempt !== step.attempt) return null;
  return { attempts, current: attempts[0], selected: attempts.find(entry => entry.attempt === selectedNumber) ?? attempts[0] };
}
