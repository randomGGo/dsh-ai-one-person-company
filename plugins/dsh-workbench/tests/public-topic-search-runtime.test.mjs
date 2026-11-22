import { describe, expect, it } from 'vitest';
import {
  createPublicTopicSearchRuntime,
  DEEPSEEK_SEARCH_API_BASE_URL,
  DEEPSEEK_SEARCH_API_PROVIDER_ID,
} from '../src/host/public-topic-search-runtime.mjs';

const TOPIC = '合成主题';
const HOSTS = ['public.example.org'];

function approvedScope(overrides = {}) {
  return {
    approvalId: 'approval-b08-1',
    topic: TOPIC,
    providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
    allowedHosts: HOSTS,
    expiresAt: 5000,
    inputClass: 'synthetic_only',
    networkAuthorization: { grantId: 'network-b08-1', approvalId: 'approval-b08-1', topic: TOPIC, endpointBaseUrl: DEEPSEEK_SEARCH_API_BASE_URL, expiresAt: 5000 },
    feeAuthorization: { grantId: 'fee-b08-1', approvalId: 'approval-b08-1', topic: TOPIC, providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID, maxRequests: 1, expiresAt: 5000 },
    ...overrides,
  };
}

function searchInput(approval, signal) {
  return {
    approvalId: approval.approvalId,
    topic: approval.topic,
    providerId: approval.providerId,
    allowedHosts: approval.allowedHosts,
    ...(signal === undefined ? {} : { signal }),
  };
}

class FakeSearchApiProvider {
  constructor(resolveOptions) { this.resolveOptions = resolveOptions; this.id = DEEPSEEK_SEARCH_API_PROVIDER_ID; }
  async search(request, signal) {
    const options = this.resolveOptions();
    const apiKey = await options.resolveApiKey();
    if (signal.aborted) throw signal.reason;
    options.onSearch?.({ request, apiKey, options });
    return options.response;
  }
}

function fixture({ scope = approvedScope(), options = {}, onRead, searchProviderEnv = DEEPSEEK_SEARCH_API_PROVIDER_ID } = {}) {
  let current = scope;
  let configuredProviderId = Object.hasOwn(options, 'configuredProviderId') ? options.configuredProviderId : DEEPSEEK_SEARCH_API_PROVIDER_ID;
  const registeredProvider = new FakeSearchApiProvider(() => ({
    apiKey: 'synthetic-secret',
    baseURL: DEEPSEEK_SEARCH_API_BASE_URL,
    count: 50,
    originalQuestion: () => { throw new Error('history-read-forbidden'); },
    onSearch: options.onSearch,
    response: options.response ?? { sources: [] },
    ...options,
  }));
  const web = {
    config: { searchProvider: { get: () => configuredProviderId } },
    searchProviderEnv,
    searchProviders: new Map([[DEEPSEEK_SEARCH_API_PROVIDER_ID, registeredProvider]]),
  };
  const runtime = createPublicTopicSearchRuntime({
    web,
    DeepSeekSearchApiProvider: FakeSearchApiProvider,
    readOwnerApprovedScope(selector) {
      onRead?.(selector);
      if (!current) return null;
      if (selector.approvalId) return current.approvalId === selector.approvalId ? current : null;
      return current.topic === selector.topic ? current : null;
    },
    now: () => options.now?.() ?? 1000,
  });
  return {
    runtime, web, registeredProvider,
    setScope: (next) => { current = next; },
    setConfiguredProviderId: (next) => { configuredProviderId = next; },
  };
}

describe('Host public topic connector runtime', () => {
  it('requires a topic even when selecting an exact approval and rejects a mismatched approval without a provider call', () => {
    let providerCalls = 0;
    const { runtime } = fixture({ options: { onSearch: () => { providerCalls++; } } });
    expect(runtime.authorize({ topic: undefined })).toBeNull();
    expect(runtime.authorize({ topic: TOPIC, approvalId: 'another-task-approval' })).toBeNull();
    expect(providerCalls).toBe(0);
  });

  it('projects the exact Store approval, pins the API provider, and filters results by source host', async () => {
    const observed = [];
    const { runtime } = fixture({ options: {
      response: { sources: [
        { url: 'https://public.example.org/guide', title: '指南' },
        { url: 'https://outside.example.net/other', title: '越界来源' },
        { url: 'https://public.example.org/guide', title: '重复来源' },
        { url: 'http://public.example.org/insecure', title: '不安全来源' },
        { url: 'https://public.example.org/guide?tracking=1', title: '带查询来源' },
      ] },
      onSearch: ({ request, apiKey, options: callOptions }) => observed.push({
        request, apiKey, baseURL: callOptions.baseURL, count: callOptions.count,
        hasOriginalQuestion: typeof callOptions.originalQuestion === 'function',
        hasRecordRequest: typeof callOptions.recordRequest === 'function',
      }),
    } });

    expect(runtime.isAvailable()).toBe(true);
    const approval = runtime.authorize({ topic: TOPIC });
    expect(approval).toEqual({
      approvalId: 'approval-b08-1', topic: TOPIC, providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
      allowedHosts: HOSTS, expiresAt: 5000, inputClass: 'synthetic_only',
    });
    const results = await runtime.search(searchInput(approval));
    expect(results).toEqual([{ title: '指南', sourceTitle: '指南', sourceUrl: 'https://public.example.org/guide' }]);
    expect(observed).toEqual([{
      request: { query: TOPIC, maxResults: 20 }, apiKey: 'synthetic-secret',
      baseURL: DEEPSEEK_SEARCH_API_BASE_URL, count: 20, hasOriginalQuestion: false, hasRecordRequest: false,
    }]);
    await expect(runtime.search(searchInput(approval))).rejects.toMatchObject({ code: 'public-topic-search-approval-not-issued-or-consumed' });
    expect(observed).toHaveLength(1);
  });

  it('fails closed without both explicit network and one-request fee grants', () => {
    for (const scope of [
      approvedScope({ networkAuthorization: null }),
      approvedScope({ feeAuthorization: null }),
      approvedScope({ feeAuthorization: { grantId: 'fee-b08-1', approvalId: 'approval-b08-1', topic: TOPIC, providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID, maxRequests: 2, expiresAt: 5000 } }),
    ]) {
      const { runtime } = fixture({ scope });
      expect(runtime.authorize({ topic: TOPIC })).toBeNull();
    }
  });

  it('does not select another or ambiguous provider when the approved API provider is not pinned', async () => {
    const { runtime } = fixture({ options: { configuredProviderId: 'deepseek-official' } });
    expect(runtime.isAvailable()).toBe(false);
    expect(runtime.authorize({ topic: TOPIC })).toBeNull();
    await expect(runtime.search({ approvalId: 'unknown', topic: TOPIC, providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID, allowedHosts: HOSTS }))
      .rejects.toMatchObject({ code: 'public-topic-search-approval-not-issued-or-consumed' });

    const wrongObject = { id: DEEPSEEK_SEARCH_API_PROVIDER_ID, resolveOptions() { return {}; } };
    const otherWeb = { config: { searchProvider: { get: () => DEEPSEEK_SEARCH_API_PROVIDER_ID } }, searchProviders: new Map([[DEEPSEEK_SEARCH_API_PROVIDER_ID, wrongObject]]) };
    const noProviderRuntime = createPublicTopicSearchRuntime({
      web: otherWeb, DeepSeekSearchApiProvider: FakeSearchApiProvider,
      readOwnerApprovedScope: () => approvedScope(), now: () => 1000,
    });
    expect(noProviderRuntime.authorize({ topic: TOPIC })).toBeNull();
  });

  it('accepts only the SDK environment pin when the explicit configuration is unset', () => {
    const { runtime } = fixture({ options: { configuredProviderId: undefined } });
    expect(runtime.authorize({ topic: TOPIC })).toMatchObject({ providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID });

    const wrongEnvironment = fixture({ options: { configuredProviderId: undefined }, searchProviderEnv: 'deepseek-official' });
    expect(wrongEnvironment.runtime.authorize({ topic: TOPIC })).toBeNull();

    const explicitWrongWins = fixture({ options: { configuredProviderId: 'deepseek-official' } });
    explicitWrongWins.web.searchProviderEnv = DEEPSEEK_SEARCH_API_PROVIDER_ID;
    expect(explicitWrongWins.runtime.authorize({ topic: TOPIC })).toBeNull();
  });

  it('rejects a provider object replaced after the Owner approval projection', async () => {
    const { runtime, web } = fixture();
    const approval = runtime.authorize({ topic: TOPIC });
    web.searchProviders.set(DEEPSEEK_SEARCH_API_PROVIDER_ID, new FakeSearchApiProvider(() => ({ baseURL: DEEPSEEK_SEARCH_API_BASE_URL })));
    await expect(runtime.search(searchInput(approval))).rejects.toMatchObject({ code: 'public-topic-search-provider-not-pinned' });

    const other = fixture();
    const secondApproval = other.runtime.authorize({ topic: TOPIC });
    other.setConfiguredProviderId('deepseek-official');
    await expect(other.runtime.search(searchInput(secondApproval))).rejects.toMatchObject({ code: 'public-topic-search-provider-not-pinned' });
  });

  it('burns a valid approval before refusing a changed endpoint and never retries it', async () => {
    const { runtime } = fixture({ options: { baseURL: 'https://other.example.net/v1/tools' } });
    const approval = runtime.authorize({ topic: TOPIC });
    await expect(runtime.search(searchInput(approval))).rejects.toMatchObject({ code: 'public-topic-search-endpoint-not-approved' });
    await expect(runtime.search(searchInput(approval))).rejects.toMatchObject({ code: 'public-topic-search-approval-not-issued-or-consumed' });
  });

  it('rechecks revocation after an awaited DSH credential resolver and aborts before transport', async () => {
    let releaseKey;
    let started;
    const keyPending = new Promise((resolve) => { releaseKey = resolve; });
    const searchStarted = new Promise((resolve) => { started = resolve; });
    let searchCount = 0;
    let transportCount = 0;
    const { runtime, setScope } = fixture({ options: {
      apiKey: undefined,
      resolveApiKey: async () => { searchCount++; started(); return keyPending; },
      onSearch: () => { transportCount++; },
      response: { sources: [] },
    } });
    const approval = runtime.authorize({ topic: TOPIC });
    const searching = runtime.search(searchInput(approval));
    await searchStarted;
    setScope(null);
    releaseKey('synthetic-secret');
    await expect(searching).rejects.toMatchObject({ code: 'public-topic-search-approval-changed' });
    expect(searchCount).toBe(1);
    expect(transportCount).toBe(0);
  });

  it('rejects on expiry before pending credentials resolve and blocks their late transport', async () => {
    const expiresAt = Date.now() + 80;
    let releaseKey;
    let started;
    const keyPending = new Promise((resolve) => { releaseKey = resolve; });
    const searchStarted = new Promise((resolve) => { started = resolve; });
    let transportCount = 0;
    const { runtime } = fixture({ scope: approvedScope({
      expiresAt,
      networkAuthorization: { grantId: 'network-b08-1', approvalId: 'approval-b08-1', topic: TOPIC, endpointBaseUrl: DEEPSEEK_SEARCH_API_BASE_URL, expiresAt },
      feeAuthorization: { grantId: 'fee-b08-1', approvalId: 'approval-b08-1', topic: TOPIC, providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID, maxRequests: 1, expiresAt },
    }), options: {
      now: () => Date.now(),
      apiKey: undefined,
      resolveApiKey: async () => { started(); return keyPending; },
      onSearch: () => { transportCount++; },
    } });
    const approval = runtime.authorize({ topic: TOPIC });
    const searching = runtime.search(searchInput(approval));
    await searchStarted;
    await expect(searching).rejects.toMatchObject({ code: 'public-topic-search-approval-expired' });
    releaseKey('synthetic-secret');
    await Promise.resolve();
    await Promise.resolve();
    expect(transportCount).toBe(0);
  });
});
