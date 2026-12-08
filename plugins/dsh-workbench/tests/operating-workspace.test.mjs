import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { assertOperatingSchemaReadyForLiveUpdate } from '../src/host/update-maintenance.mjs';
import { createOperationsWorkspaceActions } from '../src/host/operations-workspace.mjs';
import { groupCardsByProject } from '../src/client/overview.mjs';
import { latestThreeDouyinWorks } from '../src/shared/douyin-observation.mjs';

test('one project request creates one stable card and reuses its video team, with same-name projects separate', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'operating-workspace-'));
  const store = new WorkbenchStore(directory);
  t.onTestFinished(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  ensureDefaultOrganization(store);
  const before = store.db.prepare('PRAGMA schema_version').get().schema_version;
  assert.throws(() => assertOperatingSchemaReadyForLiveUpdate(store.db), /live-update-cold-install-required/);
  assert.equal(store.db.prepare('PRAGMA schema_version').get().schema_version, before);
  const api = createOperationsWorkspaceActions({ store, requireOwner() {} });
  const request = { requestId: randomUUID(), name: '合成同名项目', preset: 'video' };
  const first = await api.createOperatingProject(request);
  assert.equal(first.videoTeam.length, 4);
  assert.deepEqual((await api.createOperatingProject(request)).videoTeam, first.videoTeam);
  const second = await api.createOperatingProject({ ...request, requestId: randomUUID(), preset: 'github' });
  await api.addOperatingProjectCapability({ cardId: second.card.id, capability: 'douyin' });
  assert.equal((await api.addOperatingProjectCapability({ cardId: second.card.id, capability: 'douyin' })).capabilities.length, 2);
  const anchors = new Set(api.listOperatingProjects().map(item => item.cardId));
  const projects = groupCardsByProject(store.listCards(), store.listAgents(), [], undefined, anchors).filter(item => item.name === request.name);
  assert.deepEqual(projects.map(item => item.anchorCardId).sort(), [first.card.id, second.card.id].sort());
});

test('live update preflight requires the archive recovery pending drafts tables', () => {
  const names = new Set([
    'workbench_github_release_changes', 'workbench_github_upgrade_tasks', 'workbench_operating_projects',
    'workbench_operating_capabilities', 'workbench_operating_capability_history', 'workbench_operating_preferences',
    'workbench_operating_team', 'workbench_attention_visibility', 'workbench_archive_recovery_policy',
    'workbench_github_project_bindings', 'workbench_github_project_observations',
    'workbench_project_douyin_settings', 'workbench_project_douyin_accounts',
    'workbench_archive_recovery_pending_tasks', 'workbench_archive_recovery_pending_agent_instructions',
  ]);
  const db = { prepare(sql) {
    if (sql.includes('sqlite_master')) return { all: () => [...names].map(name => ({ name })) };
    if (sql.includes('table_info(workbench_operating_capabilities)')) return { all: () => [{ name: 'updated_at' }] };
    throw new Error('unexpected-preflight-query');
  } };
  assert.doesNotThrow(() => assertOperatingSchemaReadyForLiveUpdate(db));
  for (const name of ['workbench_archive_recovery_pending_tasks', 'workbench_archive_recovery_pending_agent_instructions']) {
    names.delete(name);
    assert.throws(() => assertOperatingSchemaReadyForLiveUpdate(db), /live-update-cold-install-required/);
    names.add(name);
  }
});

test('project Douyin scope keeps the three newest known publications and preserves explicit metric zeros', () => {
  const works = [1, 5, 2, 3, 4].map(day => ({ workId: String(day), releaseDate: `2026-12-0${day}`, metrics: {
    playCount: 0, followersGained: 2, likeCount: 10,
  } }));
  const recent = latestThreeDouyinWorks(works);
  assert.deepEqual(recent.map(item => item.workId), ['5', '4', '3']);
  assert.deepEqual(recent[0].metrics, { playCount: 0, followersGained: 2 });
});
