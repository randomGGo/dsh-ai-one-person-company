export const PANEL_ID = 'dsh-workbench';
export const HANDOFF_STATUS = 'pending_execution_adapter';
export const MAX_CEO_PATROL_GRANT_DAYS = 30;

export function normalizeCardLink(cardId, relatedCardId) {
  const left = Array.from(cardId, (value) => value.codePointAt(0));
  const right = Array.from(relatedCardId, (value) => value.codePointAt(0));
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? [cardId, relatedCardId] : [relatedCardId, cardId];
  }
  return left.length <= right.length ? [cardId, relatedCardId] : [relatedCardId, cardId];
}

export function isValidMetricValue(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

export function handoffSignature(input) {
  const signature = [input.goal.trim(), input.cardId, input.agentId];
  if (input.query === true) return JSON.stringify([...signature, { purpose: 'query' }]);
  return JSON.stringify(input.intent === undefined ? signature : [...signature, { intent: input.intent }]);
}
