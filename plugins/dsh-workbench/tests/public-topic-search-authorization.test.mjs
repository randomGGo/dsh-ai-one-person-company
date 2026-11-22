import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createPublicTopicSearchAuthorizationService } from '../src/host/public-topic-search-authorization.mjs';
import { createPublicTopicSearchRuntime, DEEPSEEK_SEARCH_API_BASE_URL, DEEPSEEK_SEARCH_API_PROVIDER_ID } from '../src/host/public-topic-search-runtime.mjs';

const stores = [];
const products = [];
const stateDirs = [];

function createStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-topic-search-auth-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return { store, stateDir };
}

function proposal(overrides = {}) {
  return { topic: '合成公开主题', allowedHosts: ['public.example.org'], ttlMinutes: 30, ...overrides };
}

function confirm(preview, overrides = {}) {
  return {
    expectedPreviewDigest: preview.previewDigest,
    syntheticInputConfirmed: true,
    allowNetwork: true,
    acknowledgePossibleFees: true,
    ...overrides,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const product of products.splice(0)) await product.close();
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('public topic search Owner authorization', () => {
  it('denies by default and requires all explicit confirmations', () => {
    const { store } = createStore();
    const service = createPublicTopicSearchAuthorizationService({ store });
    expect(() => service.preview(proposal())).toThrow('public-topic-search-authorization-owner-required');

    const ownerService = createPublicTopicSearchAuthorizationService({ store, isOwnerAction: () => true });
    const preview = ownerService.preview(proposal());
    expect(preview).toMatchObject({
      endpointBaseUrl: 'https://api.deepseek.com/v1/tools',
      providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
      inputClass: 'synthetic_only',
      maxRequests: 1,
      includesOriginalSession: false,
      possibleFees: true,
      amountOrTokenHardCap: false,
    });
    expect(preview.allowedHosts).toEqual(['public.example.org']);
    expect(() => ownerService.issue({ expectedPreviewDigest: preview.previewDigest })).toThrow('public-topic-search-authorization-confirmations-required');
    expect(ownerService.list()).toEqual([]);
  });

  it('binds preview to the current scope and never mutates a replaced scope', () => {
    const { store } = createStore();
    const service = createPublicTopicSearchAuthorizationService({ store, isOwnerAction: () => true, now: () => 10_000 });
    const firstPreview = service.preview(proposal());
    const first = service.issue(confirm(firstPreview));
    expect(first.status).toBe('active');

    const stale = service.preview(proposal({ allowedHosts: ['news.example.org'] }));
    const competing = service.preview(proposal({ allowedHosts: ['research.example.org'] }));
    const second = service.issue(confirm(competing));
    expect(() => service.issue(confirm(stale))).toThrow('public-topic-search-authorization-preview-stale');

    const oldRow = store.db.prepare('SELECT scope_json,scope_digest,status,replacement_approval_id FROM workbench_public_topic_search_owner_scopes WHERE approval_id=?').get(first.approvalId);
    expect(oldRow.status).toBe('revoked');
    expect(oldRow.replacement_approval_id).toBe(second.approvalId);
    expect(oldRow.scope_digest).toBe(first.scopeDigest);
    const oldScope = JSON.parse(oldRow.scope_json);
    expect(oldScope.networkAuthorization.grantId).not.toBe(oldScope.feeAuthorization.grantId);
    expect(oldScope.networkAuthorization.endpointBaseUrl).toBe('https://api.deepseek.com/v1/tools');
    expect(oldScope.feeAuthorization.maxRequests).toBe(1);
    expect(oldScope.allowedHosts).toEqual(['public.example.org']);
    expect(service.readApprovedScope({ approvalId: first.approvalId })).toBeNull();
    expect(service.readApprovedScope({ topic: '合成公开主题' })).toMatchObject({
      approvalId: second.approvalId,
      topic: '合成公开主题',
      providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
      allowedHosts: ['research.example.org'],
      inputClass: 'synthetic_only',
      expiresAt: second.expiresAt,
    });
    expect(Object.keys(service.readApprovedScope({ approvalId: second.approvalId }))).toEqual([
      'approvalId', 'topic', 'providerId', 'allowedHosts', 'expiresAt', 'inputClass', 'networkAuthorization', 'feeAuthorization',
    ]);

    expect(service.revoke({ approvalId: second.approvalId, expectedScopeDigest: second.scopeDigest })).toEqual({ revoked: true, approvalId: second.approvalId });
    expect(service.readApprovedScope({ approvalId: second.approvalId })).toBeNull();
    expect(service.get(second.approvalId)).toMatchObject({ status: 'revoked', consumed: false });
  });

  it('reopens persisted scope and does not mistake Store consumption for revocation', () => {
    const { store, stateDir } = createStore();
    const service = createPublicTopicSearchAuthorizationService({ store, isOwnerAction: () => true, now: () => 20_000 });
    const preview = service.preview(proposal());
    const issued = service.issue(confirm(preview));
    const expected = service.readApprovedScope({ approvalId: issued.approvalId });
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    const reopenedService = createPublicTopicSearchAuthorizationService({ store: reopened, isOwnerAction: () => true, now: () => 20_001 });
    expect(reopenedService.readApprovedScope({ topic: '合成公开主题' })).toEqual(expected);

    reopened.db.prepare(`INSERT INTO workbench_public_topic_search_approvals (approval_id,topic,expires_at,consumed_at)
      VALUES (?,?,?,?)`).run(issued.approvalId, issued.topic, issued.expiresAt, 20_001);
    expect(reopenedService.readApprovedScope({ approvalId: issued.approvalId })).toEqual(expected);
    const consumed = reopenedService.get(issued.approvalId);
    expect(consumed.consumed).toBe(true);
    expect(consumed.consumedAt).toBeTruthy();
  });

  it('connects Owner actions to one Store consumption and candidate save, without sends after revoke or expiry', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const { store, stateDir } = createStore();
    ensureDefaultOrganization(store);
    const product = await createDesktopProduct({ store, stateDir });
    products.push(product);
    expect(() => product.actions.previewPublicTopicSearchAuthorization(proposal())).toThrow('public-topic-search-authorization-owner-required');

    let fakeFetchCount = 0;
    class FakeSearchProvider {
      constructor(resolveOptions) { this.resolveOptions = resolveOptions; this.id = DEEPSEEK_SEARCH_API_PROVIDER_ID; }
      async search(request, signal) {
        await this.resolveOptions().resolveApiKey();
        if (signal.aborted) throw signal.reason;
        fakeFetchCount++;
        return { sources: [{ title: `合成来源-${request.query}`, url: 'https://public.example.org/guide' }] };
      }
    }
    const registered = new FakeSearchProvider(() => ({ baseURL: DEEPSEEK_SEARCH_API_BASE_URL, count: 1,
      apiKey: undefined, resolveApiKey: async () => 'synthetic-only-token' }));
    store.publicTopicSearchCapability = createPublicTopicSearchRuntime({
      web: { config: { searchProvider: { get: () => DEEPSEEK_SEARCH_API_PROVIDER_ID } },
        searchProviders: new Map([[DEEPSEEK_SEARCH_API_PROVIDER_ID, registered]]) },
      DeepSeekSearchApiProvider: FakeSearchProvider,
      readOwnerApprovedScope: (selector) => product.readApprovedPublicTopicSearchScope(selector),
      now: () => Date.now(),
    });
    expect(store.hasPublicTopicSearchCapability()).toBe(true);

    const rejectedPreview = product.invokeOwnerAction('previewPublicTopicSearchAuthorization', [proposal({ topic: '无授权主题' })]);
    expect(() => product.invokeOwnerAction('issuePublicTopicSearchAuthorization', [confirm(rejectedPreview, { allowNetwork: false })]))
      .toThrow('public-topic-search-authorization-confirmations-required');
    expect(await store.searchPublicTopicOnce({ topic: '无授权主题' }).catch((error) => error.message)).toBe('public-topic-search-not-approved');
    expect(fakeFetchCount).toBe(0);

    const revokePreview = product.invokeOwnerAction('previewPublicTopicSearchAuthorization', [proposal({ topic: '已撤回主题' })]);
    const revoked = product.invokeOwnerAction('issuePublicTopicSearchAuthorization', [confirm(revokePreview)]);
    product.invokeOwnerAction('revokePublicTopicSearchAuthorization', [{ approvalId: revoked.approvalId, expectedScopeDigest: revoked.scopeDigest }]);
    expect(await store.searchPublicTopicOnce({ topic: '已撤回主题' }).catch((error) => error.message)).toBe('public-topic-search-not-approved');
    expect(fakeFetchCount).toBe(0);

    const activePreview = product.invokeOwnerAction('previewPublicTopicSearchAuthorization', [proposal({ topic: '单次合成主题' })]);
    const active = product.invokeOwnerAction('issuePublicTopicSearchAuthorization', [confirm(activePreview)]);
    expect(await store.searchPublicTopicOnce({ topic: active.topic, approvalId: 'another-task-approval' }).catch((error) => error.message)).toBe('public-topic-search-not-approved');
    expect(fakeFetchCount).toBe(0);
    expect(await store.searchPublicTopicOnce({ topic: active.topic })).toMatchObject({ createdCount: 1 });
    expect(store.listTopicCandidates()).toHaveLength(1);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_public_topic_search_approvals WHERE approval_id=?').get(active.approvalId).count).toBe(1);
    expect(await store.searchPublicTopicOnce({ topic: active.topic }).catch((error) => error.message)).toBe('public-topic-search-not-approved');
    expect(fakeFetchCount).toBe(1);

    const expiredPreview = product.invokeOwnerAction('previewPublicTopicSearchAuthorization', [proposal({ topic: '已过期主题', ttlMinutes: 1 })]);
    const expired = product.invokeOwnerAction('issuePublicTopicSearchAuthorization', [confirm(expiredPreview)]);
    clock.mockReturnValue(expired.expiresAt + 1);
    expect(await store.searchPublicTopicOnce({ topic: expired.topic }).catch((error) => error.message)).toBe('public-topic-search-not-approved');
    expect(fakeFetchCount).toBe(1);
    clock.mockRestore();
  });
});
