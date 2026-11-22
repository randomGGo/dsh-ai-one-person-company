import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { createDouyinProductActionAdapter } from '../src/client/douyin-product-action-adapter.mjs';
import { buildVideoTeamHandoffMarkdown } from '../src/client/DouyinObservationPanel.jsx';

const directories = [];
const apis = [];

afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Douyin observation preview API', () => {
  it('passes selected card and account identity through the DSH product-action adapter', async () => {
    const calls = [];
    const adapter = createDouyinProductActionAdapter((...args) => { calls.push(args); return Promise.resolve(null); });
    await adapter.getDouyinObservationState('card-a');
    await adapter.syncDouyinObservation('account-a');
    await adapter.listDouyinObservationSnapshots('account-a');
    await adapter.importDouyinObservation({ cardId: 'card-a', accountIdentity: null, kind: 'sample' });
    expect(calls).toEqual([
      ['getDouyinObservationState', 'card-a'],
      ['syncDouyinObservation', 'account-a'],
      ['listDouyinObservationSnapshots', 'account-a'],
      ['importDouyinObservation', { cardId: 'card-a', accountIdentity: null, kind: 'sample' }],
    ]);
  });

  it('keeps reads same-origin, persists only an injected reader snapshot, and creates one owner-bound handoff per draft', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-douyin-api-'));
    directories.push(stateDir);
    let reads = 0;
    let loginWindows = 0;
    const reader = ({ cardId }) => ({
      async openLogin() { loginWindows++; return { status: 'login_open' }; },
      async read() {
        reads++;
        return {
          status: 'ok', accountIdentity: 'synthetic-account-1', observedAt: new Date().toISOString(), worksCoverage: 'currently_rendered_cards_only',
          audience: { period: '2026-11-03 至 2026-11-09', metrics: { totalFollowers: '12' } },
          works: [{ workId: 'synthetic-work-1', title: '合成已发布作品', releaseDate: '2026-11-09', visibility: 'published', metrics: { playCount: '12' } }],
        };
      },
      async close() {},
      cardId,
    });
    const api = await createPreviewApi({ WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir, localTextExecutionEnv: {}, douyinObservationReader: reader });
    apis.push(api);
    const workspace = await api.call('getWorkspace', []);
    const card = workspace.cards.find((item) => item.responsibleAgentId && workspace.agents.some((agent) => agent.id === item.responsibleAgentId));
    expect(workspace.douyinObservationCapability).toBe(true);
    expect(loginWindows).toBe(0);
    await expect(api.call('getDouyinObservationState', [])).rejects.toThrow('same-origin-preview-required');
    await expect(api.call('listDouyinObservationSnapshots', [])).rejects.toThrow('same-origin-preview-required');

    expect((await api.callFromSameOriginPreview('probeDouyinAccount', [{ cardId: card.id }])).accountIdentity).toBe('synthetic-account-1');
    expect((await api.callFromSameOriginPreview('getDouyinObservationState', [card.id])).latestSnapshot).toBeNull();
    await api.callFromSameOriginPreview('bindDouyinAccount', [{ accountIdentity: 'synthetic-account-1', cardId: card.id, confirmed: true }]);
    expect((await api.callFromSameOriginPreview('syncDouyinObservationIfDue', ['synthetic-account-1'])).status).toBe('tracking_disabled');
    const sync = await api.callFromSameOriginPreview('syncDouyinObservation', ['synthetic-account-1']);
    expect(sync.snapshot.works).toHaveLength(1);
    expect((await api.callFromSameOriginPreview('listDouyinObservationSnapshots', ['synthetic-account-1']))).toHaveLength(1);
    const draft = await api.callFromSameOriginPreview('createDouyinVideoHandoffDraft', [{ snapshotId: sync.snapshot.id, work: { workId: 'synthetic-work-1' }, accountIdentity: 'synthetic-account-1' }]);

    const beforeCount = (await api.call('getWorkspace', [])).handoffs.length;
    const handoffInput = { goal: draft.goal, cardId: card.id, agentId: card.responsibleAgentId };
    await expect(api.callFromSameOriginPreview('createDouyinDraftHandoff', [{ draftId: draft.id, accountIdentity: 'synthetic-account-1', input: { ...handoffInput, agentId: 'not-the-card-owner' } }])).rejects.toThrow('douyin-handoff-card-owner-required');
    const otherCard = workspace.cards.find((item) => item.id !== card.id && item.responsibleAgentId);
    if (otherCard) await expect(api.callFromSameOriginPreview('createDouyinDraftHandoff', [{ draftId: draft.id, accountIdentity: 'synthetic-account-1', input: { goal: draft.goal, cardId: otherCard.id, agentId: otherCard.responsibleAgentId } }])).rejects.toThrow('douyin-handoff-account-card-mismatch');
    const [base] = await api.callFromSameOriginPreview('listDouyinObservationDrafts', ['synthetic-account-1']);
    const updated = await api.callFromSameOriginPreview('updateDouyinVideoHandoffDraft', [{ draftId: draft.id,
      accountIdentity: 'synthetic-account-1', expectedEditVersion: base.editVersion, changes: { hypotheses: ['新版假设'] } }]);
    await expect(api.callFromSameOriginPreview('createDouyinDraftHandoff', [{ draftId: draft.id, accountIdentity: 'synthetic-account-1',
      expectedEditVersion: base.editVersion, input: handoffInput }])).rejects.toThrow('douyin-video-draft-version-changed');
    expect((await api.call('getWorkspace', [])).handoffs).toHaveLength(beforeCount);
    const created = await api.callFromSameOriginPreview('createDouyinDraftHandoff', [{ draftId: draft.id,
      accountIdentity: 'synthetic-account-1', expectedEditVersion: updated.editVersion, input: handoffInput }]);
    const repeated = await api.callFromSameOriginPreview('createDouyinDraftHandoff', [{ draftId: draft.id, accountIdentity: 'synthetic-account-1', input: handoffInput }]);
    expect(repeated.id).toBe(created.id);
    expect((await api.call('getWorkspace', [])).handoffs).toHaveLength(beforeCount + 1);
    expect((await api.callFromSameOriginPreview('listDouyinObservationDrafts', ['synthetic-account-1'])).find((item) => item.id === draft.id).linkedHandoffId).toBe(created.id);
    expect(await api.callFromSameOriginPreview('getGoalWorkflow', [created.id])).toBeNull();
    const plan = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: created.id, action: 'plan', steps: [{ title: '检查公开数据', acceptance: '引用快照并标明统计口径。' }] }]);
    expect(plan.status).toBe('active');
    expect(reads).toBe(2);
    await api.callFromSameOriginPreview('enableDouyinTracking', [{ accountIdentity: 'synthetic-account-1', confirmed: true }]);
    expect(reads).toBe(3);
    expect((await api.callFromSameOriginPreview('syncDouyinObservationIfDue', ['synthetic-account-1'])).status).toBe('already_attempted_today');
    expect(reads).toBe(3);
    expect(loginWindows).toBe(0);
    await api.callFromSameOriginPreview('openDouyinLogin', [card.id]);
    expect(loginWindows).toBe(1);
  });

  it('keeps manual provenance and edits on the linked card, and leaves sample evidence out of normal handoffs', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-douyin-import-'));
    directories.push(stateDir);
    let reads = 0;
    const api = await createPreviewApi({
      WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir, localTextExecutionEnv: {},
      douyinObservationReader: { async read() { reads++; throw new Error('unneeded-reader'); } },
    });
    apis.push(api);
    const workspace = await api.call('getWorkspace', []);
    const [card, sampleCard] = workspace.cards.filter((item) => item.responsibleAgentId);
    const invoke = (method, ...args) => api.callFromSameOriginPreview(method, args);
    const request = {
      cardId: card.id,
      accountIdentity: null,
      kind: 'manual',
      data: {
        sourceLabel: '合成验证用来源甲',
        observedAt: '2025-02-08T12:30:00+08:00',
        audiencePeriod: '2025-02-01 至 2025-02-07',
        audience: { netFollowerChange: -2, totalFollowers: 0 },
        works: [{ workId: 'manual-test-work', title: '合成公开作品', releaseDate: '2025-02-07', metrics: { playCount: 753, completionRate: 24.5 } }],
      },
    };
    await expect(api.call('importDouyinObservation', [request])).rejects.toThrow('same-origin-preview-required');
    await expect(invoke('importDouyinObservation', { ...request, data: { ...request.data, audiencePeriod: '2025-02-01 至 2025-02-06' } })).rejects.toThrow('douyin-import-period-invalid');
    await expect(invoke('importDouyinObservation', { ...request, data: { ...request.data, audience: { followersLost: -1 } } })).rejects.toThrow('douyin-import-metric-invalid');
    expect((await invoke('getDouyinObservationState', card.id)).binding).toBeNull();
    const { snapshot, duplicate } = await invoke('importDouyinObservation', request);
    const accountIdentity = snapshot.accountIdentity;
    expect(duplicate).toBe(false);
    expect(snapshot).toMatchObject({
      source: { kind: 'manual', label: request.data.sourceLabel },
      observedAt: '2025-02-08T04:30:00.000Z', worksCoverage: 'imported_rows_only',
      quality: 'partial', audience: { totalFollowers: '0', netFollowerChange: '-2' },
    });
    expect(snapshot.audience.followersLost).toBeUndefined();
    expect(await invoke('importDouyinObservation', request)).toEqual({ snapshot, duplicate: true });
    await expect(invoke('importDouyinObservation', { ...request, data: { ...request.data, sourceLabel: '不同输入' } })).rejects.toThrow('douyin-import-binding-changed');
    await expect(invoke('importDouyinObservation', { ...request, cardId: sampleCard.id, accountIdentity })).rejects.toThrow('douyin-import-binding-changed');
    const state = await invoke('getDouyinObservationState', card.id);
    expect(state.binding).toMatchObject({ trackingEnabled: false, lastSnapshotId: null });
    expect(state.latestSnapshot).toEqual(snapshot);
    expect((await invoke('syncDouyinObservation', accountIdentity)).status).toBe('local_import');
    await expect(invoke('enableDouyinTracking', { accountIdentity, confirmed: true })).rejects.toThrow('douyin-local-import-only');

    const draft = await invoke('createDouyinVideoHandoffDraft', { snapshotId: snapshot.id, work: { workId: 'manual-test-work' }, accountIdentity });
    await expect(invoke('updateDouyinVideoHandoffDraft', { draftId: draft.id, accountIdentity, changes: { evidence: {} } })).rejects.toThrow('douyin-video-draft-field-readonly');
    const edited = await invoke('updateDouyinVideoHandoffDraft', { draftId: draft.id, accountIdentity, changes: { script: '开头直接展示镜头结果。\n\n再解释步骤。' } });
    const markdown = buildVideoTeamHandoffMarkdown(edited);
    expect(markdown).toContain('手工导入');
    expect(markdown).toContain(request.data.audiencePeriod);
    expect(markdown).toContain(edited.script);
    for (const internal of [snapshot.id, accountIdentity, snapshot.source.label, 'manual-test-work', '753']) expect(markdown).not.toContain(internal);
    const handoff = await invoke('createDouyinDraftHandoff', { draftId: draft.id, accountIdentity, input: { goal: draft.goal, cardId: card.id, agentId: card.responsibleAgentId } });
    expect(await invoke('getDouyinHandoffEvidence', handoff.id)).toMatchObject({
      handoffId: handoff.id,
      draft: { linkedHandoffId: handoff.id, editVersion: edited.editVersion, script: edited.script,
        evidence: { snapshotId: snapshot.id, source: snapshot.source } },
    });

    const baseline = (await invoke('importDouyinObservation', {
      ...request, accountIdentity, data: {
        sourceLabel: '更早的合成记录', observedAt: '2025-02-07T12:30:00+08:00', audiencePeriod: '2025-01-31 至 2025-02-06',
        audience: {}, works: [{ title: '基线作品', releaseDate: '2025-02-06', metrics: { likeCount: 3 } }],
      },
    })).snapshot;
    expect((await invoke('getDouyinObservationState', card.id)).latestSnapshot.id).toBe(snapshot.id);
    const trial = await invoke('createDouyinVideoTrialRecord', {
      accountIdentity, confirmedPublished: true,
      trialSnapshotId: snapshot.id, trialWork: snapshot.works[0], trialPublishedAt: '2025-02-07T12:30:00+08:00',
      baselineSnapshotId: baseline.id, baselineWork: baseline.works[0], baselinePublishedAt: '2025-02-06T12:30:00+08:00',
    });
    expect(trial.draft.evidence).toMatchObject({
      comparability: 'not_aligned', comparisonReason: 'missing_shared_metric',
      trialSource: snapshot.source, baselineSource: baseline.source,
    });

    const sample = (await invoke('importDouyinObservation', { cardId: sampleCard.id, accountIdentity: null, kind: 'sample' })).snapshot;
    expect(sample.source.kind).toBe('sample');
    const sampleDraft = await invoke('createDouyinVideoHandoffDraft', { snapshotId: sample.id, work: sample.works[0], accountIdentity: sample.accountIdentity });
    expect(buildVideoTeamHandoffMarkdown(sampleDraft)).toContain('合成演练数据');
    await expect(invoke('createDouyinDraftHandoff', {
      draftId: sampleDraft.id, accountIdentity: sample.accountIdentity,
      input: { goal: sampleDraft.goal, cardId: sampleCard.id, agentId: sampleCard.responsibleAgentId },
    })).rejects.toThrow('douyin-sample-handoff-not-allowed');
    expect((await api.call('getWorkspace', [])).handoffs).toHaveLength(workspace.handoffs.length + 1);
    expect(reads).toBe(0);
  });
});
