import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, vi } from 'vitest';

import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createGitHubUpgradeActions } from '../src/host/github-upgrade.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { WorkbenchRecoveryAdapter } from '../src/host/recovery/workbench-recovery-adapter.mjs';
import { RecoveryService } from '../../../src/main/recovery/recovery-service.ts';
import { ACTIVE_PROJECT_NAME, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { RELEASE_REPOSITORY } from '../src/shared/release-source.mjs';

const tag = 'v0.1.74';
const baseline = 'v0.1.73';
const publishedAt = '2026-12-08T08:00:37.000Z';
const urlFor = (tagName) => `https://github.com/${RELEASE_REPOSITORY}/releases/tag/${tagName}`;
const releaseBody = (tagName) => ({
  id: tagName === tag ? 174 : 173,
  tag_name: tagName, html_url: urlFor(tagName),
  published_at: tagName === tag ? publishedAt : '2026-12-07T08:00:00Z', draft: false, prerelease: false,
});

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'github-upgrade-'));
  let store;
  const calls = [];
  const state = { owner: true, responseFor: (tagName) => Response.json(releaseBody(tagName)) };
  const reopen = () => {
    store?.close();
    store = new WorkbenchStore(directory);
    ensureDefaultOrganization(store);
    const actions = createGitHubUpgradeActions({ store, isOwnerAction: () => state.owner, fetchImpl: async (url, options) => {
      const tagName = url.split('/').at(-1);
      assert.equal(url, `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/tags/${tagName}`);
      assert.deepEqual([...Object.keys(options.headers)].sort(), ['accept', 'x-github-api-version']);
      assert.equal(options.redirect, 'error');
      calls.push(tagName);
      return state.responseFor(tagName);
    } });
    return { actions, store };
  };
  t.onTestFinished(() => {
    store?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { ...reopen(), reopen, calls, state };
}

test('release discovery coalesces concurrent fetches and preserves one published change on refresh and failure', async t => {
  const { actions, calls, state } = setup(t);
  assert.deepEqual(actions.listGitHubUpgradeReleases(), []);
  const [first, concurrent] = await Promise.all([actions.refreshGitHubUpgradeRelease(), actions.refreshGitHubUpgradeRelease()]);
  assert.deepEqual(calls.sort(), [baseline, tag]);
  assert.deepEqual(first, concurrent);
  assert.deepEqual(first, { id: 174, projectName: ACTIVE_PROJECT_NAME, repository: RELEASE_REPOSITORY,
    tag, baselineTag: baseline, url: urlFor(tag), publishedAt, observedAt: first.observedAt, tasks: [] });
  assert.deepEqual(await actions.refreshGitHubUpgradeRelease(), first);
  state.responseFor = () => new Response('', { status: 429 });
  await assert.rejects(actions.refreshGitHubUpgradeRelease(), /update-release-rate-limited|update-http-429/);
  state.responseFor = (tagName) => Response.json({ ...releaseBody(tagName), ...(tagName === tag && { draft: true }) });
  await assert.rejects(actions.refreshGitHubUpgradeRelease(), /github-upgrade-release-invalid/);
  assert.deepEqual(actions.listGitHubUpgradeReleases(), [first]);
});

test('an interrupted handoff rolls back and each retry or intentional new task maps to one original task', async t => {
  const { store, actions, reopen } = setup(t);
  await actions.refreshGitHubUpgradeRelease();
  store.db.exec(`CREATE TRIGGER reject_checklist BEFORE INSERT ON workbench_github_upgrade_tasks
    BEGIN SELECT RAISE(ABORT, 'simulated-interruption'); END;`);
  assert.throws(() => actions.createGitHubUpgradeHandoff({ releaseId: 174 }), /simulated-interruption/);
  assert.equal(store.listHandoffs().length, 0);
  store.db.exec('DROP TRIGGER reject_checklist');
  const first = actions.createGitHubUpgradeHandoff({ releaseId: 174 }).tasks[0];
  const original = store.getHandoff(first.id);
  assert.equal(original.agentId, DEFAULT_CEO_AGENT_ID);
  assert.equal(original.snapshot.card.projectName, ACTIVE_PROJECT_NAME);
  assert.equal(original.githubUpgradeStatus, 'pending');
  assert.equal(original.execution.status, 'completed');
  assert.equal(original.execution.sessionId, null);
  assert.match(original.goal, /v0\.1\.74.*v0\.1\.73/);
  assert.equal(actions.getGitHubUpgradeChecklist({ handoffId: first.id }).url, urlFor(tag));
  const { actions: restarted, store: restartedStore } = reopen();
  assert.deepEqual(restarted.createGitHubUpgradeHandoff({ releaseId: 174 }).tasks, [first]);
  assert.equal(restarted.createGitHubUpgradeHandoff({ releaseId: 174 }).submittedTaskId, first.id);
  const newRequestId = randomUUID();
  const two = restarted.createGitHubUpgradeHandoff({ releaseId: 174, newRequestId }).tasks;
  assert.equal(two.length, 2);
  assert.notEqual(two[1].id, first.id);
  const retry = restarted.createGitHubUpgradeHandoff({ releaseId: 174, newRequestId });
  assert.deepEqual(retry.tasks, two);
  assert.equal(retry.submittedTaskId, two[1].id);
  assert.deepEqual(restarted.createGitHubUpgradeHandoff({ releaseId: 174 }).tasks, two);
  assert.equal(restartedStore.listHandoffs().length, 2);
});

test('release refresh and task retries stay on the stable project card after rename despite same-name card noise', async t => {
  const { store, actions, reopen } = setup(t);
  await actions.refreshGitHubUpgradeRelease();
  const originalCard = store.getCard('dsh-workbench-default-card-v1-workbench');
  const created = actions.createGitHubUpgradeHandoff({ releaseId: 174 });
  const originalTaskId = created.tasks[0].id;
  actions.decideGitHubUpgradeChecklist({ handoffId: originalTaskId, decision: 'accepted' });

  store.saveCard({ ...originalCard, title: '经营工作台项目', projectName: 'AI经营工作台' });
  const sameNameNoise = store.saveCard({ title: '同名卡片噪声', projectName: ACTIVE_PROJECT_NAME,
    responsibleAgentId: originalCard.responsibleAgentId });

  const refreshed = await actions.refreshGitHubUpgradeRelease();
  assert.equal(refreshed.tasks[0].id, originalTaskId);
  assert.equal(refreshed.tasks[0].cardId, originalCard.id);
  assert.equal(refreshed.tasks[0].status, 'accepted');
  const retry = actions.createGitHubUpgradeHandoff({ releaseId: 174 });
  assert.equal(retry.submittedTaskId, originalTaskId);
  assert.equal(retry.tasks.length, 1);
  assert.notEqual(sameNameNoise.id, originalCard.id);
  assert.equal(store.listHandoffs().length, 1);

  const { actions: restarted, store: restartedStore } = reopen();
  const readback = await restarted.refreshGitHubUpgradeRelease();
  assert.equal(readback.tasks[0].cardId, originalCard.id);
  assert.equal(readback.tasks[0].status, 'accepted');
  assert.equal(restarted.createGitHubUpgradeHandoff({ releaseId: 174 }).submittedTaskId, originalTaskId);
  assert.equal(restartedStore.listHandoffs().length, 1);
});

test('does not substitute another same-name card when the fixed project card is unavailable', async t => {
  const { store, actions } = setup(t);
  await actions.refreshGitHubUpgradeRelease();
  const originalCard = store.getCard('dsh-workbench-default-card-v1-workbench');
  store.saveCard({ title: '同名卡片噪声', projectName: ACTIVE_PROJECT_NAME,
    responsibleAgentId: originalCard.responsibleAgentId });
  store.setCardArchived({ cardId: originalCard.id, archived: true, expectedUpdatedAt: originalCard.updatedAt });

  await assert.rejects(actions.refreshGitHubUpgradeRelease(), /github-upgrade-project-unavailable/);
  assert.throws(() => actions.createGitHubUpgradeHandoff({ releaseId: 174 }), /github-upgrade-project-unavailable/);
  assert.equal(store.listHandoffs().length, 0);
});

test('owner decisions are singular, with independent manual results and original task readback', async t => {
  const { actions, state, reopen } = setup(t);
  await actions.refreshGitHubUpgradeRelease();
  const handoffId = actions.createGitHubUpgradeHandoff({ releaseId: 174 }).tasks[0].id;
  const base = actions.getGitHubUpgradeChecklist({ handoffId });
  assert.deepEqual(base.checklist.map(item => item.id), ['task-archive', 'agent-reactivate', 'handoff-layout']);
  assert.ok(base.checklist.every(item => item.action && item.expected && item.basis && !item.result));
  assert.equal(base.url, urlFor(tag));

  const result = { handoffId, itemId: base.checklist[0].id, checksVersion: 0, result: 'passed' };
  state.owner = false;
  assert.throws(() => actions.saveGitHubUpgradeCheck(result), /owner-required/);
  assert.throws(() => actions.decideGitHubUpgradeChecklist({ handoffId, decision: 'accepted' }), /owner-required/);
  assert.throws(() => actions.getGitHubUpgradeChecklist({ handoffId }), /owner-required/);
  state.owner = true;

  const decided = actions.decideGitHubUpgradeChecklist({ handoffId, decision: 'accepted' });
  assert.equal(decided.status, 'accepted');
  assert.deepEqual(decided.checklist, base.checklist);
  assert.deepEqual(actions.decideGitHubUpgradeChecklist({ handoffId, decision: 'accepted' }), decided);
  assert.throws(() => actions.decideGitHubUpgradeChecklist({ handoffId, decision: 'returned', reason: '测试' }), /already-decided/);
  const withCheck = actions.saveGitHubUpgradeCheck(result);
  assert.equal(withCheck.status, 'accepted');
  assert.equal(withCheck.checklist[0].result, 'passed');
  assert.deepEqual(actions.saveGitHubUpgradeCheck(result), withCheck);
  assert.throws(() => actions.saveGitHubUpgradeCheck({ ...result, result: 'failed' }), /checks-changed/);
  const failed = actions.saveGitHubUpgradeCheck({ ...result, checksVersion: 1, result: 'failed' });
  assert.equal(failed.checklist[0].result, 'failed');

  const second = actions.createGitHubUpgradeHandoff({ releaseId: 174, newRequestId: randomUUID() }).tasks[1].id;
  assert.throws(() => actions.decideGitHubUpgradeChecklist({ handoffId: second, decision: 'returned' }), /decision-invalid/);
  const reason = '待补充说明（隔离样例）';
  const returned = actions.decideGitHubUpgradeChecklist({ handoffId: second, decision: 'returned', reason });
  assert.equal(returned.status, 'returned');
  assert.equal(returned.reason, reason);
  assert.deepEqual(actions.decideGitHubUpgradeChecklist({ handoffId: second, decision: 'returned', reason }), returned);
  assert.deepEqual(returned.checklist, base.checklist);

  const { actions: restarted, store } = reopen();
  assert.equal(store.getHandoff(handoffId).githubUpgradeStatus, 'accepted');
  assert.equal(store.getHandoff(second).githubUpgradeStatus, 'returned');
  assert.deepEqual(restarted.getGitHubUpgradeChecklist({ handoffId }), failed);
  assert.deepEqual(restarted.getGitHubUpgradeChecklist({ handoffId: second }), returned);
  assert.deepEqual(restarted.listGitHubUpgradeReleases()[0].tasks.map(task => task.status), ['accepted', 'returned']);
});

test('keeps GitHub acceptance evidence when a check is corrected and cleared before archive recovery', async t => {
  const { store, actions, reopen } = setup(t);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    const release = await actions.refreshGitHubUpgradeRelease();
    const { tasks: [{ id: handoffId }] } = actions.createGitHubUpgradeHandoff({ releaseId: release.id });
    const checklist = actions.getGitHubUpgradeChecklist({ handoffId });
    const first = { handoffId, itemId: checklist.checklist[0].id };
    const second = { handoffId, itemId: checklist.checklist[1].id };
    const archiveRecord = async (currentStore) => (await new WorkbenchRecoveryAdapter(currentStore).listRecords(['tasks']))
      .find(record => record.id === handoffId);

    vi.setSystemTime(new Date('2026-12-09T08:00:01Z'));
    const decision = actions.decideGitHubUpgradeChecklist({ handoffId, decision: 'accepted' });
    assert.equal((await archiveRecord(store)).updatedAt, decision.decidedAt);

    vi.setSystemTime(new Date('2026-12-09T08:00:02Z'));
    actions.saveGitHubUpgradeCheck({ ...first, checksVersion: 0, result: 'failed' });
    vi.setSystemTime(new Date('2026-12-09T08:00:03Z'));
    actions.saveGitHubUpgradeCheck({ ...first, checksVersion: 1, result: 'passed' });
    const corrected = await archiveRecord(store);
    assert.equal(corrected.type, 'task:github-upgrade');
    assert.equal(corrected.updatedAt, '2026-12-09T08:00:03.000Z');
    assert.equal(corrected.value.upgrade.results[first.itemId].result, 'passed');
    assert.equal(corrected.value.upgrade.decision, 'accepted');

    vi.setSystemTime(new Date('2026-12-09T08:00:04Z'));
    actions.saveGitHubUpgradeCheck({ ...second, checksVersion: 2, result: 'passed' });
    vi.setSystemTime(new Date('2026-12-09T08:00:05Z'));
    const cleared = actions.saveGitHubUpgradeCheck({ ...second, checksVersion: 3, result: 'pending' });
    vi.setSystemTime(new Date('2026-12-09T08:00:06Z'));
    assert.deepEqual(actions.saveGitHubUpgradeCheck({ ...second, checksVersion: 3, result: 'pending' }), cleared);
    const reloadedStore = reopen().store;
    const reloaded = await archiveRecord(reloadedStore);
    assert.equal(reloaded.type, 'task:github-upgrade');
    assert.equal(reloaded.updatedAt, '2026-12-09T08:00:05.000Z');
    assert.deepEqual(Object.keys(reloaded.value.upgrade.results), [first.itemId]);
    assert.equal(reloaded.value.upgrade.decision, 'accepted');
    assert.equal(reloaded.value.upgrade.decided_at, decision.decidedAt);
    assert.equal(reloaded.value.upgrade.checks_version, 4);
    assert.equal(reloaded.value.release.url, urlFor(tag));

    const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-github-archive-'));
    t.onTestFinished(() => fs.rmSync(archiveDir, { recursive: true, force: true }));
    const sourceArchive = new RecoveryService(new WorkbenchRecoveryAdapter(reloadedStore));
    await sourceArchive.backup(archiveDir, 'synthetic-github-archive', ['tasks']);
    const { store: target, actions: targetActions } = setup(t);
    const targetArchive = new RecoveryService(new WorkbenchRecoveryAdapter(target));
    const imported = await targetArchive.restore(archiveDir, 'incremental', ['tasks'], true);
    assert.equal(imported.imported, 1);
    assert.equal(imported.conflicts[0]?.value.upgrade.decision, 'accepted');
    const restored = targetActions.getGitHubUpgradeChecklist({ handoffId });
    assert.equal(restored.recoveredFromArchive, true);
    assert.equal(restored.status, 'pending');
    assert.equal(restored.checksVersion, 0);
    const original = {
      updatedAt: reloaded.updatedAt, status: 'accepted', decidedAt: decision.decidedAt, reason: null,
      checks: [{ id: first.itemId, title: checklist.checklist[0].title, result: 'passed', recordedAt: '2026-12-09T08:00:03.000Z' }],
    };
    assert.deepEqual(restored.sourceReceipts, [original]);
    const copied = await archiveRecord(target);
    assert.deepEqual(copied.value.sourceReceipts, [original]);
    assert.equal(copied.updatedAt, reloaded.updatedAt);

    const repeated = await targetArchive.restore(archiveDir, 'incremental', ['tasks'], true);
    assert.equal(repeated.imported, 0);
    assert.deepEqual(repeated.conflicts, []);
    assert.deepEqual(targetActions.getGitHubUpgradeChecklist({ handoffId }).sourceReceipts, [original]);

    const local = targetActions.decideGitHubUpgradeChecklist({ handoffId, decision: 'returned', reason: '需要补验' });
    const restoredOlder = await targetArchive.restore(archiveDir, 'incremental', ['tasks'], true);
    assert.equal(restoredOlder.imported, 0);
    assert.deepEqual(restoredOlder.conflicts, []);
    const backedUp = await archiveRecord(target);
    await targetArchive.backup(archiveDir, 'synthetic-github-archive', ['tasks']);
    const restoredOwnBackup = await targetArchive.restore(archiveDir, 'incremental', ['tasks'], true);
    assert.equal(restoredOwnBackup.imported, 0);
    assert.deepEqual(restoredOwnBackup.conflicts, []);
    const retained = targetActions.getGitHubUpgradeChecklist({ handoffId });
    assert.equal(retained.status, 'returned');
    assert.deepEqual(retained.sourceReceipts, [original]);
    const { store: finalStore, actions: finalActions } = setup(t);
    const finalAdapter = new WorkbenchRecoveryAdapter(finalStore);
    const changed = structuredClone(backedUp);
    changed.value.sourceReceipts[0].checks[0].title = '计划之外的检查';
    const rejected = await finalAdapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [changed], confirmed: true });
    assert.equal(rejected.imported, 0);
    assert.equal(rejected.conflicts[0].reason, 'recovery-github-source-receipts-invalid');
    const movedAgain = await new RecoveryService(finalAdapter).restore(archiveDir, 'incremental', ['tasks'], true);
    assert.equal(movedAgain.imported, 1);
    const final = finalActions.getGitHubUpgradeChecklist({ handoffId });
    assert.equal(final.status, 'pending');
    assert.equal(final.checksVersion, 0);
    assert.deepEqual(final.sourceReceipts, [
      { updatedAt: local.decidedAt, status: 'returned', decidedAt: local.decidedAt, reason: '需要补验', checks: [] },
      original,
    ]);
    assert.equal(finalStore.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n, 0);
  } finally {
    vi.useRealTimers();
  }
});

test('keeps existing GitHub acceptance on a store created before archive receipt fields', async t => {
  const { store, actions, reopen } = setup(t);
  const release = await actions.refreshGitHubUpgradeRelease();
  const { tasks: [{ id: handoffId }] } = actions.createGitHubUpgradeHandoff({ releaseId: release.id });
  actions.saveGitHubUpgradeCheck({ handoffId, itemId: 'task-archive', result: 'failed', checksVersion: 0 });
  actions.saveGitHubUpgradeCheck({ handoffId, itemId: 'task-archive', result: 'passed', checksVersion: 1 });
  actions.saveGitHubUpgradeCheck({ handoffId, itemId: 'handoff-layout', result: 'passed', checksVersion: 2 });
  actions.saveGitHubUpgradeCheck({ handoffId, itemId: 'handoff-layout', result: 'pending', checksVersion: 3 });
  const recorded = actions.decideGitHubUpgradeChecklist({ handoffId, decision: 'accepted' });
  store.db.exec(`ALTER TABLE workbench_github_upgrade_tasks DROP COLUMN checks_updated_at;
    ALTER TABLE workbench_github_upgrade_tasks DROP COLUMN source_receipts_json;`);

  const restored = reopen();
  assert.deepEqual(restored.actions.getGitHubUpgradeChecklist({ handoffId }), recorded);
  const [entry] = await new WorkbenchRecoveryAdapter(restored.store).listRecords(['tasks']);
  assert.equal(entry.type, 'task:github-upgrade');
  assert.equal(entry.value.upgrade.decision, 'accepted');
  assert.equal(entry.value.upgrade.checkHistoryIncomplete, true);
  assert.equal(entry.updatedAt, recorded.decidedAt);
  const { store: target, actions: targetActions } = setup(t);
  const result = await new WorkbenchRecoveryAdapter(target).applyRecords({
    mode: 'incremental', scopes: ['tasks'], records: [entry], confirmed: true,
  });
  assert.equal(result.imported, 1);
  const carried = targetActions.getGitHubUpgradeChecklist({ handoffId });
  assert.equal(carried.status, 'pending');
  assert.equal(carried.checksVersion, 0);
  const [source] = carried.sourceReceipts;
  assert.equal(source.status, 'accepted');
  assert.equal(source.checkHistoryIncomplete, true);
  assert.deepEqual(source.checks.map(check => [check.id, check.result]), [['task-archive', 'passed']]);
});

test('desktop Owner can follow the original handoff from a compact overview and guest calls are denied', async t => {
  const { store } = setup(t);
  vi.stubGlobal('fetch', async url => Response.json(releaseBody(url.split('/').at(-1))));
  let product;
  try {
    product = await createDesktopProduct({ store, stateDir: path.dirname(store.databasePath) });
    const Remote = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: class {
      constructor(ctx) { this.ctx = ctx; }
    } });
    const service = kind => new Remote({ invocation: { peer: { principal: { kind } } } }, store, {}, product);
    const owner = service('owner');
    const guest = service('guest');
    const call = async (method, ...args) => (await owner.invokeProductAction({ method, args })).value;
    const release = await call('refreshGitHubUpgradeRelease');
    const { tasks: [task] } = await call('createGitHubUpgradeHandoff', { releaseId: release.id });
    const summary = (await call('getWorkspaceOverview')).overviewHandoffs.find(item => item.id === task.id);
    assert.equal(summary.githubUpgradeStatus, 'pending');
    assert.equal((await call('getGitHubUpgradeChecklist', { handoffId: task.id })).status, 'pending');
    await assert.rejects(guest.invokeProductAction({ method: 'decideGitHubUpgradeChecklist',
      args: [{ handoffId: task.id, decision: 'accepted' }] }), /owner-required/);
    await call('decideGitHubUpgradeChecklist', { handoffId: task.id, decision: 'accepted' });
    const accepted = (await call('getWorkspaceOverview')).overviewHandoffs.find(item => item.id === task.id);
    assert.equal(accepted.githubUpgradeStatus, 'accepted');
  } finally {
    try { await product?.close(); }
    finally { vi.unstubAllGlobals(); }
  }
});
