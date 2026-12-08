const RETRYABLE_REASONS = new Set([
  'live-update-queued-handoffs',
  'live-update-queue-checkpoint-unavailable',
  'live-update-settling-tasks',
  'workbench-update-product-action-in-progress',
]);

export async function runExplicitLiveUpdateWithSafeRetry({ expectedArchiveDigest, attempt, wait,
  now = Date.now, maxWaitMs = 5 * 60_000, retryDelayMs = 5_000 }) {
  if (typeof expectedArchiveDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expectedArchiveDigest)
    || typeof attempt !== 'function' || typeof wait !== 'function' || typeof now !== 'function'
    || !Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0 || !Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) {
    throw new Error('live-update-safe-retry-input-invalid');
  }
  const deadline = now() + maxWaitMs;
  let result;
  while (true) {
    result = await attempt(expectedArchiveDigest);
    if (result?.status !== 'cancelled' || !RETRYABLE_REASONS.has(result.reason)
      || result.recoveryRequired === true || now() >= deadline) return result;
    await wait(Math.min(retryDelayMs, Math.max(0, deadline - now())));
    if (now() >= deadline) return result;
  }
}
