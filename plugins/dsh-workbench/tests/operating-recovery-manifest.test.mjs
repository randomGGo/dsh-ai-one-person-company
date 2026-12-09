import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createArchiveRecoveryWorkspace } from '../src/host/archive-recovery-workspace.mjs';
import { createGitHubProjectObservations } from '../src/host/github-project-observations.mjs';
import { createDouyinObservationService } from '../src/host/douyin-observation.mjs';
import { createAgentTemplateService } from '../src/host/agent-template-service.mjs';
import { WorkbenchRecoveryAdapter } from '../src/host/recovery/workbench-recovery-adapter.mjs';

test('carries a pending project conflict through rebackup, restart and a third workbench', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recovery-conflict-'));
  const archive = path.join(root, 'archive');
  fs.mkdirSync(path.join(archive, '00-入口'), { recursive: true });
  const source = new WorkbenchStore(path.join(root, 'source'));
  let target = new WorkbenchStore(path.join(root, 'target'));
  const third = new WorkbenchStore(path.join(root, 'third'));
  const outsideScope = new WorkbenchStore(path.join(root, 'outside-scope'));
  const workspaceFor = (store, name) => createArchiveWorkspace({ store, stateDir: path.join(root, name), discoveryRoots: [] });
  const recoveryFor = (store, archiveWorkspace) => createArchiveRecoveryWorkspace({ store, archiveWorkspace, requireOwner() {}, autoUpdate: false });
  const sourceWorkspace = workspaceFor(source, 'source');
  const targetWorkspace = workspaceFor(target, 'target');
  const sourceRecovery = recoveryFor(source, sourceWorkspace);
  let targetRecovery = recoveryFor(target, targetWorkspace);
  let thirdRecovery, outsideRecovery;
  try {
    const { bindingId: sourceId } = await sourceWorkspace.bindArchiveLocation(archive);
    const { bindingId } = await targetWorkspace.bindArchiveLocation(archive);
    const card = source.saveCard({ title: '档案传入的合成项目', projectName: '合成业务' });
    target.saveCard({ ...card, title: '本机有效的合成项目' });
    const instant = '2026-12-08T09:00:00.000Z';
    source.db.prepare('UPDATE workbench_cards SET updated_at=? WHERE id=?').run(instant, card.id);
    target.db.prepare('UPDATE workbench_cards SET updated_at=? WHERE id=?').run(instant, card.id);
    const scopes = ['projects'];
    const { manifest } = await sourceRecovery.actions.backupArchiveRecovery({ bindingId: sourceId, scopes });
    const input = { bindingId, scopes, mode: 'incremental', confirmed: true, fingerprint: manifest.fingerprint };
    const restored = await targetRecovery.actions.restoreArchiveRecovery(input);
    expect(restored.conflicts).toMatchObject([{ type: 'project:card', id: card.id, conflictId: expect.any(String) }]);
    expect(target.getCard(card.id).title).toBe('本机有效的合成项目');
    expect((await targetRecovery.actions.restoreArchiveRecovery(input)).conflicts).toEqual(restored.conflicts);
    const currentBackup = await targetRecovery.actions.backupArchiveRecovery({ bindingId, scopes, fingerprint: manifest.fingerprint });
    expect(currentBackup.manifest.fingerprint).not.toBe(manifest.fingerprint);
    await targetRecovery.close();
    target.close();
    target = new WorkbenchStore(path.join(root, 'target'));
    targetRecovery = recoveryFor(target, workspaceFor(target, 'target'));
    const saved = await targetRecovery.actions.listArchiveRecoveryEvidence({ bindingId });
    expect(saved.conflicts).toMatchObject([{ type: 'project:card', id: card.id, conflictId: restored.conflicts[0].conflictId }]);
    const view = await targetRecovery.actions.readArchiveRecoveryConflict({ bindingId, conflictId: saved.conflicts[0].conflictId });
    expect(JSON.parse(view.preview)).toMatchObject({ id: card.id, updatedAt: instant, value: { title: '档案传入的合成项目' } });
    expect(JSON.parse(view.localPreview)).toMatchObject({ id: card.id, value: { title: '本机有效的合成项目' } });
    expect(target.getCard(card.id).title).toBe('本机有效的合成项目');
    await expect(targetRecovery.actions.readArchiveRecoveryConflict({ bindingId: sourceId, conflictId: saved.conflicts[0].conflictId }))
      .rejects.toThrow('archive-recovery-binding-changed');

    const migrated = path.join(root, 'migrated-archive');
    fs.cpSync(archive, migrated, { recursive: true, errorOnExist: true });
    const thirdWorkspace = workspaceFor(third, 'third');
    const { bindingId: thirdId } = await thirdWorkspace.bindArchiveLocation(migrated);
    thirdRecovery = recoveryFor(third, thirdWorkspace);
    const thirdInput = { ...input, bindingId: thirdId, fingerprint: currentBackup.manifest.fingerprint };
    const added = await thirdRecovery.actions.restoreArchiveRecovery(thirdInput);
    expect(added.conflicts).toHaveLength(0);
    expect(added.restoredConflictEvidence).toBe(1);
    const thirdSaved = await thirdRecovery.actions.listArchiveRecoveryEvidence({ bindingId: thirdId });
    expect(thirdSaved.conflicts).toEqual(saved.conflicts);
    expect(await thirdRecovery.actions.readArchiveRecoveryConflict({ bindingId: thirdId, conflictId: saved.conflicts[0].conflictId }))
      .toEqual(view);
    expect(await thirdRecovery.actions.restoreArchiveRecovery(thirdInput)).toMatchObject({ imported: 0, conflicts: [] });
    expect((await thirdRecovery.actions.listArchiveRecoveryEvidence({ bindingId: thirdId })).conflicts).toHaveLength(1);

    const mixedBackup = await thirdRecovery.actions.backupArchiveRecovery({ bindingId: thirdId,
      fingerprint: thirdInput.fingerprint, scopes: ['projects', 'preferences'] });
    const otherWorkspace = workspaceFor(outsideScope, 'outside-scope');
    const { bindingId: otherId } = await otherWorkspace.bindArchiveLocation(migrated);
    outsideRecovery = recoveryFor(outsideScope, otherWorkspace);
    await outsideRecovery.actions.restoreArchiveRecovery({ ...input, bindingId: otherId, scopes: ['preferences'],
      fingerprint: mixedBackup.manifest.fingerprint });
    expect((await outsideRecovery.actions.listArchiveRecoveryEvidence({ bindingId: otherId })).conflicts).toEqual([]);

    const manifestFile = path.join(migrated, '恢复清单.json');
    const changedManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    expect(changedManifest.pendingConflicts).toHaveLength(1);
    changedManifest.pendingConflicts[0].record.value.title = '合成摘要不匹配的版本';
    fs.writeFileSync(manifestFile, JSON.stringify(changedManifest), 'utf8');
    const stale = await outsideRecovery.actions.getArchiveRecoveryState({ bindingId: otherId });
    const regular = await outsideRecovery.actions.restoreArchiveRecovery({ ...input, bindingId: otherId,
      fingerprint: stale.manifest.fingerprint });
    expect(regular.restoredConflictEvidence).toBeUndefined();
    expect((await outsideRecovery.actions.listArchiveRecoveryEvidence({ bindingId: otherId })).conflicts).toEqual([]);
    expect(outsideScope.getCard(card.id).title).toBe('本机有效的合成项目');
  } finally {
    await sourceRecovery.close(); await targetRecovery.close(); await thirdRecovery?.close(); await outsideRecovery?.close();
    source.close(); target.close(); third.close(); outsideScope.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('custom template versions travel only with the explicit Agent instructions scope', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-template-recovery-'));
  const source = new WorkbenchStore(path.join(root, 'source'));
  const target = new WorkbenchStore(path.join(root, 'target'));
  try {
    const makeRegistry = store => createAgentTemplateService({ db: store.db, isOwnerAction: () => true });
    const sourceRegistry = makeRegistry(source);
    const targetRegistry = makeRegistry(target);
    const register = (version, instructions) => sourceRegistry.registerAgentTemplate({
      templateId: 'local:portable-sample', version,
      preset: { type: 'agent-preset', schemaVersion: 1, profile: { name: '合成模板', description: '合成',
        instructions, deliverables: '', skills: [] } },
    });
    const v1 = register(1, '合成版本一');
    const v2 = register(2, '合成版本二');
    const exporter = new WorkbenchRecoveryAdapter(source);
    expect(await exporter.listRecords(['agents'])).toEqual([]);
    const scopes = ['agent-instructions'];
    const records = await exporter.listRecords(scopes);
    expect(records.map(item => item.type)).toEqual(['agent:template-version', 'agent:template-version']);
    const importer = new WorkbenchRecoveryAdapter(target);
    expect(await importer.applyRecords({ mode: 'incremental', scopes, records, confirmed: true })).toMatchObject({ imported: 2, conflicts: [] });
    expect(targetRegistry.listAgentTemplateVersions({ templateId: v1.templateId }).items.map(({ digest }) => digest)).toEqual([v2.digest, v1.digest]);
    expect(target.listAgents()).toEqual([]);
    await importer.applyRecords({ mode: 'incremental', scopes, records, expectedLocal: records, confirmed: true });
    expect(await importer.listRecords(scopes)).toEqual(records);
  } finally {
    source.close(); target.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a single archive recovers module observation history and source controls with stable identity', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-module-manifest-'));
  const archive = path.join(temp, 'archive');
  fs.mkdirSync(path.join(archive, '00-入口'), { recursive: true });
  const profiles = [];
  const at = '2026-12-08T09:00:00.000Z';
  const unexpectedRead = () => { throw Error('restoring must not fetch a source'); };
  async function initialize(name) {
    const stateDir = path.join(temp, name);
    const store = new WorkbenchStore(stateDir);
    store.db.prepare("INSERT INTO agents(id,name,description,status,created_at,updated_at) VALUES('synthetic-owner','合成负责人','','enabled',?,?)")
      .run(at, at);
    const workspace = createArchiveWorkspace({ store, stateDir });
    const recovery = createArchiveRecoveryWorkspace({ store, archiveWorkspace: workspace, requireOwner() {}, autoUpdate: false });
    profiles.push({ store, recovery });
    const github = createGitHubProjectObservations({ db: store.db, isOwnerAction: () => true,
      validateScope: ({ cardId, projectId }) => projectId === cardId && Boolean(store.getCard(cardId)), fetchImpl: unexpectedRead,
      now: () => new Date(at) });
    const douyin = createDouyinObservationService({ store, reader: unexpectedRead });
    const { bindingId } = await workspace.bindArchiveLocation(archive);
    return { store, github, douyin, recovery, bindingId };
  }
  try {
    const first = await initialize('source');
    const second = await initialize('target');
    const card = first.store.saveCard({ title: '合成模块项目', projectName: '合成模块项目', responsibleAgentId: 'synthetic-owner' });
    const github = first.github.bindGitHubProject({ projectId: card.id, cardId: card.id, owner: 'synthetic', repository: 'old-repo' });
    const addStars = (id, repo, count) => first.store.db.prepare(`INSERT INTO workbench_github_project_observations
      VALUES(?,?,?,?,'synthetic',?,'stars',?,?)`).run(id, github.binding_id, card.id, card.id, repo, at,
        JSON.stringify({ count, url: 'https://github.com/synthetic/' + repo }));
    addStars('old-source-stars', 'old-repo', 11);
    first.github.bindGitHubProject({ projectId: card.id, cardId: card.id, owner: 'synthetic', repository: 'new-repo' });
    first.github.setGitHubTrafficPermission({ bindingId: github.binding_id, enabled: true });
    first.github.setGitHubProjectStatus({ bindingId: github.binding_id, status: 'disabled' });
    addStars('current-source-stars', 'new-repo', 23);
    first.douyin.importObservation({ cardId: card.id, accountIdentity: null, kind: 'manual', data: {
      sourceLabel: '合成观察', observedAt: '2026-12-08T17:00:00+08:00', audiencePeriod: '2026-12-01 至 2026-12-07',
      audience: { totalFollowers: 3 },
      works: [{ workId: 'trial-work', title: '合成作品', releaseDate: '2026-12-07', metrics: { playCount: 0 } }],
    } });
    first.douyin.setProjectDouyinEnabled({ cardId: card.id, enabled: false });

    const liveCard = first.store.saveCard({ title: '合成作品观察', projectName: '合成作品观察', responsibleAgentId: 'synthetic-owner' });
    const accountIdentity = 'synthetic-creator-live';
    const works = [
      { workId: 'work-1', title: '合成较新作品', releaseDate: '2026-12-08', releaseTime: '14:25', visibility: 'published',
        metrics: { playCount: '1.2万', favoriteCount: '0', commentCount: '1,234' } },
      { workId: 'work-2', title: '合成较早作品', releaseDate: '2026-12-07', visibility: 'published',
        metrics: { playCount: '49', followersGained: '0', shareCount: '2' } },
    ];
    const live = createDouyinObservationService({ store: first.store, now: () => new Date(at), reader: {
      async read() { return { status: 'ok', accountIdentity, observedAt: at, worksCoverage: 'latest_three_published_visible', works }; },
    } });
    expect(await live.probeAccount({ cardId: liveCard.id })).toMatchObject({ status: 'ok', accountIdentity });
    live.bindAccount({ cardId: liveCard.id, accountIdentity, confirmed: true });
    const liveRead = await live.refreshProjectDouyin(liveCard.id);
    expect(liveRead.snapshot).toMatchObject({ audiencePeriod: '', audience: {}, works, quality: 'partial' });


    const scopes = ['projects'];
    const saved = await first.recovery.actions.backupArchiveRecovery({ bindingId: first.bindingId, scopes });
    const input = { bindingId: second.bindingId, mode: 'incremental', scopes, confirmed: true, fingerprint: saved.manifest.fingerprint };
    const result = await second.recovery.actions.restoreArchiveRecovery(input);
    expect(result.conflicts).toEqual([]);
    const read = second.github.getGitHubProjectObservations({ bindingId: github.binding_id });
    expect(read).toMatchObject({ metrics: { stars: { capturedAt: at, data: { count: 23 } } }, status: 'disabled', trafficPermission: false });
    expect(second.github.listGitHubProjectHistory({ projectId: card.id, cardId: card.id, owner: 'synthetic', repository: 'old-repo' }))
      .toMatchObject([{ id: 'old-source-stars', data: { count: 11 } }]);
    expect(second.douyin.getProjectDouyin(card.id)).toMatchObject({ disabled: true,
      binding: { trackingEnabled: false }, history: [{ works: [{ workId: 'trial-work', metrics: { playCount: '0' } }] }] });

    const liveRestored = second.douyin.getProjectDouyin(liveCard.id);
    expect(liveRestored.binding).toMatchObject({ accountIdentity, trackingEnabled: false, lastStatus: 'disconnected' });
    expect(liveRestored.history).toEqual([liveRead.snapshot]);
    expect(liveRestored.history[0].works[0].metrics).not.toHaveProperty('followersGained');
    expect(liveRestored.history[0].works[1].metrics.followersGained).toBe('0');

    expect(await second.recovery.actions.restoreArchiveRecovery(input)).toMatchObject({ imported: 0, conflicts: [] });
    expect(second.store.db.prepare('SELECT count(*) AS n FROM workbench_github_project_observations').get().n).toBe(2);
  } finally {
    for (const { store, recovery } of profiles) { await recovery.close(); store.close(); }
    fs.rmSync(temp, { recursive: true, force: true });
  }
});