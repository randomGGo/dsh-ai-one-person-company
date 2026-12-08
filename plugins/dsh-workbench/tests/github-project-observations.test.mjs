import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';

import { createGitHubProjectObservations } from '../src/host/github-project-observations.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';

const projectId = '11111111-1111-4111-8111-111111111111';
const cardId = '22222222-2222-4222-8222-222222222222';
const now = () => new Date('2026-12-08T10:00:00.000Z');

function response(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function repoFixture(owner, repository) {
  return {
    html_url: `https://github.com/${owner}/${repository}`,
    stargazers_count: 37,
  };
}

function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'github-observations-'));
  const store = new WorkbenchStore(directory);
  const requests = [];
  let ownerAction = true;
  let scopeValid = true;
  let fixtureOwner = 'openai';
  let fixtureRepo = 'sample';
  const fetchImpl = async (url, init) => {
    requests.push({ url, headers: init.headers });
    if (url.endsWith('/traffic/views') || url.endsWith('/traffic/clones')) return response({ count: 8, uniques: 5, views: [], clones: [] });
    if (url.endsWith('/releases?per_page=10')) return response([{ id: 9, tag_name: 'v1.0', name: 'First', html_url: 'https://github.com/openai/sample/releases/tag/v1.0',
      published_at: '2026-12-01T00:00:00Z', prerelease: false, draft: false, assets: [{ id: 6, name: 'bundle.zip', size: 40, download_count: 3,
        browser_download_url: 'https://github.com/OPENAI/SAMPLE/releases/download/v1.0/bundle.zip' },
      { id: 7, name: 'external.zip', size: 40, download_count: 0, browser_download_url: 'https://example.com/bundle.zip' }] }]);
    if (url.endsWith('/issues?state=all&per_page=20')) return response([
      { id: 1, number: 1, title: 'Feedback', state: 'open', html_url: 'https://github.com/openai/sample/issues/1', updated_at: '2026-12-01T00:00:00Z', comments: 2 },
      { id: 2, number: 2, title: 'PR', state: 'open', pull_request: {}, html_url: 'https://github.com/openai/sample/pull/2', updated_at: '2026-12-01T00:00:00Z', comments: 0 },
    ]);
    return response(repoFixture(fixtureOwner, fixtureRepo));
  };
  const actions = createGitHubProjectObservations({ db: store.db, isOwnerAction: () => ownerAction,
    validateScope: target => scopeValid && target.projectId === projectId && target.cardId === cardId, fetchImpl,
    credentialProvider: options.credentialProvider, now });
  const bind = (owner = 'openai', repository = 'sample') => actions.bindGitHubProject({ projectId, cardId, owner, repository });
  t.onTestFinished(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { actions, bind, requests, store, setOwner: value => { ownerAction = value; },
    setScope: value => { scopeValid = value; }, setFixture: (owner, repo) => { fixtureOwner = owner; fixtureRepo = repo; } };
}

test('binding anchors on project and card, caches public release/star/feedback data and keeps release assets', async t => {
  const { actions, bind, requests } = setup(t);
  const binding = bind();
  assert.equal(actions.getGitHubProjectBinding({ projectId, cardId }).binding_id, binding.binding_id);
  assert.equal(bind('OPENAI', 'SAMPLE').binding_id, binding.binding_id);
  const result = await actions.refreshGitHubProject({ bindingId: binding.binding_id });
  assert.equal(result.projectId, projectId);
  assert.equal(result.cardId, cardId);
  assert.equal(result.repository, 'openai/sample');
  assert.equal(result.metrics.stars.data.count, 37);
  assert.equal(result.metrics.feedback.data.length, 1);
  assert.equal(result.metrics.releases.data[0].assets[0].downloadUrl.toLowerCase(), 'https://github.com/openai/sample/releases/download/v1.0/bundle.zip');
  assert.equal(result.metrics.releases.data[0].assets.length, 1);
  assert.deepEqual(actions.listGitHubProjectSources({ projectId, cardId }).map(item => ({ ...item })),
    [{ owner: 'openai', repository: 'sample', latestAt: now().toISOString() }]);
  assert.equal(requests.some(item => item.url.includes('/traffic/')), false);
  assert.ok(result.lastSuccessAt);
});

test('disable takes no data, same source reconnect keeps history, and source swap history stays queryable by source', async t => {
  const { actions, bind, requests, setFixture } = setup(t);
  const original = bind();
  await actions.refreshGitHubProject({ bindingId: original.binding_id });
  const historyBefore = actions.listGitHubProjectHistory({ projectId, cardId, owner: 'openai', repository: 'sample' });
  assert.ok(historyBefore.length);
  actions.setGitHubProjectStatus({ bindingId: original.binding_id, status: 'disabled' });
  const count = requests.length;
  await assert.rejects(actions.refreshGitHubProject({ bindingId: original.binding_id }), /source-inactive/);
  assert.equal(requests.length, count);
  const reconnected = bind();
  assert.equal(reconnected.binding_id, original.binding_id);
  assert.ok(actions.listGitHubProjectHistory({ projectId, cardId, owner: 'openai', repository: 'sample' }).length);
  setFixture('example', 'other');
  const changed = bind('example', 'other');
  assert.equal(changed.last_success_at, null);
  await actions.refreshGitHubProject({ bindingId: original.binding_id });
  assert.equal(actions.getGitHubProjectObservations({ bindingId: original.binding_id }).repository, 'example/other');
  assert.ok(actions.listGitHubProjectHistory({ projectId, cardId, owner: 'openai', repository: 'sample' }).length);
});

test('traffic requires an explicit permission and transient credential; credentials are never stored', async t => {
  const credentialProvider = { getGitHubToken: async () => 'synthetic-private-token' };
  const { actions, bind, requests, store } = setup(t, { credentialProvider });
  const binding = bind();
  await assert.rejects(actions.refreshGitHubProject({ bindingId: binding.binding_id, includeTraffic: true }), /traffic-permission-required/);
  actions.setGitHubTrafficPermission({ bindingId: binding.binding_id, enabled: true });
  const result = await actions.refreshGitHubProject({ bindingId: binding.binding_id, includeTraffic: true });
  assert.equal(result.metrics.traffic.data.viewCount, 8);
  assert.equal(requests.filter(item => item.url.includes('/traffic/')).length, 2);
  assert.ok(requests.filter(item => item.url.includes('/traffic/')).every(item => item.headers.authorization === 'Bearer synthetic-private-token'));
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM workbench_github_project_observations WHERE payload_json LIKE '%synthetic-private-token%'").get().n, 0);
});

test('non-owner cannot bind, refresh, or read saved observations', async t => {
  const { actions, bind, setOwner } = setup(t);
  const binding = bind();
  setOwner(false);
  assert.throws(() => actions.getGitHubProjectObservations({ bindingId: binding.binding_id }), /owner-required/);
  assert.throws(() => actions.bindGitHubProject({ projectId, cardId, owner: 'x', repository: 'y' }), /owner-required/);
  await assert.rejects(actions.refreshGitHubProject({ bindingId: binding.binding_id }), /owner-required/);
});

test('project and card scope is revalidated for binding lookups and observation actions', async t => {
  const { actions, bind, setScope } = setup(t);
  const binding = bind();
  setScope(false);
  assert.throws(() => actions.getGitHubProjectBinding({ projectId, cardId }), /scope-invalid/);
  assert.throws(() => actions.getGitHubProjectObservations({ bindingId: binding.binding_id }), /scope-invalid/);
  await assert.rejects(actions.refreshGitHubProject({ bindingId: binding.binding_id }), /scope-invalid/);
});
