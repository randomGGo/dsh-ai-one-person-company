import { nativeObservedOutputRate } from '../shared/task-telemetry.mjs';

const TASK_STATUSES = new Set([
  'pending', 'queued', 'queued_paused', 'starting', 'running', 'interrupted', 'completed', 'failed', 'cancelled',
]);
const FINAL_STATUSES = new Set(['interrupted', 'completed', 'failed', 'cancelled']);
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function timestamp(value) {
  return typeof value === 'string' && TIMESTAMP_PATTERN.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
}

function displayText(value, maxLength) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (/[\\/]/.test(text) || /^[A-Za-z]:/.test(text)) return null;
  return text.slice(0, maxLength);
}

function currentTelemetry(execution) {
  const telemetry = execution?.telemetry;
  if (!telemetry || typeof telemetry !== 'object' || Array.isArray(telemetry)
    || typeof execution.sessionId !== 'string' || !execution.sessionId
    || typeof execution.requestId !== 'string' || !execution.requestId
    || telemetry.sessionId !== execution.sessionId || telemetry.requestId !== execution.requestId) return null;
  return telemetry;
}

function trustedUsage(telemetry) {
  const native = telemetry?.nativeModelUsage;
  if (native?.version === 1 && native.source === 'dsh-native-llm-stream'
    && native.scope === 'current-execution-recorded-native-dispatches') {
    if (!['partial', 'complete'].includes(native.status)
      || !Number.isSafeInteger(native.attemptCount) || native.attemptCount < 1
      || !Number.isSafeInteger(native.knownAttemptCount) || native.knownAttemptCount < 1
      || native.knownAttemptCount > native.attemptCount
      || (native.status === 'complete' && native.knownAttemptCount !== native.attemptCount)) return null;
    const usage = native.usage;
    if (!usage || ['inputTokens', 'outputTokens'].some((key) => !Number.isSafeInteger(usage[key]) || usage[key] < 0)
      || (usage.totalTokens !== undefined && (!Number.isSafeInteger(usage.totalTokens) || usage.totalTokens < 0))) return null;
    const outputRate = nativeObservedOutputRate(native);
    return {
      source: native.source, scope: native.scope, status: native.status,
      attemptCount: native.attemptCount, knownAttemptCount: native.knownAttemptCount,
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
      ...(outputRate ? { outputRate } : {}),
    };
  }
  if (native != null) return null;
  const usage = telemetry?.tokenUsage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)
    || Object.keys(usage).length !== 4
    || Object.keys(usage).some((key) => !['source', 'inputTokens', 'outputTokens', 'totalTokens'].includes(key))
    || usage.source !== 'openai-compatible-local'
    || ['inputTokens', 'outputTokens', 'totalTokens'].some((key) => !Number.isSafeInteger(usage[key]) || usage[key] < 0)) return null;
  return {
    source: usage.source,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
}

function taskStatus(execution) {
  return TASK_STATUSES.has(execution?.status) ? execution.status : 'unknown';
}

function elapsedMilliseconds(startedAt, completedAt, status, asOf) {
  const start = timestamp(startedAt);
  const end = status === 'starting' || status === 'running' ? asOf
    : FINAL_STATUSES.has(status) ? timestamp(completedAt) : null;
  if (!start || !end) return null;
  const startTime = Date.parse(start);
  const endTime = Date.parse(end);
  const asOfTime = Date.parse(asOf);
  if (startTime > asOfTime || endTime > asOfTime) return null;
  const elapsed = endTime - startTime;
  return Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : null;
}

// Pure whitelist projection. The caller supplies asOf from the source read; this function never reads the clock.
export function projectMobileStatusSnapshot({ cards = [], agents = [], handoffs = [] } = {}, { asOf } = {}) {
  const capturedAt = timestamp(asOf);
  if (!capturedAt) throw new Error('mobile-status-as-of-required');

  const cardTitles = new Map(cards.filter((item) => item && typeof item.id === 'string')
    .map((item) => [item.id, displayText(item.title, 120)]));
  const agentNames = new Map(agents.filter((item) => item && typeof item.id === 'string')
    .map((item) => [item.id, displayText(item.name, 80)]));

  const tasks = handoffs.filter((item) => item && typeof item === 'object' && !Array.isArray(item)).map((handoff) => {
    const execution = handoff.execution && typeof handoff.execution === 'object' && !Array.isArray(handoff.execution) ? handoff.execution : {};
    const status = taskStatus(execution);
    const telemetry = currentTelemetry(execution);
    const startedAt = timestamp(execution.startedAt);
    const completedAt = timestamp(execution.completedAt);
    return {
      agentName: agentNames.get(handoff.agentId) ?? displayText(handoff.snapshot?.agent?.name, 80),
      cardTitle: cardTitles.get(handoff.cardId) ?? displayText(handoff.snapshot?.card?.title, 120),
      status,
      sourceTimes: {
        createdAt: timestamp(handoff.createdAt),
        queuedAt: timestamp(execution.queue?.requestedAt),
        startedAt,
        completedAt,
        requestStartedAt: timestamp(telemetry?.requestStartedAt),
        firstVisibleAt: timestamp(telemetry?.firstVisibleAt),
      },
      elapsedMilliseconds: elapsedMilliseconds(startedAt, completedAt, status, capturedAt),
      usage: trustedUsage(telemetry),
    };
  });

  return {
    schemaVersion: 1,
    asOf: capturedAt,
    asOfBasis: 'host-workspace-read',
    tasks,
  };
}
