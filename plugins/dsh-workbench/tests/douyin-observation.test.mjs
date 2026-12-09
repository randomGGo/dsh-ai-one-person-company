import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createDouyinObservationService } from '../src/host/douyin-observation.mjs';
import { captureOperatingTaskScope, createOperationsWorkspaceActions, operatingSourceBlocker } from '../src/host/operations-workspace.mjs';
import { sortOwnerAttention } from '../src/shared/operations-workspace.mjs';
import { buildVideoTeamHandoffMarkdown, downloadVideoTeamHandoffMarkdown } from '../src/client/DouyinObservationPanel.jsx';

const directories = [];
const stores = [];

function openStore(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-douyin-observation-'))) {
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return store;
}

function validRead(accountIdentity, observedAt = '2026-11-10T04:00:00.000Z') {
  return {
    status: 'ok', accountIdentity, observedAt, worksCoverage: 'currently_rendered_cards_only',
    audience: {
      period: '2026-11-03 至 2026-11-09',
      metrics: { totalFollowers: '1,200', netFollowerChange: '0', followersGained: '5' },
    },
    works: [
      { workId: 'work-published', title: '已发布作品', releaseDate: '2026-11-09', visibility: 'published', metrics: { playCount: '0', likeCount: '2' } },
      { workId: 'work-private', title: '私密作品', releaseDate: '2026-11-09', visibility: 'private', metrics: { playCount: '999' } },
      { workId: 'work-unknown', title: '状态不明作品', releaseDate: '2026-11-09', visibility: null, metrics: { playCount: '888' } },
    ],
  };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Douyin observation service', () => {
  it('repairs a legacy automatic-attempt index once and leaves the current index untouched on restart', () => {
    const store = openStore();
    const reader = () => { throw new Error('reader was called during startup'); };
    createDouyinObservationService({ store, reader });
    const indexName = 'idx_workbench_preview_douyin_auto_day';
    store.db.exec(`DROP INDEX ${indexName};
      CREATE INDEX ${indexName} ON workbench_preview_douyin_sync_attempts(attempt_day);`);
    const insertAttempt = store.db.prepare(`INSERT INTO workbench_preview_douyin_sync_attempts
      (attempt_id,attempt_day,account_identity,attempt_kind,status,started_at)
      VALUES (?, '2026-11-10', ?, ?, 'ok', '2026-11-10T04:00:00.000Z')`);
    insertAttempt.run('first-auto', 'account-a', 'auto');
    createDouyinObservationService({ store, reader });
    expect(() => insertAttempt.run('same-auto', 'account-a', 'auto')).toThrow(/UNIQUE constraint failed/);
    expect(insertAttempt.run('other-auto', 'account-b', 'auto').changes).toBe(1);
    expect(insertAttempt.run('same-manual', 'account-a', 'manual').changes).toBe(1);
    const schemaVersion = () => store.db.prepare('PRAGMA schema_version').get().schema_version;
    const beforeRestart = schemaVersion();
    createDouyinObservationService({ store, reader });
    expect(schemaVersion()).toBe(beforeRestart);
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_preview_douyin_sync_attempts').get().count).toBe(3);
  });

  it('keeps the legacy index if existing duplicates prevent replacement', () => {
    const store = openStore();
    const reader = () => { throw new Error('reader was called during startup'); };
    createDouyinObservationService({ store, reader });
    const indexName = 'idx_workbench_preview_douyin_auto_day';
    store.db.exec(`DROP INDEX ${indexName};
      CREATE INDEX ${indexName} ON workbench_preview_douyin_sync_attempts(attempt_day);
      INSERT INTO workbench_preview_douyin_sync_attempts
        (attempt_id,attempt_day,account_identity,attempt_kind,status,started_at)
      VALUES ('first','2026-11-10','account-a','auto','ok','2026-11-10T04:00:00.000Z'),
        ('second','2026-11-10','account-a','auto','ok','2026-11-10T04:00:00.000Z');`);
    const schema = () => store.db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(indexName);
    const legacyIndex = schema();
    expect(() => createDouyinObservationService({ store, reader })).toThrow(/UNIQUE constraint failed/);
    expect(schema()).toEqual(legacyIndex);
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_preview_douyin_sync_attempts').get().count).toBe(2);
  });

  it('probes without saving statistics, binds only a recent identity, preserves last-good data, and makes an evidence-linked draft on request', async () => {
    const store = openStore();
    let clock = new Date('2026-11-10T04:00:00.000Z');
    let nextRead = validRead('douyin-account-a');
    const reads = [];
    const reader = {
      async read(input) { reads.push(input); return structuredClone(nextRead); },
      async openLogin() { return { status: 'login_open' }; },
      resetIdentityGuard() {},
    };
    const service = createDouyinObservationService({ store, reader, now: () => new Date(clock) });

    const probe = await service.probeAccount();
    expect(probe).toMatchObject({ status: 'ok', accountIdentity: 'douyin-account-a' });
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_preview_douyin_snapshots').get().count).toBe(0);
    expect(() => service.bindAccount({ accountIdentity: 'typed-other-account', confirmed: true })).toThrow('douyin-recent-account-probe-required');
    expect(service.bindAccount({ accountIdentity: probe.accountIdentity, confirmed: true }).trackingEnabled).toBe(false);

    const manual = await service.sync();
    expect(manual.status).toBe('ok');
    expect(reads[1]).toMatchObject({ expectedAccountIdentity: 'douyin-account-a', selectedWork: null });
    expect(manual.snapshot.quality).toBe('partial');
    expect(manual.snapshot.audience).toEqual({ totalFollowers: '1,200', netFollowerChange: '0', followersGained: '5' });
    expect(manual.snapshot.works).toHaveLength(1);
    expect(manual.snapshot.works[0].workId).toBe('work-published');

    const draft = service.createVideoHandoffDraft({ snapshotId: manual.snapshot.id, work: { workId: 'work-published' } });
    expect(draft).toMatchObject({ evidenceQuality: 'insufficient_baseline', evidence: { snapshotId: manual.snapshot.id, workId: 'work-published' } });
    expect(draft.facts).toContainEqual({ scope: 'video', metric: 'playCount', value: '0', sourceSnapshotId: manual.snapshot.id, observedAt: manual.snapshot.observedAt });
    expect(draft.facts).toContainEqual({ scope: 'account_7_day', metric: 'totalFollowers', value: '1,200', sourceSnapshotId: manual.snapshot.id, observedAt: manual.snapshot.observedAt, period: manual.snapshot.audiencePeriod });
    expect(draft.hypotheses[0]).toContain('尚不能判断');
    expect(draft.acceptance.join('\n')).toContain('发布后时长');
    expect(draft.roleGuidance).toMatchObject({ projectLead: expect.stringContaining('不自动发布'), escalateToCeoWhen: expect.stringContaining('新增预算') });
    expect(() => service.updateVideoHandoffDraft({ draftId: draft.id, changes: { facts: [] } })).toThrow('douyin-video-draft-field-readonly');
    const base = service.getVideoHandoffDraft(draft.id);
    const updated = service.updateVideoHandoffDraft({ draftId: draft.id, expectedEditVersion: base.editVersion, changes: { hypotheses: ['待验证假设'] } });
    expect(updated.hypotheses).toEqual(['待验证假设']);
    expect(updated.editVersion).not.toBe(base.editVersion);
    expect(() => service.updateVideoHandoffDraft({ draftId: draft.id, expectedEditVersion: base.editVersion,
      changes: { hypotheses: ['旧版本编辑'] } })).toThrow('douyin-video-draft-version-changed');
    expect(() => service.linkDraftToHandoff({ draftId: draft.id, expectedEditVersion: base.editVersion,
      handoffId: 'saved-handoff-1' })).toThrow('douyin-video-draft-version-changed');
    expect(service.linkDraftToHandoff({ draftId: draft.id, expectedEditVersion: updated.editVersion, handoffId: 'saved-handoff-1' }).linkedHandoffId).toBe('saved-handoff-1');
    expect(service.getLinkedHandoffEvidence('saved-handoff-1')).toMatchObject({ handoffId: 'saved-handoff-1', draft: { id: draft.id, linkedHandoffId: 'saved-handoff-1', evidence: { snapshotId: manual.snapshot.id } } });
    expect(service.getLinkedHandoffEvidence(draft.id)).toBeNull();
    expect(service.getLinkedHandoffEvidence('another-task')).toBeNull();

    service.enableTracking({ confirmed: true });
    expect((await service.syncIfDue()).status).toBe('ok');
    expect((await service.syncIfDue()).status).toBe('already_attempted_today');
    expect(store.db.prepare("SELECT count(*) AS count FROM workbench_preview_douyin_sync_attempts WHERE attempt_kind='auto'").get().count).toBe(1);

    const lastGoodId = service.getState().latestSnapshot.id;
    const lastSuccessAt = service.getState().binding.lastSuccessAt;
    nextRead = { status: 'login_required' };
    expect((await service.sync()).status).toBe('login_required');
    expect(service.getState().latestSnapshot.id).toBe(lastGoodId);
    expect(service.getState().binding.lastSuccessAt).toBe(lastSuccessAt);
    expect(service.listSnapshots()).toHaveLength(2);

    nextRead = validRead('douyin-account-b');
    expect((await service.sync()).status).toBe('account_changed');
    expect(service.getState().latestSnapshot.id).toBe(lastGoodId);
    service.clearAccountBinding({ confirmed: true });
    expect(service.getState().binding).toBeNull();
    expect(service.listSnapshots()).toEqual([]);
    expect(service.getLinkedHandoffEvidence('saved-handoff-1')?.draft.id).toBe(draft.id);
    await service.probeAccount();
    expect(service.bindAccount({ accountIdentity: 'douyin-account-b', confirmed: true }).accountIdentity).toBe('douyin-account-b');
    expect(service.listSnapshots()).toEqual([]);
    expect(service.getLinkedHandoffEvidence('saved-handoff-1')?.draft.evidence.accountIdentity).toBe('douyin-account-a');
  });

  it('keeps trial observations separate from account seven-day metrics and marks missing or unaligned baselines', async () => {
    const store = openStore();
    let clock = new Date('2026-11-10T04:00:00.000Z');
    let nextRead = validRead('douyin-account-a', clock.toISOString());
    nextRead.works = [{ workId: 'baseline-work', title: '基线作品', releaseDate: '2026-11-09', visibility: 'published', metrics: { playCount: '100', likeCount: '10' } }];
    const reader = { async read() { return structuredClone(nextRead); } };
    const service = createDouyinObservationService({ store, reader, now: () => new Date(clock) });
    const probe = await service.probeAccount();
    service.bindAccount({ accountIdentity: probe.accountIdentity, confirmed: true });
    const baseline = await service.sync();

    clock = new Date('2026-11-11T04:00:00.000Z');
    nextRead = validRead('douyin-account-a', clock.toISOString());
    nextRead.works = [{ workId: 'trial-work', title: '试验作品', releaseDate: '2026-11-10', visibility: 'published', metrics: { playCount: '120', likeCount: '14' } }];
    const trial = await service.sync();
    const aligned = service.createVideoTrialRecord({
      confirmedPublished: true,
      baselineSnapshotId: baseline.snapshot.id,
      baselineWork: { workId: 'baseline-work' },
      baselinePublishedAt: '2026-11-09T04:00:00.000Z',
      trialSnapshotId: trial.snapshot.id,
      trialWork: { workId: 'trial-work' },
      trialPublishedAt: '2026-11-10T04:00:00.000Z',
    });
    expect(aligned.record).toMatchObject({ comparability: 'comparable', baseline: { snapshotId: baseline.snapshot.id, hoursSincePublish: 24 }, trial: { snapshotId: trial.snapshot.id, hoursSincePublish: 24 } });
    expect(aligned.draft.evidence).toMatchObject({ baselineSnapshotId: baseline.snapshot.id, trialSnapshotId: trial.snapshot.id, comparability: 'comparable' });
    expect(aligned.draft.facts.some((fact) => fact.scope === 'account_7_day')).toBe(true);
    expect(aligned.draft.acceptance.join('\n')).toContain('不宣称因果');

    const exactHourBoundary = service.createVideoTrialRecord({
      confirmedPublished: true, baselineSnapshotId: baseline.snapshot.id,
      baselineWork: { workId: 'baseline-work' }, baselinePublishedAt: '2026-11-09T05:00:00.000Z',
      trialSnapshotId: trial.snapshot.id, trialWork: { workId: 'trial-work' }, trialPublishedAt: '2026-11-10T04:00:00.000Z',
    });
    expect(exactHourBoundary.record.comparability).toBe('comparable');

    const missingBaseline = service.createVideoTrialRecord({ confirmedPublished: true, trialSnapshotId: trial.snapshot.id, trialWork: { workId: 'trial-work' }, trialPublishedAt: '2026-11-10T04:00:00.000Z' });
    expect(missingBaseline.record.comparability).toBe('baseline_missing');
    const misaligned = service.createVideoTrialRecord({
      confirmedPublished: true,
      baselineSnapshotId: baseline.snapshot.id,
      baselineWork: { workId: 'baseline-work' },
      baselinePublishedAt: '2026-11-09T05:00:01.000Z',
      trialSnapshotId: trial.snapshot.id,
      trialWork: { workId: 'trial-work' },
      trialPublishedAt: '2026-11-10T04:00:00.000Z',
    });
    expect(misaligned.record.comparability).toBe('not_aligned');
    expect(service.listVideoTrialRecords()).toHaveLength(4);
  });

  it('recovers an interrupted read without an automatic same-day retry while allowing explicit manual recovery', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-douyin-observation-recovery-'));
    directories.push(stateDir);
    let clock = new Date('2026-11-10T04:00:00.000Z');
    let readCount = 0;
    const reader = { async read() { readCount += 1; return validRead('douyin-account-a', clock.toISOString()); }, resetIdentityGuard() {} };
    const firstStore = openStore(stateDir);
    const first = createDouyinObservationService({ store: firstStore, reader, now: () => new Date(clock) });
    const probe = await first.probeAccount();
    first.bindAccount({ accountIdentity: probe.accountIdentity, confirmed: true });
    first.enableTracking({ confirmed: true });
    readCount = 0;
    firstStore.db.prepare(`INSERT INTO workbench_preview_douyin_sync_attempts (attempt_id,attempt_day,account_identity,attempt_kind,status,started_at)
      VALUES ('crashed-auto-attempt','2026-11-10','douyin-account-a','auto','reading',?)`).run(clock.toISOString());
    firstStore.db.prepare("UPDATE workbench_preview_douyin_binding SET last_status='reading',last_attempt_day='2026-11-10' WHERE singleton=1").run();
    firstStore.close(); stores.splice(stores.indexOf(firstStore), 1);

    const reopenedStore = openStore(stateDir);
    const reopened = createDouyinObservationService({ store: reopenedStore, reader, now: () => new Date(clock) });
    expect(reopened.getState().binding.lastStatus).toBe('interrupted');
    expect((await reopened.syncIfDue()).status).toBe('backoff');
    expect(readCount).toBe(0);
    expect((await reopened.sync()).status).toBe('ok');
    expect(readCount).toBe(1);
    clock = new Date('2026-11-11T04:00:00.000Z');
    expect((await reopened.syncIfDue()).status).toBe('ok');
    expect(readCount).toBe(2);
  });

  it('isolates bound accounts, card scope, and automatic daily attempts', async () => {
    const store = openStore();
    const clock = new Date('2026-11-10T04:00:00.000Z');
    const reads = [];
    const readerFactory = ({ cardId }) => ({
      async read(input = {}) {
        reads.push({ cardId, selectedWork: input.selectedWork ?? null });
        return validRead(cardId === 'card-a' ? 'douyin-account-a' : 'douyin-account-b', clock.toISOString());
      },
    });
    const service = createDouyinObservationService({ store, reader: readerFactory, now: () => new Date(clock) });

    const probeA = await service.probeAccount({ cardId: 'card-a' });
    const probeB = await service.probeAccount({ cardId: 'card-b' });
    service.bindAccount({ accountIdentity: probeA.accountIdentity, cardId: 'card-a', confirmed: true });
    service.bindAccount({ accountIdentity: probeB.accountIdentity, cardId: 'card-b', confirmed: true });
    expect(() => service.bindAccount({ accountIdentity: probeB.accountIdentity, cardId: 'card-a', confirmed: true })).toThrow('douyin-account-already-bound-to-card');
    service.setSelectedWork({ workId: 'work-published' }, probeA.accountIdentity);
    expect(service.getState(probeA.accountIdentity).binding.selectedWork).toEqual({ workId: 'work-published' });
    expect(service.getState(probeB.accountIdentity).binding.selectedWork).toBeNull();
    service.enableTracking({ accountIdentity: probeA.accountIdentity, confirmed: true });
    service.enableTracking({ accountIdentity: probeB.accountIdentity, confirmed: true });

    expect(service.getState(null, 'card-a').binding.accountIdentity).toBe('douyin-account-a');
    expect(service.getState(null, 'card-b').binding.accountIdentity).toBe('douyin-account-b');
    expect(service.getState('douyin-account-a', 'card-b').binding).toBeNull();
    const syncA = await service.syncIfDue('douyin-account-a');
    const syncB = await service.syncIfDue('douyin-account-b');
    expect(syncA.snapshot.accountIdentity).toBe('douyin-account-a');
    expect(syncB.snapshot.accountIdentity).toBe('douyin-account-b');
    expect(reads.find((item) => item.cardId === 'card-a' && item.selectedWork)?.selectedWork).toEqual({ workId: 'work-published' });
    expect(reads.find((item) => item.cardId === 'card-b' && item.selectedWork)).toBeUndefined();
    expect((await service.syncIfDue('douyin-account-a')).status).toBe('already_attempted_today');
    expect(() => service.createVideoHandoffDraft({ accountIdentity: 'douyin-account-b', snapshotId: syncA.snapshot.id, work: { workId: 'work-published' } })).toThrow('douyin-snapshot-not-found');
    service.disableTracking('douyin-account-a');
    expect(service.getState('douyin-account-a').binding.trackingEnabled).toBe(false);
    expect(service.getState('douyin-account-b').binding.trackingEnabled).toBe(true);
    expect(service.listSnapshots(30, 'douyin-account-a')).toHaveLength(1);
    expect(service.listSnapshots(30, 'douyin-account-b')).toHaveLength(1);
    expect(reads.filter((item) => item.cardId === 'card-a')).toHaveLength(2);
    expect(reads.filter((item) => item.cardId === 'card-b')).toHaveLength(2);
  });

  it('keeps project observations through disable, same-account recovery, and account replacement with separate five-field history', async () => {
    const store = openStore();
    const operations = createOperationsWorkspaceActions({ store, requireOwner() {} });
    const { card } = await operations.createOperatingProject({ requestId: randomUUID(), name: '合成抖音生命周期项目', preset: 'general' });
    const owner = await store.createAgent({ name: '合成抖音项目负责人' });
    store.saveCard({ ...card, responsibleAgentId: owner.id });
    await operations.addOperatingProjectCapability({ cardId: card.id, capability: 'douyin' });
    const attention = operations.listOperatingSourceAttention;
    let clock = new Date('2026-12-09T04:00:00.000Z');
    let accountIdentity = 'synthetic-account-a';
    let failure = null;
    let suppliedWorks = null;
    const reads = [];
    const reader = {
      async read(input = {}) {
        reads.push({ ...input });
        if (failure) return { status: failure };
        return {
          status: 'ok', accountIdentity, observedAt: clock.toISOString(),
          worksCoverage: input.latestThree ? 'latest_three_published_visible' : 'currently_rendered_cards_only',
          audience: validRead(accountIdentity).audience,
          works: suppliedWorks ?? [1, 2, 3, 4, 5].map(day => ({
            workId: `work-${day}`, title: `合成作品 ${day}`, releaseDate: `2026-12-0${day}`, visibility: 'published',
            metrics: { playCount: String(day * 10), followersGained: String(day), favoriteCount: String(day + 1), shareCount: String(day + 2), commentCount: String(day + 3), likeCount: '99' },
          })),
        };
      },
      resetIdentityGuard() {},
    };
    const service = createDouyinObservationService({ store, reader, now: () => new Date(clock) });
    const firstProbe = await service.probeAccount({ cardId: card.id });
    const firstBinding = service.bindAccount({ accountIdentity: firstProbe.accountIdentity, cardId: card.id, confirmed: true });
    const firstRead = await service.refreshProjectDouyin(card.id);
    expect(firstRead.snapshot.works.map(work => work.workId)).toEqual(['work-5', 'work-4', 'work-3']);
    expect(firstRead.snapshot.works[0].metrics).toEqual({ playCount: '50', followersGained: '5', favoriteCount: '6', shareCount: '7', commentCount: '8' });
    const firstSnapshotId = firstRead.snapshot.id;
    const lastSuccessAt = service.getState(null, card.id).binding.lastSuccessAt;

    service.setProjectDouyinEnabled({ cardId: card.id, enabled: false });
    const readsAtDisable = reads.length;
    expect((await service.refreshProjectDouyin(card.id)).status).toBe('tracking_disabled');
    expect(reads).toHaveLength(readsAtDisable);
    expect(service.getProjectDouyin(card.id)).toMatchObject({ disabled: true, binding: { accountIdentity, lastSuccessAt } });
    expect(service.getProjectDouyin(card.id).history[0].id).toBe(firstSnapshotId);
    expect(attention()).toEqual([]);

    service.setProjectDouyinEnabled({ cardId: card.id, enabled: true });
    clock = new Date('2026-12-10T03:00:00.000Z');
    failure = 'login_required';
    expect((await service.refreshProjectDouyin(card.id)).status).toBe('login_required');
    expect(service.getProjectDouyin(card.id)).toMatchObject({ disabled: false,
      binding: { accountIdentity, lastStatus: 'login_required', lastSuccessAt } });
    expect(service.getProjectDouyin(card.id).history[0].id).toBe(firstSnapshotId);

    const [needsOwner] = attention();
    expect(needsOwner).toMatchObject({ cardId: card.id, source: 'douyin', severity: 'red', reason: 'login_required' });
    expect(sortOwnerAttention(attention()).map(item => item.id)).toEqual([needsOwner.id]);
    operations.setOperationsAttentionVisibility({ issueId: needsOwner.id, action: 'ignore' });
    const ignored = new Set(operations.listOperationsAttentionVisibility().filter(item => item.action === 'ignore').map(item => item.issueId));
    expect(sortOwnerAttention(attention(), ignored)).toEqual([]);
    clock = new Date('2026-12-10T03:30:00.000Z');
    failure = 'read_error';
    expect((await service.refreshProjectDouyin(card.id)).status).toBe('read_error');
    expect(attention()).toMatchObject([{ id: needsOwner.id, cardId: card.id, severity: 'yellow', startedAt: needsOwner.startedAt }]);
    expect(sortOwnerAttention(attention())).toEqual([]);

    failure = null;
    clock = new Date('2026-12-10T04:00:00.000Z');
    const reconnectedProbe = await service.probeAccount({ cardId: card.id });
    const reconnected = service.bindAccount({ accountIdentity: reconnectedProbe.accountIdentity, cardId: card.id, confirmed: true });
    expect(reconnected.accountIdentity).toBe(firstBinding.accountIdentity);
    expect(service.listSnapshots(30, firstBinding.accountIdentity).map(item => item.id)).toEqual([firstSnapshotId]);
    expect(attention()).toMatchObject([{ id: needsOwner.id, severity: 'yellow', resolvedAt: null }]);

    const ordinaryRead = await service.sync(firstBinding.accountIdentity);
    expect(ordinaryRead).toMatchObject({ status: 'ok', snapshot: { worksCoverage: 'currently_rendered_cards_only' } });
    expect(service.getProjectDouyin(card.id).observedSnapshot.id).toBe(firstSnapshotId);
    expect(attention()).toMatchObject([{ id: needsOwner.id, severity: 'yellow', resolvedAt: null }]);

    clock = new Date('2026-12-10T04:30:00.000Z');
    const recoveredRead = await service.refreshProjectDouyin(card.id);
    expect(recoveredRead.status).toBe('ok');
    expect(service.getProjectDouyin(card.id).history.filter(item => item.accountIdentity === firstBinding.accountIdentity)).toHaveLength(2);
    clock = new Date('2026-12-10T04:45:00.000Z');
    expect((await service.sync(firstBinding.accountIdentity)).status).toBe('ok');
    expect(attention()).toMatchObject([{ id: needsOwner.id, severity: 'green', resolvedAt: recoveredRead.snapshot.observedAt,
      evidence: { id: recoveredRead.snapshot.id, kind: 'douyin-works', capturedAt: recoveredRead.snapshot.observedAt } }]);
    operations.setOperationsAttentionVisibility({ issueId: needsOwner.id, action: 'collapse' });
    expect(attention()).toMatchObject([{ id: needsOwner.id, severity: 'green', visibility: 'collapse' }]);

    accountIdentity = 'synthetic-account-b';
    const changedProbe = await service.probeAccount({ cardId: card.id });
    expect(changedProbe.accountIdentity).toBe('synthetic-account-b');
    expect(() => service.bindAccount({ accountIdentity: changedProbe.accountIdentity, cardId: card.id, confirmed: true }))
      .toThrow('douyin-card-already-has-account');
    service.clearAccountBinding({ accountIdentity: firstBinding.accountIdentity, confirmed: true });
    expect(service.getProjectDouyin(card.id)).toMatchObject({ binding: null });
    expect(service.getProjectDouyin(card.id).history.filter(item => item.accountIdentity === firstBinding.accountIdentity)).toHaveLength(2);
    const replacementProbe = await service.probeAccount({ cardId: card.id });
    service.bindAccount({ accountIdentity: replacementProbe.accountIdentity, cardId: card.id, confirmed: true });
    const replacementRead = await service.refreshProjectDouyin(card.id);
    expect(replacementRead.snapshot.accountIdentity).toBe('synthetic-account-b');
    const project = service.getProjectDouyin(card.id);
    expect(project.binding.accountIdentity).toBe('synthetic-account-b');
    expect(project.history.filter(item => item.accountIdentity === 'synthetic-account-a')).toHaveLength(2);
    expect(project.history.filter(item => item.accountIdentity === 'synthetic-account-b')).toHaveLength(1);
    expect(project.history.find(item => item.accountIdentity === 'synthetic-account-a').works[0].metrics)
      .toEqual({ playCount: '50', followersGained: '5', favoriteCount: '6', shareCount: '7', commentCount: '8' });

    const sameDay = [
      { workId: 'early', releaseTime: '08:25' },
      { workId: 'late', releaseTime: '16:20' },
      { workId: 'noon', releaseTime: '12:20' },
      { workId: 'morning', releaseTime: '10:15' },
    ].map(work => ({ ...work, title: work.workId, releaseDate: '2026-12-10', visibility: 'published', metrics: { playCount: '0' } }));
    clock = new Date('2026-12-10T10:00:00.000Z');
    suppliedWorks = sameDay.map(({ releaseTime, ...work }, index) => index === 0 ? work : { ...work, releaseTime });
    expect((await service.refreshProjectDouyin(card.id)).status).toBe('publication_order_unconfirmed');
    expect(service.getProjectDouyin(card.id).history.filter(item => item.accountIdentity === 'synthetic-account-b').map(item => item.id))
      .toEqual([replacementRead.snapshot.id]);
    expect(attention().find(item => item.reason === 'publication_order_unconfirmed')).toMatchObject({ severity: 'yellow', cardId: card.id });

    clock = new Date('2026-12-10T10:10:00.000Z');
    suppliedWorks = sameDay;
    const confirmedWorks = await service.refreshProjectDouyin(card.id);
    expect(confirmedWorks.snapshot.works.map(({ workId, releaseTime }) => [workId, releaseTime]))
      .toEqual([['late', '16:20'], ['noon', '12:20'], ['morning', '10:15']]);

    clock = new Date('2026-12-10T11:00:00.000Z');
    const input = { cardId: card.id, accountIdentity, kind: 'manual', data: {
      sourceLabel: '合成创作者后台', observedAt: '2026-12-10T18:30:00+08:00', audiencePeriod: '2026-12-03 至 2026-12-09',
      audience: { netFollowerChange: 0 }, works: [{ workId: 'late', title: 'late', releaseDate: '2026-12-10',
        metrics: { followersGained: 0, completionRate: 25 } }],
    } };
    const imported = service.importObservation(input);
    expect(service.importObservation(input)).toEqual({ snapshot: imported.snapshot, duplicate: true });
    const supplemented = service.getProjectDouyin(card.id);
    expect(supplemented.observedSnapshot.id).toBe(confirmedWorks.snapshot.id);
    expect(supplemented.observedSnapshot.works[0].metrics).toEqual({ playCount: '0' });
    const observed = captureOperatingTaskScope(store, { cardId: card.id, capability: 'douyin', sourceSnapshotId: confirmedWorks.snapshot.id });
    expect(observed.evidence[0]).toMatchObject({ kind: 'observed', coverage: 'latest_three_published_visible',
      works: [
        { workId: 'late', releaseTime: '16:20', metrics: { 播放量: '0', 作品带来关注: null, 收藏: null, 转发: null, 评论: null } },
        { workId: 'noon', releaseTime: '12:20' },
        { workId: 'morning', releaseTime: '10:15' },
      ] });
    expect(captureOperatingTaskScope(store, { cardId: card.id, capability: 'douyin' }).evidence[0]).not.toHaveProperty('works');
    expect(supplemented.history[0]).toMatchObject({ id: imported.snapshot.id, audience: { netFollowerChange: '0' },
      works: [{ workId: 'late', metrics: { followersGained: '0', completionRate: '25%' } }] });
    const selected = captureOperatingTaskScope(store, { cardId: card.id, capability: 'douyin', sourceSnapshotId: imported.snapshot.id });
    expect(selected).toMatchObject({ source: accountIdentity, sourceSnapshotId: imported.snapshot.id,
      evidence: [{ id: imported.snapshot.id, kind: 'manual', capturedAt: imported.snapshot.observedAt }] });
    expect(() => captureOperatingTaskScope(store, { cardId: card.id, capability: 'douyin', sourceSnapshotId: firstSnapshotId }))
      .toThrow('douyin-source-snapshot-unavailable');
    service.setProjectDouyinEnabled({ cardId: card.id, enabled: false });
    expect(operatingSourceBlocker(store, { cardId: card.id, goal: '复盘抖音作品', operating: selected })).toBe('douyin-source-required');
  });

  it('migrates and reopens a legacy singleton once, preserving selection, history, snapshots, drafts, and attempts', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-douyin-legacy-migration-'));
    directories.push(stateDir);
    const store = openStore(stateDir);
    store.db.exec(`CREATE TABLE workbench_preview_douyin_binding (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), account_identity TEXT NOT NULL, selected_work_json TEXT,
      tracking_enabled INTEGER NOT NULL, last_attempt_day TEXT, last_status TEXT NOT NULL, last_success_at TEXT,
      last_snapshot_id TEXT, failure_count INTEGER NOT NULL DEFAULT 0, next_allowed_at TEXT, updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO workbench_preview_douyin_binding VALUES(1,'legacy-account','{"workId":"legacy-work"}',0,'2026-11-10','ok','2026-11-10T04:00:00.000Z','legacy-snapshot',2,NULL,'2026-11-10T04:00:00.000Z');
    CREATE TABLE workbench_preview_douyin_probe (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), account_identity TEXT, account_display_name TEXT,
      status TEXT NOT NULL, observed_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO workbench_preview_douyin_probe VALUES(1,'legacy-account','legacy','ok','2026-11-10T04:00:00.000Z');`);
    const reader = ({ cardId }) => ({ async read() { return validRead('legacy-account', '2026-11-10T04:00:00.000Z'); } });
    const service = createDouyinObservationService({ store, reader, now: () => new Date('2026-11-10T04:00:00.000Z') });
    expect(service.listAccounts()).toMatchObject([{ accountIdentity: 'legacy-account', cardId: null, readerScope: 'legacy' }]);
    const probe = await service.probeAccount({ cardId: 'card-legacy' });
    expect(probe.accountIdentity).toBe('legacy-account');
    expect(service.bindAccount({ accountIdentity: 'legacy-account', cardId: 'card-legacy', confirmed: true }).readerScope).toBe('legacy');
    const sync = await service.sync('legacy-account');
    const draft = service.createVideoHandoffDraft({ accountIdentity: 'legacy-account', snapshotId: sync.snapshot.id, work: { workId: 'work-published' } });
    store.db.prepare('UPDATE workbench_preview_douyin_accounts SET selected_work_json=?,last_snapshot_id=? WHERE account_identity=?')
      .run(JSON.stringify({ workId: 'legacy-work' }), sync.snapshot.id, 'legacy-account');
    store.db.prepare(`INSERT INTO workbench_preview_douyin_sync_attempts (attempt_id,attempt_day,account_identity,attempt_kind,status,started_at,finished_at)
      VALUES ('legacy-history-attempt','2026-11-10','legacy-account','manual','ok','2026-11-10T04:00:00.000Z','2026-11-10T04:00:00.000Z')`).run();
    await service.close();
    store.close(); stores.splice(stores.indexOf(store), 1);

    const reopenedStore = openStore(stateDir);
    const reopened = createDouyinObservationService({ store: reopenedStore, reader, now: () => new Date('2026-11-10T04:00:00.000Z') });
    expect(reopened.listAccounts()).toMatchObject([{ accountIdentity: 'legacy-account', cardId: 'card-legacy', readerScope: 'legacy', selectedWork: { workId: 'legacy-work' }, lastSnapshotId: sync.snapshot.id }]);
    expect(reopened.listSnapshots(30, 'legacy-account').map((item) => item.id)).toContain(sync.snapshot.id);
    expect(reopened.listVideoHandoffDrafts('legacy-account').map((item) => item.id)).toContain(draft.id);
    expect(reopenedStore.db.prepare("SELECT COUNT(*) AS count FROM workbench_preview_douyin_sync_attempts WHERE account_identity='legacy-account'").get().count).toBe(2);
    expect(reopenedStore.db.prepare("SELECT 1 FROM workbench_preview_douyin_sync_attempts WHERE attempt_id='legacy-history-attempt'").get()).toBeTruthy();
    reopened.clearAccountBinding({ accountIdentity: 'legacy-account', confirmed: true });
    await reopened.close();
    reopenedStore.close(); stores.splice(stores.indexOf(reopenedStore), 1);

    const finalStore = openStore(stateDir);
    const finalService = createDouyinObservationService({ store: finalStore, reader, now: () => new Date('2026-11-10T04:00:00.000Z') });
    expect(finalService.listAccounts()).toEqual([]);
    expect(finalStore.db.prepare('SELECT COUNT(*) AS count FROM workbench_preview_douyin_snapshots WHERE account_identity=\'legacy-account\'').get().count).toBe(1);
    expect(finalStore.db.prepare('SELECT COUNT(*) AS count FROM workbench_preview_douyin_handoff_drafts WHERE account_identity=\'legacy-account\'').get().count).toBe(1);
    expect(finalStore.db.prepare("SELECT 1 FROM workbench_preview_douyin_migrations WHERE migration_id='singleton-binding-v1'").get()).toBeTruthy();
  });
});

describe('video team handoff Markdown export', () => {
  const syntheticDraft = {
    goal: '验证短视频开头结构',
    hypotheses: ['问题式开头可能提升停留', '用户手填备注：C:\\manual-note.txt token=manual-secret'],
    deliverable: '输出脚本与分镜调整建议',
    acceptance: ['拆分事实与假设', '只作描述性复盘'],
    evidenceQuality: 'not_aligned',
    evidence: {
      accountIdentity: 'synthetic-account-secret',
      snapshotId: 'synthetic-snapshot-secret',
      observedAt: '2026-11-10T04:00:00.000Z',
      baselineObservedAt: '2026-11-09T04:00:00.000Z',
      trialObservedAt: '2026-11-10T04:00:00.000Z',
      internalPath: 'C:\\private\\workbench.sqlite3',
      token: 'synthetic-token-secret',
      comparability: 'not_aligned',
    },
    facts: [
      { scope: 'video', metric: 'playCount', value: '88,888', sourceSnapshotId: 'synthetic-snapshot-secret' },
      { scope: 'account_7_day', metric: 'netFollowerChange', value: '9,999', accountIdentity: 'synthetic-account-secret' },
      { scope: 'unsupported-private-scope', value: 'do-not-export' },
    ],
  };

  it('exports only editable text and whitelisted evidence labels, without serializing evidence identifiers or metrics', () => {
    const markdown = buildVideoTeamHandoffMarkdown(syntheticDraft);
    for (const section of ['## 试做目标与结构方向', '## 待验证假设', '## 交付物', '## 验收标准', '## 数据依据']) {
      expect(markdown).toContain(section);
    }
    expect(markdown).toContain(syntheticDraft.goal);
    expect(markdown).toContain(syntheticDraft.hypotheses[0]);
    expect(markdown).toContain(syntheticDraft.hypotheses[1]);
    expect(markdown).not.toContain('导出范围与隐私');
    expect(markdown).not.toContain('分享前请核对填写内容');
    expect(markdown.match(/发布后观察时长未对齐/gu)).toHaveLength(1);
    expect(markdown).toContain(syntheticDraft.deliverable);
    for (const line of syntheticDraft.acceptance) expect(markdown).toContain(line);
    expect(markdown).toContain('2026-11-09T04:00:00.000Z');
    expect(markdown).toContain('作品维度、账号近 7 天维度');
    for (const secret of ['synthetic-account-secret', 'synthetic-snapshot-secret', 'C:\\private\\workbench.sqlite3', 'synthetic-token-secret', '88,888', '9,999', 'do-not-export']) {
      expect(markdown).not.toContain(secret);
    }
  });

  it('omits blank business sections and keeps the specific reason the evidence cannot be compared', () => {
    const markdown = buildVideoTeamHandoffMarkdown({
      ...syntheticDraft,
      goal: ' ',
      hypotheses: ['\t'],
      deliverable: '',
      script: '\n',
      acceptance: [],
      evidence: { ...syntheticDraft.evidence, comparisonReason: 'missing_shared_metric' },
    });
    expect(markdown.match(/^## .*$/gmu)).toEqual(['## 数据依据']);
    expect(markdown).toContain('两份快照缺少共同的作品指标');
    expect(markdown).not.toContain('待填写');
    expect(markdown).not.toContain('观察时长未对齐');
  });

  it('creates a local Markdown download from the supplied draft without calling any adapter', async () => {
    let downloadedBlob;
    let clicked = false;
    let removed = false;
    let revoked = '';
    const link = { click() { clicked = true; }, remove() { removed = true; } };
    const documentRef = { createElement: (tag) => { expect(tag).toBe('a'); return link; }, body: { appendChild: () => {} } };
    const urlApi = { createObjectURL: (blob) => { downloadedBlob = blob; return 'blob:synthetic-local-download'; }, revokeObjectURL: (url) => { revoked = url; } };
    const result = downloadVideoTeamHandoffMarkdown(syntheticDraft, { documentRef, urlApi, now: new Date('2026-11-11T00:00:00.000Z') });
    expect(result.filename).toBe('视频团队交接单-2026-11-11.md');
    expect(link.download).toBe(result.filename);
    expect(link.href).toBe('blob:synthetic-local-download');
    expect(clicked).toBe(true);
    expect(removed).toBe(true);
    expect(await downloadedBlob.text()).toBe(result.content);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(revoked).toBe('blob:synthetic-local-download');
  });
});
