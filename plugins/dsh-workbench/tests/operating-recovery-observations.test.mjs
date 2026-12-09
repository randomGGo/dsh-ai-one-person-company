import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';

import { createDouyinObservationService } from '../src/host/douyin-observation.mjs';
import { createGitHubProjectObservations } from '../src/host/github-project-observations.mjs';
import { applyOperatingObservationRecord, operatingObservationRecordIdentity, readOperatingObservationRecords } from '../src/host/recovery/operating-recovery-observations.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createOperationsWorkspaceActions } from '../src/host/operations-workspace.mjs';

const projectId = 'project-recovery-observations';
const cardId = 'card-recovery-observations';
const capturedAt = '2026-12-08T10:00:00.000Z';

function storeFor(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-operating-recovery-observations-'));
  const store = new WorkbenchStore(directory);
  t.onTestFinished(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  store.db.prepare(`INSERT INTO workbench_cards
    (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
    VALUES(?, 'Recovery fixture', 'Recovery project', 'agent-fixture', '', ?, ?)`)
    .run(cardId, capturedAt, capturedAt);
  store.db.prepare(`INSERT INTO workbench_cards
    (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
    VALUES('card-recovery-bound-account', 'Bound account fixture', 'Recovery project', 'agent-fixture', '', ?, ?)`)
    .run(capturedAt, capturedAt);
  return store;
}

function initServices(store) {
  const github = createGitHubProjectObservations({ db: store.db, isOwnerAction: () => true,
    validateScope: scope => scope.projectId === projectId && scope.cardId === cardId });
  const douyin = createDouyinObservationService({ store, reader: () => { throw new Error('recovery must not read the live account'); } });
  return { github, douyin };
}

test('operating observations restore idempotently as non-authorizing history readable through both feature services', async t => {
  const source = storeFor(t);
  const target = storeFor(t);
  const sourceServices = initServices(source);
  const targetServices = initServices(target);

  source.db.prepare(`INSERT INTO workbench_github_project_bindings
    (binding_id,project_id,project_card_id,repository_owner,repository_name,status,traffic_permission,last_success_at,created_at,updated_at)
    VALUES('github-binding-fixture',?,?,?,'sample','active',1,?,?,?)`)
    .run(projectId, cardId, 'openai', capturedAt, capturedAt, capturedAt);
  source.db.prepare(`INSERT INTO workbench_github_project_observations
    (observation_id,binding_id,project_id,project_card_id,repository_owner,repository_name,metric,captured_at,payload_json)
    VALUES('github-observation-fixture','github-binding-fixture',?,?,?,'sample','stars',?,?)`)
    .run(projectId, cardId, 'openai', capturedAt, JSON.stringify({ count: 37, url: 'https://github.com/openai/sample' }));
  source.db.prepare(`INSERT INTO workbench_github_project_observations
    (observation_id,binding_id,project_id,project_card_id,repository_owner,repository_name,metric,captured_at,payload_json)
    VALUES('github-legacy-release','github-binding-fixture',?,?,?,'sample','releases',?,?)`)
    .run(projectId, cardId, 'openai', capturedAt, JSON.stringify([{ id: 22, tag: 'v0.9', title: '',
      url: 'https://github.com/openai/sample/releases/tag/v0.9', publishedAt: null }]));
  source.db.prepare(`INSERT INTO workbench_github_project_observations
    (observation_id,binding_id,project_id,project_card_id,repository_owner,repository_name,metric,captured_at,payload_json)
    VALUES('github-invalid-legacy-row','github-binding-fixture',?,?,?,'sample','stars',?,?)`)
    .run(projectId, cardId, 'openai', capturedAt, JSON.stringify({ count: 99, token: 'must be skipped' }));
  target.db.prepare(`INSERT INTO workbench_github_project_bindings
    (binding_id,project_id,project_card_id,repository_owner,repository_name,status,traffic_permission,created_at,updated_at)
    VALUES('github-binding-fixture',?,?,?,'new-repository','disconnected',0,?,?)`)
    .run(projectId, cardId, 'openai', capturedAt, capturedAt);

  sourceServices.douyin.importObservation({ cardId, accountIdentity: null, kind: 'manual', data: {
    sourceLabel: 'synthetic recovery evidence', observedAt: '2026-12-08T18:00:00+08:00',
    audiencePeriod: '2026-12-01 至 2026-12-07',
    audience: { totalFollowers: 1200, netFollowerChange: -3, followersGained: 5 },
    works: [{ workId: 'synthetic-work', title: 'Synthetic work', releaseDate: '2026-12-07', metrics: { playCount: 40, completionRate: 62 } }],
  } });
  source.db.prepare('UPDATE workbench_project_douyin_settings SET enabled=0 WHERE card_id=?').run(cardId);
  target.db.prepare('INSERT INTO workbench_project_douyin_settings(card_id,enabled,updated_at) VALUES(?,0,?)').run(cardId, capturedAt);
  source.db.prepare(`INSERT INTO workbench_preview_douyin_accounts
    (account_identity,card_id,reader_scope,selected_work_json,tracking_enabled,last_attempt_day,last_status,
      last_success_at,last_snapshot_id,failure_count,next_allowed_at,updated_at)
    VALUES('synthetic-douyin-account','card-recovery-bound-account','card-recovery-bound-account',NULL,1,NULL,'ok',?,NULL,0,NULL,?)`)
    .run(capturedAt, capturedAt);
  source.db.prepare('INSERT INTO workbench_project_douyin_accounts(card_id,account_identity) VALUES(?,?)')
    .run('card-recovery-bound-account', 'synthetic-douyin-account');
  source.db.prepare(`INSERT INTO workbench_preview_douyin_snapshots
    (snapshot_id,account_identity,observed_at,audience_period,works_coverage,audience_json,works_json,quality,created_at,source_json)
    VALUES('synthetic-live-snapshot','synthetic-douyin-account',?,'2026-12-01 至 2026-12-07','latest_three_published_visible',?,?,'complete',?,NULL)`)
    .run(capturedAt, JSON.stringify({ totalFollowers: 1200, netFollowerChange: -2 }),
      JSON.stringify([{ workId: 'live-work', title: 'Observed work', releaseDate: '2026-12-07', visibility: 'published', metrics: { playCount: 54 } }]), capturedAt);
  target.db.prepare('INSERT INTO workbench_project_douyin_settings(card_id,enabled,updated_at) VALUES(?,0,?)')
    .run('card-recovery-bound-account', capturedAt);

  const records = readOperatingObservationRecords(source.db);
  assert.deepEqual(records.map(item => item.type).sort(), [
    'project:douyin-binding', 'project:douyin-binding', 'project:douyin-snapshot', 'project:douyin-snapshot',
    'project:github-observation', 'project:github-observation',
  ]);
  assert.equal(records.some(item => JSON.stringify(item).includes('token')), false);
  for (const item of records) applyOperatingObservationRecord(target.db, item);
  for (const item of records) applyOperatingObservationRecord(target.db, item);

  const github = targetServices.github.getGitHubProjectObservations({ bindingId: 'github-binding-fixture' });
  assert.deepEqual(github.metrics, {});
  const oldSourceHistory = targetServices.github.listGitHubProjectHistory({ projectId, cardId, owner: 'openai', repository: 'sample' });
  assert.equal(oldSourceHistory.length, 2);
  assert.equal(oldSourceHistory.find(item => item.metric === 'releases').data[0].title, 'v0.9');
  assert.equal(oldSourceHistory.find(item => item.metric === 'stars').data.count, 37);
  assert.equal(target.db.prepare('SELECT count(*) AS count FROM workbench_github_project_observations').get().count, 2);

  const manualImport = targetServices.douyin.getProjectDouyin(cardId);
  assert.equal(manualImport.disabled, true);
  assert.equal(manualImport.binding.trackingEnabled, false);
  assert.equal(manualImport.binding.readerScope, 'manual-import');
  assert.equal(manualImport.binding.lastStatus, 'local_import');
  assert.equal(manualImport.history[0].source.kind, 'manual');
  assert.equal(manualImport.history[0].works[0].workId, 'synthetic-work');
  const disconnected = targetServices.douyin.getProjectDouyin('card-recovery-bound-account');
  assert.equal(disconnected.disabled, true);
  assert.equal(disconnected.binding.trackingEnabled, false);
  assert.equal(disconnected.binding.readerScope, 'card-recovery-bound-account');
  assert.equal(disconnected.binding.lastStatus, 'disconnected');
  assert.equal(disconnected.history[0].source, undefined);
  assert.equal(disconnected.history[0].works[0].workId, 'live-work');
  const operations = createOperationsWorkspaceActions({ store: target, requireOwner() {} });
  const restoredCardId = 'card-recovery-bound-account';
  await operations.addOperatingProjectCapability({ cardId: restoredCardId, capability: 'douyin' });
  assert.equal(operations.listOperatingSourceAttention().some(item => item.cardId === restoredCardId), false);
  targetServices.douyin.setProjectDouyinEnabled({ cardId: restoredCardId, enabled: true });
  const issues = operations.listOperatingSourceAttention().filter(item => item.cardId === restoredCardId);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, 'red');
  assert.equal(issues[0].reason, 'disconnected');
  assert.equal(issues[0].resolvedAt, null);
  assert.equal(targetServices.douyin.getProjectDouyin(restoredCardId).observedSnapshot.id, 'synthetic-live-snapshot');
  assert.equal(target.db.prepare('SELECT count(*) AS count FROM workbench_preview_douyin_snapshots').get().count, 2);
});

test('rejects identity, timestamp, sensitive payload, ownership, and conflicting duplicate changes', t => {
  const target = storeFor(t);
  const { github } = initServices(target);
  target.db.prepare(`INSERT INTO workbench_github_project_bindings
    (binding_id,project_id,project_card_id,repository_owner,repository_name,status,traffic_permission,created_at,updated_at)
    VALUES('github-binding-fixture',?,?,?,'sample','disconnected',0,?,?)`)
    .run(projectId, cardId, 'openai', capturedAt, capturedAt);
  const item = { type: 'project:github-observation', id: 'github-observation-fixture', updatedAt: capturedAt, value: {
    observation_id: 'github-observation-fixture', binding_id: 'github-binding-fixture', project_id: projectId,
    project_card_id: cardId, repository_owner: 'openai', repository_name: 'sample', metric: 'stars', captured_at: capturedAt,
    payload_json: JSON.stringify({ count: 37, url: 'https://github.com/openai/sample' }),
  } };
  assert.throws(() => applyOperatingObservationRecord(target.db, { ...item, updatedAt: '2026-12-08T10:00:01.000Z' }), /identity-invalid/);
  assert.throws(() => operatingObservationRecordIdentity(item.type, { ...item.value, payload_json: JSON.stringify({ count: 37, token: 'ghp_sensitivefakevalue123456789' }) }), /payload-invalid/);
  assert.throws(() => operatingObservationRecordIdentity(item.type, { ...item.value,
    payload_json: JSON.stringify({ count: 37, url: 'https://github.com/someone-else/other-repo' }) }), /payload-invalid/);
  assert.throws(() => applyOperatingObservationRecord(target.db, { ...item, value: { ...item.value, project_card_id: 'other-card' } }), /binding-mismatch/);

  applyOperatingObservationRecord(target.db, item);
  assert.throws(() => applyOperatingObservationRecord(target.db, { ...item, value: { ...item.value,
    payload_json: JSON.stringify({ count: 38, url: 'https://github.com/openai/sample' }) } }), /conflict/);
  assert.equal(github.getGitHubProjectObservations({ bindingId: 'github-binding-fixture' }).metrics.stars.data.count, 37);

  const douyinBinding = { account_identity: 'existing-douyin-account', card_id: cardId, reader_scope: cardId,
    last_success_at: capturedAt, updated_at: capturedAt };
  target.db.prepare(`INSERT INTO workbench_preview_douyin_accounts
    (account_identity,card_id,reader_scope,tracking_enabled,last_status,last_success_at,updated_at)
    VALUES(?,?,?,1,'ok',?,?)`).run(douyinBinding.account_identity, cardId, cardId, capturedAt, capturedAt);
  const bindingItem = { type: 'project:douyin-binding', id: operatingObservationRecordIdentity('project:douyin-binding', douyinBinding),
    updatedAt: capturedAt, value: douyinBinding };
  assert.throws(() => applyOperatingObservationRecord(target.db, bindingItem), /binding-conflict/);
  assert.equal(target.db.prepare('SELECT tracking_enabled FROM workbench_preview_douyin_accounts WHERE account_identity=?')
    .get(douyinBinding.account_identity).tracking_enabled, 1);
});

test('does not fail a partial-schema backup when Douyin snapshot table is absent', t => {
  const store = storeFor(t);
  initServices(store);
  store.db.prepare('INSERT INTO workbench_project_douyin_accounts(card_id,account_identity) VALUES(?,?)').run(cardId, 'legacy-account');
  store.db.exec('DROP TABLE workbench_preview_douyin_snapshots');
  assert.deepEqual(readOperatingObservationRecords(store.db), []);
});
