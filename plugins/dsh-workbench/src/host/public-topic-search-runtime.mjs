import { validatePublicTopicSourceUrl } from '../shared/topic-exploration.mjs';

export const DEEPSEEK_SEARCH_API_PROVIDER_ID = 'deepseek-search-api';
export const DEEPSEEK_SEARCH_API_BASE_URL = 'https://api.deepseek.com/v1/tools';

const MAX_RESULTS = 20;
const MAX_ACTIVE_APPROVALS = 256;
const MAX_TIMER_MS = 2_147_000_000;

export class PublicTopicSearchRuntimeError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PublicTopicSearchRuntimeError';
    this.code = code;
  }
}

function recordWithKeys(value, keys) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some((key) => typeof key !== 'string' || !keys.includes(key))) return null;
  const result = Object.create(null);
  for (const key of actual) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    result[key] = descriptor.value;
  }
  return result;
}

function validText(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function validHost(host) {
  if (typeof host !== 'string' || host !== host.toLowerCase()) return false;
  try {
    return new URL(validatePublicTopicSourceUrl(`https://${host}/`).canonicalUrl).hostname === host;
  } catch { return false; }
}

function sameArray(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function readScope(readOwnerApprovedScope, selector, now) {
  let value;
  try { value = readOwnerApprovedScope(selector); } catch { return null; }
  if (value && typeof value.then === 'function') return null;
  const scope = recordWithKeys(value, [
    'approvalId', 'topic', 'providerId', 'allowedHosts', 'expiresAt', 'inputClass',
    'networkAuthorization', 'feeAuthorization',
  ]);
  if (!scope
    || !validText(scope.approvalId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u)
    || typeof scope.topic !== 'string' || !scope.topic.trim() || scope.topic.trim().length > 120
    || scope.providerId !== DEEPSEEK_SEARCH_API_PROVIDER_ID
    || scope.inputClass !== 'synthetic_only'
    || !Number.isSafeInteger(scope.expiresAt)
    || !Array.isArray(scope.allowedHosts) || scope.allowedHosts.length < 1 || scope.allowedHosts.length > 30
    || !scope.allowedHosts.every(validHost) || new Set(scope.allowedHosts).size !== scope.allowedHosts.length) return null;

  const network = recordWithKeys(scope.networkAuthorization, ['grantId', 'approvalId', 'topic', 'endpointBaseUrl', 'expiresAt']);
  const fee = recordWithKeys(scope.feeAuthorization, ['grantId', 'approvalId', 'topic', 'providerId', 'maxRequests', 'expiresAt']);
  if (!network || !validText(network.grantId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u)
    || network.approvalId !== scope.approvalId || network.topic !== scope.topic || network.endpointBaseUrl !== DEEPSEEK_SEARCH_API_BASE_URL
    || !Number.isSafeInteger(network.expiresAt)
    || !fee || !validText(fee.grantId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u)
    || fee.approvalId !== scope.approvalId || fee.topic !== scope.topic || fee.providerId !== scope.providerId
    || fee.maxRequests !== 1 || !Number.isSafeInteger(fee.expiresAt)) return null;

  const expiresAt = Math.min(scope.expiresAt, network.expiresAt, fee.expiresAt);
  if (expiresAt <= now()) return null;
  return {
    approvalId: scope.approvalId,
    topic: scope.topic.trim(),
    providerId: scope.providerId,
    allowedHosts: [...scope.allowedHosts],
    expiresAt,
    inputClass: scope.inputClass,
    networkGrantId: network.grantId,
    feeGrantId: fee.grantId,
  };
}

function scopeFingerprint(scope) {
  return JSON.stringify([
    scope.approvalId, scope.topic, scope.providerId, scope.allowedHosts,
    scope.expiresAt, scope.inputClass, scope.networkGrantId, scope.feeGrantId,
  ]);
}

function providerFromWeb(web, DeepSeekSearchApiProvider) {
  let configuredId;
  let provider;
  try {
    configuredId = web?.config?.searchProvider?.get?.() ?? web?.searchProviderEnv;
    provider = web?.searchProviders?.get?.(DEEPSEEK_SEARCH_API_PROVIDER_ID);
  } catch { return null; }
  if (configuredId !== DEEPSEEK_SEARCH_API_PROVIDER_ID || !(provider instanceof DeepSeekSearchApiProvider)
    || provider.id !== DEEPSEEK_SEARCH_API_PROVIDER_ID || typeof provider.resolveOptions !== 'function') return null;
  return provider;
}

function abortError(signal) {
  const reason = signal.reason;
  return reason instanceof PublicTopicSearchRuntimeError
    ? reason
    : new PublicTopicSearchRuntimeError('public-topic-search-cancelled');
}

function awaitWithAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

function approvedProjection(scope) {
  return {
    approvalId: scope.approvalId,
    topic: scope.topic,
    providerId: scope.providerId,
    allowedHosts: [...scope.allowedHosts],
    expiresAt: scope.expiresAt,
    inputClass: scope.inputClass,
  };
}

function validateRequest(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string' || !['approvalId', 'topic', 'providerId', 'allowedHosts', 'signal'].includes(key))
    || !['approvalId', 'topic', 'providerId', 'allowedHosts'].every((key) => keys.includes(key))) return null;
  const request = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    request[key] = descriptor.value;
  }
  if (!request || !validText(request.approvalId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u)
    || typeof request.topic !== 'string' || !request.topic.trim() || request.topic.trim().length > 120
    || typeof request.providerId !== 'string' || !Array.isArray(request.allowedHosts)
    || (request.signal !== undefined && typeof request.signal?.addEventListener !== 'function')) return null;
  return request;
}

function createRequestSignal(expiresAt, externalSignal, now) {
  const controller = new AbortController();
  let timer = null;
  const abort = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const armExpiry = () => {
    const remaining = expiresAt - now();
    if (remaining <= 0) return abort(new PublicTopicSearchRuntimeError('public-topic-search-approval-expired'));
    timer = setTimeout(armExpiry, Math.min(remaining, MAX_TIMER_MS));
  };
  const onExternalAbort = () => abort(externalSignal?.reason);
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  armExpiry();
  return {
    signal: controller.signal,
    dispose() {
      if (timer !== null) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
    abort,
  };
}

/**
 * Build the one-shot B08 capability. `readOwnerApprovedScope` is a trusted,
 * synchronous Host adapter; it returns only live Owner grants, including
 * approval-bound network and single-request fee authorization references.
 */
export function createPublicTopicSearchRuntime({ web, DeepSeekSearchApiProvider, readOwnerApprovedScope, now = Date.now }) {
  if (!web || typeof DeepSeekSearchApiProvider !== 'function' || typeof readOwnerApprovedScope !== 'function' || typeof now !== 'function') {
    throw new TypeError('invalid-public-topic-search-runtime-dependencies');
  }

  const approvals = new Map();

  function pruneExpired() {
    const timestamp = now();
    for (const [id, entry] of approvals) if (entry.expiresAt <= timestamp) approvals.delete(id);
  }

  function authorize(input) {
    const inputKeys = input && typeof input === 'object' && !Array.isArray(input) ? Reflect.ownKeys(input) : [];
    const request = recordWithKeys(input, inputKeys.length === 2 ? ['topic', 'approvalId'] : ['topic']);
    if (!request || inputKeys.length !== Reflect.ownKeys(request).length || !Object.hasOwn(request, 'topic')
      || typeof request.topic !== 'string' || !request.topic.trim() || request.topic.trim().length > 120
      || (request.approvalId !== undefined && (typeof request.approvalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u.test(request.approvalId)))) return null;
    pruneExpired();
    const selector = request.approvalId ? { approvalId: request.approvalId } : { topic: request.topic.trim() };
    const scope = readScope(readOwnerApprovedScope, selector, now);
    const provider = providerFromWeb(web, DeepSeekSearchApiProvider);
    if (!scope || scope.approvalId !== request.approvalId && request.approvalId !== undefined
      || scope.topic !== request.topic.trim() || !provider
      || approvals.has(scope.approvalId) || approvals.size >= MAX_ACTIVE_APPROVALS) return null;
    approvals.set(scope.approvalId, { fingerprint: scopeFingerprint(scope), expiresAt: scope.expiresAt, provider, consumed: false });
    return approvedProjection(scope);
  }

  async function search(input) {
    const request = validateRequest(input);
    if (!request) throw new PublicTopicSearchRuntimeError('invalid-public-topic-search-request');
    pruneExpired();
    const issued = approvals.get(request.approvalId);
    if (!issued || issued.consumed) throw new PublicTopicSearchRuntimeError('public-topic-search-approval-not-issued-or-consumed');
    issued.consumed = true;

    const scope = readScope(readOwnerApprovedScope, { approvalId: request.approvalId }, now);
    if (!scope || scope.approvalId !== request.approvalId || scope.topic !== request.topic.trim()
      || scope.providerId !== request.providerId || !sameArray(scope.allowedHosts, request.allowedHosts)
      || scopeFingerprint(scope) !== issued.fingerprint) throw new PublicTopicSearchRuntimeError('public-topic-search-approval-changed');

    const provider = providerFromWeb(web, DeepSeekSearchApiProvider);
    if (!provider || provider !== issued.provider) throw new PublicTopicSearchRuntimeError('public-topic-search-provider-not-pinned');
    let configuredOptions;
    try { configuredOptions = provider.resolveOptions(); } catch { throw new PublicTopicSearchRuntimeError('public-topic-search-provider-unavailable'); }
    if (!configuredOptions || typeof configuredOptions !== 'object' || configuredOptions.baseURL !== DEEPSEEK_SEARCH_API_BASE_URL
      || !Number.isSafeInteger(configuredOptions.count) || configuredOptions.count < 1 || configuredOptions.count > 50) {
      throw new PublicTopicSearchRuntimeError('public-topic-search-endpoint-not-approved');
    }

    const requestSignal = createRequestSignal(scope.expiresAt, request.signal, now);
    const assertCurrent = () => {
      if (scope.expiresAt <= now()) {
        requestSignal.abort(new PublicTopicSearchRuntimeError('public-topic-search-approval-expired'));
        throw new PublicTopicSearchRuntimeError('public-topic-search-approval-expired');
      }
      if (request.signal?.aborted) {
        requestSignal.abort(request.signal.reason);
        throw new PublicTopicSearchRuntimeError('public-topic-search-cancelled');
      }
      if (requestSignal.signal.aborted) {
        const reason = requestSignal.signal.reason;
        throw reason instanceof PublicTopicSearchRuntimeError ? reason : new PublicTopicSearchRuntimeError('public-topic-search-cancelled');
      }
      const current = readScope(readOwnerApprovedScope, { approvalId: scope.approvalId }, now);
      if (!current || scopeFingerprint(current) !== issued.fingerprint) {
        requestSignal.abort(new PublicTopicSearchRuntimeError('public-topic-search-approval-changed'));
        throw new PublicTopicSearchRuntimeError('public-topic-search-approval-changed');
      }
    };

    const authOptions = {
      ...configuredOptions,
      apiKey: undefined,
      baseURL: DEEPSEEK_SEARCH_API_BASE_URL,
      count: Math.min(configuredOptions.count, MAX_RESULTS),
      originalQuestion: undefined,
      recordRequest: undefined,
      resolveAccountToken: typeof configuredOptions.resolveAccountToken === 'function'
        ? async (endpoint) => {
          assertCurrent();
          const token = await configuredOptions.resolveAccountToken(endpoint);
          assertCurrent();
          return token;
        }
        : undefined,
      resolveApiKey: async () => {
        assertCurrent();
        const key = typeof configuredOptions.apiKey === 'string' && configuredOptions.apiKey.length > 0
          ? configuredOptions.apiKey
          : typeof configuredOptions.resolveApiKey === 'function' ? await configuredOptions.resolveApiKey() : undefined;
        assertCurrent();
        return key;
      },
    };

    try {
      assertCurrent();
      const operation = new DeepSeekSearchApiProvider(() => authOptions);
      const result = await awaitWithAbort(
        operation.search({ query: scope.topic, maxResults: MAX_RESULTS }, requestSignal.signal),
        requestSignal.signal,
      );
      assertCurrent();
      if (!result || !Array.isArray(result.sources)) throw new PublicTopicSearchRuntimeError('public-topic-search-invalid-result');
      const allowed = new Set(scope.allowedHosts);
      const seen = new Set();
      const accepted = [];
      for (const source of result.sources.slice(0, MAX_RESULTS)) {
        if (!source || typeof source.url !== 'string' || typeof source.title !== 'string' || !source.title.trim() || source.title.trim().length > 120) continue;
        let parsed;
        try { parsed = validatePublicTopicSourceUrl(source.url); } catch { continue; }
        const host = new URL(parsed.canonicalUrl).hostname;
        if (!allowed.has(host) || seen.has(parsed.canonicalUrl)) continue;
        seen.add(parsed.canonicalUrl);
        accepted.push({ title: source.title.trim(), sourceTitle: source.title.trim(), sourceUrl: parsed.sourceUrl });
      }
      return accepted;
    } finally {
      requestSignal.dispose();
    }
  }

  function isAvailable() {
    return providerFromWeb(web, DeepSeekSearchApiProvider) !== null;
  }

  return Object.freeze({ authorize, search, isAvailable });
}
