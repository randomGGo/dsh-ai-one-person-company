export function normalizeLocalTextUsage(response) {
  const usage = response?.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const inputTokens = usage.prompt_tokens;
  const outputTokens = usage.completion_tokens;
  const totalTokens = usage.total_tokens;
  if ([inputTokens, outputTokens, totalTokens].some((value) => !Number.isSafeInteger(value) || value < 0)) return null;
  return { source: 'openai-compatible-local', inputTokens, outputTokens, totalTokens };
}

const DSH_USAGE_COUNTERS = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];

export function normalizeDshStreamUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)
    || !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0
    || !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens < 0) return null;
  const normalized = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
  for (const key of DSH_USAGE_COUNTERS.slice(2)) {
    if (!Object.hasOwn(usage, key)) continue;
    if (!Number.isSafeInteger(usage[key]) || usage[key] < 0) return null;
    normalized[key] = usage[key];
  }
  // DSH emits an all-zero usage object even when a nonempty request gets no provider usage.
  return Object.values(normalized).some(value => value > 0) ? normalized : null;
}

export function formatTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('zh-CN') : '未提供';
}

export function tokenInputDisplay(usage, native) {
  const input = { label: '输入', amount: formatTokenCount(usage?.inputTokens) };
  if (!native || input.amount === '未提供') return input;
  const counters = normalizeDshStreamUsage(usage);
  const uncached = { ...input, label: '未缓存输入' };
  if (counters?.totalTokens == null) return uncached;
  const fullInput = counters.totalTokens - counters.outputTokens;
  const cachedInput = fullInput - counters.inputTokens;
  // DSH's input counter excludes both cache buckets. Some requests omit a zero bucket.
  if (cachedInput < (counters.cacheReadTokens ?? 0) + (counters.cacheWriteTokens ?? 0)) return uncached;
  return { ...input, amount: formatTokenCount(fullInput)
    + (cachedInput > 0 ? `（含缓存 ${formatTokenCount(cachedInput)}）` : '') };
}

export function formatTokenUsage(usage, native, totalLabel = '总计') {
  const input = tokenInputDisplay(usage, native);
  return `${input.label} ${input.amount} · 输出 ${formatTokenCount(usage.outputTokens)} · ${totalLabel} ${formatTokenCount(usage.totalTokens)}`;
}

// An observed dispatch-to-finish rate includes response wait and stream consumption.
// It is not the provider's pure generation speed or a whole-task billing total.
export function nativeObservedOutputRate(native) {
  if (native?.version !== 1 || native.source !== 'dsh-native-llm-stream'
    || native.scope !== 'current-execution-recorded-native-dispatches'
    || !['complete', 'partial'].includes(native.status)
    || !Number.isSafeInteger(native.attemptCount) || native.attemptCount < 1
    || !Number.isSafeInteger(native.knownAttemptCount) || native.knownAttemptCount < 1
    || native.knownAttemptCount > native.attemptCount
    || (native.status === 'complete' && native.knownAttemptCount !== native.attemptCount)) return null;
  const usage = normalizeDshStreamUsage(native.usage);
  const rate = native.outputRate;
  if (!usage || rate?.basis !== 'dispatch-to-finish-observed'
    || !['complete', 'partial'].includes(rate.status) || rate.attemptCount !== native.attemptCount
    || !Number.isSafeInteger(rate.timedAttemptCount) || rate.timedAttemptCount < 1
    || rate.timedAttemptCount > native.knownAttemptCount
    || !Number.isSafeInteger(rate.outputTokens) || rate.outputTokens < 0 || rate.outputTokens > usage.outputTokens
    || (rate.timedAttemptCount === native.knownAttemptCount && rate.outputTokens !== usage.outputTokens)
    || !Number.isFinite(rate.observedMilliseconds) || rate.observedMilliseconds <= 0
    || rate.observedMilliseconds > Number.MAX_SAFE_INTEGER
    || (rate.status === 'complete' && (native.status !== 'complete' || rate.timedAttemptCount !== native.attemptCount
      || rate.outputTokens !== usage.outputTokens))) return null;
  const tokensPerSecond = rate.outputTokens * 1000 / rate.observedMilliseconds;
  if (!Number.isFinite(tokensPerSecond)) return null;
  return { basis: rate.basis, status: rate.status, attemptCount: rate.attemptCount,
    timedAttemptCount: rate.timedAttemptCount, outputTokens: rate.outputTokens,
    observedMilliseconds: rate.observedMilliseconds, tokensPerSecond };
}

export function taskQueueRequestedAt(execution) {
  // Cancelling a pending task can create a queue row without admitting the task.
  if (execution.status === 'cancelled' && !execution.startedAt) return null;
  return execution.queue?.requestedAt ?? null;
}

export function elapsedMilliseconds(start, end) {
  const from = typeof start === 'string' ? Date.parse(start) : NaN;
  const to = typeof end === 'string' ? Date.parse(end) : NaN;
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? to - from : null;
}

export function formatElapsed(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return '未记录';
  const seconds = Math.round(milliseconds / 100) / 10;
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round((seconds - minutes * 60) * 10) / 10;
  return `${minutes} 分 ${remainder.toFixed(1)} 秒`;
}
