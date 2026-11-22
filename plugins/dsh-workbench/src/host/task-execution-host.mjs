import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, uptime } from 'node:os';

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const hashPattern = /^[a-f0-9]{64}$/u;
const toleranceMs = 5_000;
const hostInstance = randomUUID();

function readSystemScope() {
  try {
    const name = hostname();
    return name ? createHash('sha256').update(JSON.stringify([process.platform, name])).digest('hex') : null;
  } catch { return null; }
}

function readKernelBootId() {
  if (process.platform !== 'linux') return null;
  try {
    const value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim().toLowerCase();
    return uuidPattern.test(value) ? value : null;
  } catch { return null; }
}

const systemScope = readSystemScope();
const kernelBootId = readKernelBootId();

export function captureTaskExecutionHost(requestId) {
  let uptimeMs = null;
  try {
    const seconds = uptime();
    if (Number.isFinite(seconds) && seconds >= 0) uptimeMs = Math.round(seconds * 1000);
  } catch { /* The Host identity is still usable without system uptime. */ }
  return { requestId, hostInstance, systemScope, kernelBootId, uptimeMs, recordedAtMs: Date.now() };
}

export function compareTaskExecutionHost(stored, requestId, current) {
  const unknown = { host: 'unknown', system: 'unknown', recordedAt: null };
  if (typeof stored !== 'string' || !requestId) return unknown;
  let prior;
  try { prior = JSON.parse(stored); } catch { return unknown; }
  if (prior?.requestId !== requestId || !uuidPattern.test(prior.hostInstance ?? '')
    || !Number.isSafeInteger(prior.recordedAtMs) || prior.recordedAtMs < 0 || prior.recordedAtMs > 8_640_000_000_000_000) return unknown;

  const recordedAt = new Date(prior.recordedAtMs).toISOString();
  const comparableScope = hashPattern.test(prior.systemScope ?? '') && hashPattern.test(current.systemScope ?? '');
  if (comparableScope && prior.systemScope !== current.systemScope) return { host: 'system_scope_changed', system: 'unknown', recordedAt };
  if (prior.hostInstance === current.hostInstance) return { host: 'same_instance', system: 'same_live_host', recordedAt };
  if (!comparableScope) return { host: 'different_instance', system: 'unknown', recordedAt };

  let system = 'unknown';
  if (uuidPattern.test(prior.kernelBootId ?? '') && uuidPattern.test(current.kernelBootId ?? '')) {
    system = prior.kernelBootId === current.kernelBootId ? 'same_boot_id' : 'boot_id_changed';
  } else if (Number.isSafeInteger(prior.uptimeMs) && prior.uptimeMs >= 0
    && Number.isSafeInteger(current.uptimeMs) && current.uptimeMs >= 0) {
    const uptimeChange = current.uptimeMs - prior.uptimeMs;
    const elapsed = current.recordedAtMs - prior.recordedAtMs;
    if (uptimeChange < -toleranceMs) system = 'uptime_reset_observed';
    else if (elapsed >= 0 && Math.abs(elapsed - uptimeChange) <= toleranceMs) system = 'uptime_consistent';
  }
  return { host: 'different_instance', system, recordedAt };
}
