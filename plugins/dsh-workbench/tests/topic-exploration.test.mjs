import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { topicExplorationInput, publicTopicSearchInput } from '../src/client/schemas.mjs';
import { TopicExplorationPanel, discoveryReviewDecisionLabel } from '../src/client/WorkspacePages.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { prepareTopicExploration, publicTopicSourceIdentity } from '../src/shared/topic-exploration.mjs';

const temporary = [];
const stores = [];
let approvalSequence = 0;

const approvalFor = (topic, providerId = 'local-mock', allowedHosts = ['public.example.org']) => ({
  approvalId: `topic-approval-${++approvalSequence}`, topic, providerId, allowedHosts, expiresAt: Date.now() + 60_000, inputClass: 'synthetic_only',
});

function openStore(options = {}, existingStateDir = null) {
  const stateDir = existingStateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-topic-exploration-'));
  if (!existingStateDir) temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, options);
  stores.push(store);
  return { store, stateDir };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('single-topic exploration', () => {
  it('keeps the actual review decision visible after escalation or pending adoption', () => {
    expect(discoveryReviewDecisionLabel('accepted')).toBe('通过');
    expect(discoveryReviewDecisionLabel('pending_user')).toBe('通过');
    expect(discoveryReviewDecisionLabel('adopted_pending')).toBe('通过');
    expect(discoveryReviewDecisionLabel('rework')).toBe('返工');
    expect(discoveryReviewDecisionLabel('rejected')).toBe('拒绝');
    expect(discoveryReviewDecisionLabel('review_assigned')).toBe('待处理');
  });

  it('shows the discovery review controls only with a production Owner adapter', () => {
    const authorizationAdapter = Object.fromEntries([
      'listAgentDiscoveryProposals', 'previewAgentDiscoveryContext', 'approveAgentDiscoveryContext',
      'revokeAgentDiscoveryContext', 'bindAgentDiscoveryProposalSearchApproval', 'searchAgentDiscoveryProposalOnce',
      'getPublicTopicSearchAuthorizations', 'captureCompletedAgentDiscoveryReview',
    ].map((name) => [name, async () => []]));
    const props = { candidates: [], cards: [], handoffs: [], draft: {}, busy: false, authorizationAdapter };
    const ownerMarkup = renderToStaticMarkup(React.createElement(TopicExplorationPanel, props));
    expect(ownerMarkup).toContain('Agent 建议审核');
    expect(ownerMarkup).toContain('读取待审核建议和未消费授权');

    const previewMarkup = renderToStaticMarkup(React.createElement(TopicExplorationPanel, { ...props, preview: true }));
    expect(previewMarkup).not.toContain('Agent 建议审核');
  });

  it('adds the table to an old database, preserves cards and handoffs, dedupes sources, and persists pending candidates', async () => {
    const { store, stateDir } = openStore();
    const card = store.saveCard({ title: '既有业务卡' });
    const agent = await store.createAgent({ name: '既有 Agent' });
    const handoff = store.createHandoff({ requestId: '1bc06c63-d2a8-4fb1-b6db-39f07451b940', goal: '既有交办', cardId: card.id, agentId: agent.id });
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const oldDb = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    oldDb.exec('DROP TABLE workbench_topic_candidates');
    oldDb.close();
    const migrated = new WorkbenchStore(stateDir);
    stores.push(migrated);
    expect(migrated.getCard(card.id).title).toBe('既有业务卡');
    expect(migrated.getHandoff(handoff.id).goal).toBe('既有交办');
    expect(migrated.listTopicCandidates()).toEqual([]);
    const handoffsBefore = migrated.listHandoffs();

    const synthetic = migrated.exploreTopic({ topic: '内容互动', mode: 'synthetic' });
    expect(synthetic.createdCount).toBe(2);
    expect(synthetic.candidates.every((candidate) => candidate.status === 'pending_evaluation')).toBe(true);
    expect(migrated.exploreTopic({ topic: '内容互动', mode: 'synthetic' }).duplicateCount).toBe(2);

    const publicInput = { topic: '内容互动', mode: 'public_declaration', candidateTitle: '表达开场结构', sourceTitle: '人工登记页面', sourceUrl: 'https://example.org/guide' };
    expect(migrated.exploreTopic(publicInput)).toMatchObject({ createdCount: 0, sourceAddedCount: 1, duplicateCount: 0 });
    expect(migrated.exploreTopic(publicInput)).toMatchObject({ createdCount: 0, sourceAddedCount: 0, duplicateCount: 1 });
    expect(migrated.exploreTopic({ ...publicInput, sourceTitle: '另一个页面', sourceUrl: 'https://example.net/guide' })).toMatchObject({ sourceAddedCount: 1, duplicateCount: 0 });
    expect(migrated.exploreTopic({ ...publicInput, candidateTitle: '另一个候选' })).toMatchObject({ createdCount: 1 });
    expect(migrated.listHandoffs()).toEqual(handoffsBefore);

    migrated.close();
    stores.splice(stores.indexOf(migrated), 1);
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    const candidates = reopened.listTopicCandidates();
    expect(candidates).toHaveLength(3);
    expect(candidates.every((candidate) => candidate.status === 'pending_evaluation')).toBe(true);
    expect(candidates.find((candidate) => candidate.title === '表达开场结构').sources.map((source) => source.sourceTitle)).toEqual([
      '合成目录：内容主题示例', '人工登记页面', '另一个页面',
    ]);
    expect(reopened.listHandoffs()).toEqual(handoffsBefore);
  });

  it('accepts only strict DTOs and public HTTPS URL formats without claiming reachability', () => {
    expect(topicExplorationInput().safeParse({ topic: '主题', mode: 'synthetic' }).success).toBe(true);
    expect(topicExplorationInput().safeParse({ topic: '主题', mode: 'synthetic', candidateTitle: '多余字段' }).success).toBe(false);
    const schema = topicExplorationInput();
    expect(schema.safeParse({ topic: '主题', mode: 'public_declaration', candidateTitle: '候选', sourceTitle: '来源', sourceUrl: 'https://example.org' }).success).toBe(true);
    const rawNewlineUrl = 'https://example.org/page\n';
    expect(schema.parse({ topic: '主题', mode: 'public_declaration', candidateTitle: '候选', sourceTitle: '来源', sourceUrl: rawNewlineUrl }).sourceUrl).toBe(rawNewlineUrl);
    expect(() => prepareTopicExploration({ topic: '主题', mode: 'public_declaration', candidateTitle: '候选', sourceTitle: '来源', sourceUrl: rawNewlineUrl })).toThrow('invalid-topic-source-url');
    const unsafe = [
      'http://example.org', 'https://user:pass@example.org', 'https://127.0.0.1/page', 'https://[::1]/page',
      'https://service.internal/page', 'https://router.home.arpa/page', 'https://example.org:8443/page',
      'https://example.org/page?token=x', 'https://example.org/page#fragment', 'https://example.org\\@evil.test/page',
      ' https://example.org/page\n', 'https://example.org/page\u0001',
    ];
    for (const sourceUrl of unsafe) {
      expect(() => prepareTopicExploration({ topic: '主题', mode: 'public_declaration', candidateTitle: '候选', sourceTitle: '来源', sourceUrl })).toThrow();
    }
    expect(prepareTopicExploration({ topic: '主题', mode: 'public_declaration', candidateTitle: '候选', sourceTitle: '来源', sourceUrl: 'https://example.org:443/page' }).entries[0].source.sourceUrl).toBe('https://example.org:443/page');
  });

  it('canonicalizes only unreserved path escapes for source comparison', () => {
    const raw = 'https://public.example.org/a%7e/%2f/%41';
    const prepared = prepareTopicExploration({ topic: '主题', mode: 'public_declaration', candidateTitle: '候选', sourceTitle: '来源', sourceUrl: raw }).entries[0].source;
    expect(prepared.sourceUrl).toBe(raw);
    expect(prepared.canonicalUrl).toBe('https://public.example.org/a~/%2F/A');
    expect(prepareTopicExploration({ topic: '主题', mode: 'public_declaration', candidateTitle: '候选', sourceTitle: '来源', sourceUrl: 'https://public.example.org/a~/%2F/A' }).entries[0].source.canonicalUrl).toBe(prepared.canonicalUrl);
    expect(prepareTopicExploration({ topic: '主题', mode: 'public_declaration', candidateTitle: '候选', sourceTitle: '来源', sourceUrl: 'https://public.example.org/a~//A' }).entries[0].source.canonicalUrl).not.toBe(prepared.canonicalUrl);
    expect(publicTopicSourceIdentity({ sourceUrl: 'invalid', sourceKey: 'public:legacy-key' })).toBe('public:legacy-key');
  });

  it('uses the same URL identity in preview without merging different candidate titles', async () => {
    const preview = createFixtureAdapter();
    const base = { topic: '来源去重预览', mode: 'public_declaration', candidateTitle: '同一候选', sourceTitle: '手工来源', sourceUrl: 'https://public.example.org/page%7e' };
    expect(await preview.exploreTopic(base)).toMatchObject({ createdCount: 1, sourceAddedCount: 1, duplicateCount: 0 });
    const duplicate = await preview.exploreTopic({ ...base, sourceUrl: 'https://public.example.org/page~' });
    expect(duplicate).toMatchObject({ createdCount: 0, sourceAddedCount: 0, duplicateCount: 1 });
    expect(duplicate.candidates[0].sources).toHaveLength(1);
    expect(duplicate.candidates[0].sources[0].sourceUrl).toBe(base.sourceUrl);
    const otherTitle = await preview.exploreTopic({ ...base, candidateTitle: '不同标题', sourceUrl: 'https://public.example.org/page~' });
    expect(otherTitle).toMatchObject({ createdCount: 1, sourceAddedCount: 1, duplicateCount: 0 });
    expect(otherTitle.candidates[0].title).toBe('不同标题');
  });

  it('keeps Remote owner-only and leaves the preview explicitly synthetic', async () => {
    const calls = [];
    const connectorCalls = [];
    const store = {
      hasPublicTopicSearchCapability: () => true,
      db: { prepare: () => ({ all: () => [], get: () => ({ changes: 0, data_version: 1 }) }) },
      getWorkspaceOrganization: () => ({ agents: [], teamProposalAgents: [] }),
      getExecutionSettings: () => ({ maxConcurrent: 1 }), listAgentSessionUsages: () => [],
      listCards: () => [], listHandoffs: () => [], listUnassignedTargets: () => [], listProjectProgress: () => [], listReviewRequests: () => [],
      listExecutionPermissionRequests: () => [], listOsActionProposals: () => [], listNativeTextAuthorizations: () => [], listTopicCandidates: () => [], listModelTrialPreparations: () => [],
      getSyntheticArchiveDrill: () => null, getSyntheticReadMetadata: () => null, getSyntheticOfflineTrial: () => null,
      searchPublicTopicOnce: (input) => { connectorCalls.push(input); return { topic: input.topic, mode: 'public_connector', candidates: [] }; },
      exploreTopic: (input) => { calls.push(input); return { candidates: [] }; },
    };
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const guest = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.exploreTopic({ topic: '内容互动', mode: 'synthetic' })).rejects.toThrow('owner-required');
    await expect(guest.searchPublicTopicOnce({ topic: '内容互动' })).rejects.toThrow('owner-required');
    expect(calls).toEqual([]);
    expect(connectorCalls).toEqual([]);
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    expect(await owner.getWorkspace()).toMatchObject({ publicTopicSearchAvailable: true });
    const { store: defaultStore } = openStore();
    expect(defaultStore.hasPublicTopicSearchCapability()).toBe(false);
    const defaultOwner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, defaultStore, {});
    await expect(defaultOwner.searchPublicTopicOnce({ topic: '内容互动' })).rejects.toThrow('public-topic-search-unavailable');
    await expect(defaultOwner.searchPublicTopicOnce({ topic: '内容互动', extra: true })).rejects.toThrow('invalid-public-topic-search-request');
    expect(defaultStore.listTopicCandidates()).toEqual([]);
    await owner.exploreTopic({ topic: '内容互动', mode: 'synthetic' });
    expect(calls).toHaveLength(1);
    await owner.searchPublicTopicOnce({ topic: '内容互动' });
    expect(connectorCalls).toEqual([{ topic: '内容互动' }]);

    const adapter = createFixtureAdapter();
    const workspace = await adapter.getWorkspace();
    const receipt = await adapter.exploreTopic({ topic: '内容互动', mode: 'synthetic' });
    expect(receipt.candidates.every((candidate) => candidate.sources.every((source) => source.sourceType === 'synthetic'))).toBe(true);
    expect((await adapter.getWorkspace()).handoffs).toEqual(workspace.handoffs);
    const markup = renderToStaticMarkup(React.createElement(TopicExplorationPanel, {
      candidates: receipt.candidates,
      draft: { mode: 'public_declaration', topic: '仍保留的主题', candidateTitle: '', sourceTitle: '', sourceUrl: '', note: '' },
      onDraftChange() {}, onExplore: async () => receipt, busy: false,
    }));
    expect(markup).toContain('仍保留的主题');
    expect(markup).toContain('合成来源（合成示例）');
    expect(markup).toContain('此表单不联网请求或验证网址');
    expect(markup).toContain('待评估');

    const connectorMarkup = renderToStaticMarkup(React.createElement(TopicExplorationPanel, {
      candidates: [], publicTopicSearchAvailable: true,
      draft: { mode: 'public_connector', topic: '人工选择主题' }, busy: false, onDraftChange() {}, onExplore: async () => null,
    }));
    expect(connectorMarkup).toContain('Host 受控公开连接器');
    expect(connectorMarkup).toContain('手动检索此主题');
    expect(connectorMarkup).toContain('每次提交仍由 Host 按主题独立授权');
    expect(connectorMarkup).toContain('仅提交合成主题，不填真实资料');

    const unavailableMarkup = renderToStaticMarkup(React.createElement(TopicExplorationPanel, {
      candidates: [], publicTopicSearchAvailable: false,
      draft: { mode: 'public_connector', topic: '保留主题' }, busy: false, onDraftChange() {}, onExplore: async () => null,
    }));
    expect(unavailableMarkup).toContain('当前 Host 的公开主题连接器不可用');
    expect(unavailableMarkup).toContain('切换到本地合成目录');
    expect(unavailableMarkup).toContain('保留主题');
  });

  it('requires exact local synthetic-topic approval and stores bounded connector results once', async () => {
    const calls = [];
    const capability = {
      authorize: ({ topic }) => topic === '内容互动' ? approvalFor(topic) : null,
      search: async (request) => { calls.push(request); return [
        { title: '表达开场结构', sourceTitle: '公开指南', sourceUrl: 'https://public.example.org/guide' },
        { title: '受众需求拆分', sourceTitle: '公开研究页', sourceUrl: 'https://public.example.org/audience' },
      ]; },
    };
    const { store, stateDir } = openStore();
    expect(store.hasPublicTopicSearchCapability()).toBe(false);
    await expect(store.searchPublicTopicOnce({ topic: '内容互动' })).rejects.toThrow('public-topic-search-unavailable');
    expect(calls).toEqual([]);
    store.publicTopicSearchCapability = { ...capability, isAvailable: () => false };
    expect(store.hasPublicTopicSearchCapability()).toBe(false);
    await expect(store.searchPublicTopicOnce({ topic: '内容互动' })).rejects.toThrow('public-topic-search-unavailable');
    expect(calls).toEqual([]);
    store.publicTopicSearchCapability = capability;
    expect(store.hasPublicTopicSearchCapability()).toBe(true);
    for (const invalid of [{ topic: '内容互动', extra: true }, { topic: ' ' }, { topic: 'x'.repeat(121) }]) {
      await expect(store.searchPublicTopicOnce(invalid)).rejects.toThrow('invalid-public-topic-search-request');
    }
    expect(calls).toEqual([]);
    await expect(store.searchPublicTopicOnce({ topic: '未批准主题' })).rejects.toThrow('public-topic-search-not-approved');
    expect(calls).toEqual([]);

    const receipt = await store.searchPublicTopicOnce({ topic: '内容互动' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ approvalId: expect.stringMatching(/^topic-approval-/), topic: '内容互动', providerId: 'local-mock', allowedHosts: ['public.example.org'] });
    expect(receipt.createdCount).toBe(2);
    expect(receipt.candidates.every((candidate) => candidate.status === 'pending_evaluation')).toBe(true);
    expect(receipt.candidates.every((candidate) => candidate.sources[0].connectorReceipt.providerId === 'local-mock')).toBe(true);
    expect(await store.searchPublicTopicOnce({ topic: '内容互动' })).toMatchObject({ createdCount: 0, sourceAddedCount: 0, duplicateCount: 2 });
    expect(store.listTopicCandidates()).toHaveLength(2);

    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(reopened.listTopicCandidates()).toHaveLength(2);
    expect(reopened.listTopicCandidates().every((candidate) => candidate.sources[0].connectorReceipt.providerId === 'local-mock')).toBe(true);
    reopened.publicTopicSearchCapability = { authorize: ({ topic }) => approvalFor(topic, 'empty-mock'), search: async () => [] };
    expect(await reopened.searchPublicTopicOnce({ topic: '无结果主题' })).toMatchObject({ topic: '无结果主题', mode: 'public_connector', candidates: [], createdCount: 0, sourceAddedCount: 0, duplicateCount: 0 });
  });

  it('requires Host approval to classify a topic as synthetic only before consuming or searching', async () => {
    const { store } = openStore();
    const approvalId = 'topic-approval-synthetic-class';
    let inputClass;
    let calls = 0;
    const authorizeInputs = [];
    store.publicTopicSearchCapability = {
      authorize: (request) => {
        authorizeInputs.push(request);
        const approval = { approvalId, topic: request.topic, providerId: 'local-mock', allowedHosts: ['public.example.org'], expiresAt: Date.now() + 60_000 };
        return inputClass === undefined ? approval : { ...approval, inputClass };
      },
      search: async () => { calls++; return []; },
    };

    await expect(store.searchPublicTopicOnce({ topic: '人工提交主题' })).rejects.toThrow('public-topic-search-not-approved');
    expect(calls).toBe(0);
    for (inputClass of ['private', 'real']) {
      await expect(store.searchPublicTopicOnce({ topic: '人工提交主题' })).rejects.toThrow('public-topic-search-not-approved');
      expect(calls).toBe(0);
    }
    inputClass = 'synthetic_only';
    await expect(store.searchPublicTopicOnce({ topic: '人工提交主题', inputClass: 'synthetic_only' })).rejects.toThrow('invalid-public-topic-search-request');
    await expect(store.searchPublicTopicOnce({ topic: '人工提交主题' })).resolves.toMatchObject({ mode: 'public_connector', createdCount: 0 });
    expect(calls).toBe(1);
    expect(authorizeInputs).toEqual([{ topic: '人工提交主题' }, { topic: '人工提交主题' }, { topic: '人工提交主题' }, { topic: '人工提交主题' }]);
  });

  it('requires strict approval fields and reserves expired approval IDs before any transport', async () => {
    const { store } = openStore();
    let calls = 0;
    const valid = approvalFor('主题');
    const malformed = [
      { topic: '主题', providerId: 'local-mock', allowedHosts: ['public.example.org'], expiresAt: Date.now() + 60_000 },
      { ...valid, extra: true },
      { ...valid, expiresAt: 'tomorrow' },
    ];
    for (const approval of malformed) {
      store.publicTopicSearchCapability = { authorize: () => approval, search: async () => { calls++; return []; } };
      await expect(store.searchPublicTopicOnce({ topic: '主题' })).rejects.toThrow('public-topic-search-not-approved');
    }
    expect(calls).toBe(0);

    const expired = { ...approvalFor('主题'), expiresAt: Date.now() - 1 };
    store.publicTopicSearchCapability = { authorize: () => expired, search: async () => { calls++; return []; } };
    await expect(store.searchPublicTopicOnce({ topic: '主题' })).rejects.toThrow('public-topic-search-approval-expired');
    store.publicTopicSearchCapability = { authorize: () => ({ ...expired, expiresAt: Date.now() + 60_000 }), search: async () => { calls++; return []; } };
    await expect(store.searchPublicTopicOnce({ topic: '主题' })).rejects.toThrow('public-topic-search-approval-consumed');
    expect(calls).toBe(0);
  });

  it('consumes an approval across concurrent Stores and preserves it after transport failure and reopen', async () => {
    const { store, stateDir } = openStore();
    const approval = approvalFor('主题');
    let releaseSearch;
    let searchStarted;
    const started = new Promise((resolve) => { searchStarted = resolve; });
    let firstCalls = 0;
    let competingCalls = 0;
    store.publicTopicSearchCapability = {
      authorize: () => approval,
      search: () => {
        firstCalls++;
        searchStarted();
        return new Promise((resolve, reject) => { releaseSearch = () => reject(new Error('ambiguous transport result')); });
      },
    };
    const pending = store.searchPublicTopicOnce({ topic: '主题' });
    await started;

    const competing = openStore({}, stateDir).store;
    competing.publicTopicSearchCapability = {
      authorize: () => approval,
      search: async () => { competingCalls++; return []; },
    };
    await expect(competing.searchPublicTopicOnce({ topic: '主题' })).rejects.toThrow('public-topic-search-approval-consumed');
    expect(competingCalls).toBe(0);
    releaseSearch();
    await expect(pending).rejects.toThrow('public-topic-search-failed');
    expect(firstCalls).toBe(1);

    store.close();
    competing.close();
    const reopened = openStore({}, stateDir).store;
    reopened.publicTopicSearchCapability = {
      authorize: () => approval,
      search: async () => { competingCalls++; return []; },
    };
    await expect(reopened.searchPublicTopicOnce({ topic: '主题' })).rejects.toThrow('public-topic-search-approval-consumed');
    expect(competingCalls).toBe(0);
  });

  it('rejects cross-topic approval reuse and never refunds an invalid result', async () => {
    const { store } = openStore();
    const approval = approvalFor('主题甲');
    let calls = 0;
    store.publicTopicSearchCapability = {
      authorize: ({ topic }) => ({ ...approval, topic }),
      search: async () => { calls++; return []; },
    };
    await store.searchPublicTopicOnce({ topic: '主题甲' });
    await expect(store.searchPublicTopicOnce({ topic: '主题乙' })).rejects.toThrow('public-topic-search-approval-scope-mismatch');
    expect(calls).toBe(1);

    const invalidResultApproval = approvalFor('主题丙');
    let invalidResult = true;
    store.publicTopicSearchCapability = {
      authorize: () => invalidResultApproval,
      search: async () => {
        calls++;
        return invalidResult
          ? [{ title: '越界候选', sourceTitle: '越界来源', sourceUrl: 'https://outside.example.net/page' }]
          : [];
      },
    };
    await expect(store.searchPublicTopicOnce({ topic: '主题丙' })).rejects.toThrow('public-topic-search-host-not-allowed');
    invalidResult = false;
    await expect(store.searchPublicTopicOnce({ topic: '主题丙' })).rejects.toThrow('public-topic-search-approval-consumed');
    expect(calls).toBe(2);
  });

  it('rejects a mixed invalid or non-allowlisted batch without partial writes', async () => {
    for (const sourceUrl of ['http://public.example.org/page', 'https://outside.example.net/page']) {
      const { store } = openStore();
      store.publicTopicSearchCapability = {
        authorize: ({ topic }) => approvalFor(topic),
        search: async () => [
          { title: '安全候选', sourceTitle: '允许来源', sourceUrl: 'https://public.example.org/ok' },
          { title: '不安全候选', sourceTitle: '拒绝来源', sourceUrl },
        ],
      };
      await expect(store.searchPublicTopicOnce({ topic: '测试主题' })).rejects.toThrow();
      expect(store.listTopicCandidates()).toEqual([]);
    }
  });

  it('attaches a real connector receipt to a matching manual declaration without replacing its fields', async () => {
    const { store } = openStore();
    const declared = { topic: '内容互动', mode: 'public_declaration', candidateTitle: '表达开场结构', sourceTitle: '人工登记页面', sourceUrl: 'https://public.example.org/guide%7e', note: '人工说明' };
    store.exploreTopic(declared);
    const row = store.db.prepare('SELECT id,sources_json FROM workbench_topic_candidates WHERE title=?').get(declared.candidateTitle);
    const legacySources = JSON.parse(row.sources_json);
    legacySources[0].sourceKey = 'public:https://public.example.org/guide%7e';
    legacySources[0].canonicalUrl = 'https://public.example.org/guide%7e';
    store.db.prepare('UPDATE workbench_topic_candidates SET sources_json=? WHERE id=?').run(JSON.stringify(legacySources), row.id);
    store.publicTopicSearchCapability = {
      authorize: ({ topic }) => approvalFor(topic),
      search: async () => [{ title: '表达开场结构', sourceTitle: '连接器页面标题', sourceUrl: 'https://public.example.org/guide~' }],
    };
    const receipt = await store.searchPublicTopicOnce({ topic: '内容互动' });
    expect(receipt).toMatchObject({ createdCount: 0, sourceAddedCount: 0, duplicateCount: 0 });
    const source = receipt.candidates[0].sources[0];
    expect(source).toMatchObject({ sourceType: 'public_declared', sourceTitle: '人工登记页面', note: '人工说明', sourceUrl: declared.sourceUrl, canonicalUrl: 'https://public.example.org/guide%7e', sourceKey: 'public:https://public.example.org/guide%7e' });
    expect(source.connectorReceipt).toMatchObject({ providerId: 'local-mock', sourceTitle: '连接器页面标题' });
    const otherTitle = store.exploreTopic({ ...declared, candidateTitle: '另一个标题', sourceUrl: 'https://public.example.org/guide~' });
    expect(otherTitle).toMatchObject({ createdCount: 1, sourceAddedCount: 1, duplicateCount: 0 });
  });

  it('does not expose connector claims on manually submitted declarations', () => {
    const { store } = openStore();
    expect(() => store.exploreTopic({ topic: '内容互动', mode: 'public_declaration', candidateTitle: '表达开场结构', sourceTitle: '人工登记页面', sourceUrl: 'https://public.example.org/guide', connectorReceipt: { providerId: 'forged' } })).toThrow('invalid-topic-exploration-input');
  });

  it('keeps the authorized host set fixed even if the sender mutates its copy', async () => {
    const { store } = openStore();
    store.publicTopicSearchCapability = {
      authorize: ({ topic }) => approvalFor(topic),
      search: async ({ allowedHosts }) => {
        allowedHosts.push('outside.example.net');
        return [{ title: '越界候选', sourceTitle: '越界来源', sourceUrl: 'https://outside.example.net/page' }];
      },
    };
    await expect(store.searchPublicTopicOnce({ topic: '主题' })).rejects.toThrow('public-topic-search-host-not-allowed');
    expect(store.listTopicCandidates()).toEqual([]);
  });

  it('does not write if the store closes while the connector is running', async () => {
    const { store } = openStore();
    store.publicTopicSearchCapability = {
      authorize: ({ topic }) => approvalFor(topic),
      search: async () => {
        store.close();
        return [{ title: '候选', sourceTitle: '来源', sourceUrl: 'https://public.example.org/page' }];
      },
    };
    await expect(store.searchPublicTopicOnce({ topic: '主题' })).rejects.toThrow('public-topic-store-closed');
  });
});
