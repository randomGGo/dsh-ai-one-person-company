import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';

import { createGitHubProjectObservations } from '../src/host/github-project-observations.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createOperationsWorkspaceActions, effectiveOperatingCapabilityVersion, operatingSourceBlocker, rollBackUnverifiedGitHubVersion } from '../src/host/operations-workspace.mjs';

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
  const scopedProjectId = options.sameProject ? cardId : projectId;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'github-observations-'));
  const store = new WorkbenchStore(directory);
  const requests = [];
  let ownerAction = true;
  let scopeValid = true;
  let fixtureOwner = 'openai';
  let fixtureRepo = 'sample';
  const fetchImpl = async (url, init) => {
    requests.push({ url, headers: init.headers });
    if (url.includes('/traffic/')) return options.trafficResponse?.(url) || response({ count: 8, uniques: 5, views: [], clones: [] });
    const overridden = options.publicResponse?.(url, init);
    if (overridden !== undefined) return overridden;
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
    validateScope: target => scopeValid && target.projectId === scopedProjectId && target.cardId === cardId, fetchImpl,
    credentialProvider: options.credentialProvider, now: options.now ?? now });
  const bind = (owner = 'openai', repository = 'sample') => actions.bindGitHubProject({ projectId: scopedProjectId, cardId, owner, repository });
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

test('keeps the last verified GitHub data until a reconnect actually reads a new public snapshot', async t => {
  let instant = '2026-12-08T10:00:00.000Z';
  let fail;
  const { actions, bind, requests, store } = setup(t, {
    sameProject: true,
    now: () => new Date(instant),
    publicResponse: (url, init) => url.includes('/releases?') ? fail?.(init) : undefined,
  });
  store.saveCard({ id: cardId, title: '合成 GitHub 重连', projectName: '合成 GitHub 重连', createOnly: true });
  const attention = createOperationsWorkspaceActions({ store, requireOwner() {} }).listOperatingSourceAttention;
  const { binding_id: bindingId } = bind();
  const prior = await actions.refreshGitHubProject({ bindingId });
  instant = '2026-12-08T11:00:00.000Z';
  fail = () => Promise.reject(new TypeError('synthetic transport unavailable'));
  await assert.rejects(actions.refreshGitHubProject({ bindingId }), /github-project-network-unavailable/);
  let after = actions.getGitHubProjectObservations({ bindingId });
  assert.equal(after.status, 'disconnected');
  assert.equal(after.lastSuccessAt, prior.lastSuccessAt);
  assert.deepEqual(after.metrics, prior.metrics);
  const [issue] = attention();
  assert.equal(issue.severity, 'yellow');
  assert.equal(bind().status, 'disconnected');
  instant = '2026-12-08T12:00:00.000Z';
  fail = init => {
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 301, headers: { location: 'https://api.github.com/repos/openai/renamed' } });
  };
  await assert.rejects(actions.refreshGitHubProject({ bindingId }), /github-project-source-moved/);
  assert.ok(requests.every(entry => !entry.url.includes('/renamed')));
  assert.deepEqual(attention().map(({ id, severity }) => [id, severity]), [[issue.id, 'red']]);
  instant = '2026-12-08T13:00:00.000Z';
  fail = () => response({}, 403);
  await assert.rejects(actions.refreshGitHubProject({ bindingId }), /github-project-source-access-denied/);
  assert.deepEqual(attention().map(({ id, severity }) => [id, severity]), [[issue.id, 'red']]);
  instant = '2026-12-08T14:00:00.000Z';
  fail = () => response({ unexpected: true });
  await assert.rejects(actions.refreshGitHubProject({ bindingId }), /github-project-invalid-response/);
  after = actions.getGitHubProjectObservations({ bindingId });
  assert.equal(after.lastSuccessAt, prior.lastSuccessAt);
  assert.deepEqual(after.metrics, prior.metrics);
  fail = undefined;
  instant = '2026-12-08T15:00:00.000Z';
  const next = await actions.refreshGitHubProject({ bindingId });
  assert.equal(next.status, 'active');
  assert.equal(next.lastSuccessAt, instant);
  assert.equal(next.lastError, null);
  assert.deepEqual(attention().map(({ id, severity }) => [id, severity]), [[issue.id, 'green']]);
  assert.deepEqual(actions.listGitHubProjectHistory({ projectId: cardId, cardId, owner: 'openai', repository: 'sample', metric: 'stars' })
    .map(({ capturedAt, data }) => [capturedAt, data.count]), [[instant, 37], [prior.lastSuccessAt, 37]]);
});

test('rejects stale results after a disable and reconnect of the same repository', async t => {
  let pending;
  let completeStale;
  const { actions, bind } = setup(t, {
    publicResponse: url => url.includes('/releases?') ? pending : undefined,
  });
  const { binding_id: bindingId } = bind();
  pending = new Promise(resolve => { completeStale = resolve; });
  const first = actions.refreshGitHubProject({ bindingId });
  actions.setGitHubProjectStatus({ bindingId, status: 'disabled' });
  assert.equal(bind().binding_id, bindingId);
  pending = undefined;
  completeStale(response([]));
  await assert.rejects(first, /github-project-binding-changed/);
  assert.deepEqual(actions.getGitHubProjectObservations({ bindingId }).metrics, {});
  const next = await actions.refreshGitHubProject({ bindingId });
  assert.equal(next.status, 'active');
  assert.equal(next.metrics.releases.data[0].tag, 'v1.0');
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


test('keeps current public data and the last complete traffic snapshot when a traffic read fails', async t => {
  let instant = '2026-12-08T10:00:00.000Z';
  let trafficFailure;
  const { actions, bind, requests } = setup(t, {
    credentialProvider: { getGitHubToken: async () => 'synthetic-private-token' },
    now: () => new Date(instant),
    trafficResponse: url => url.endsWith('/traffic/clones') && trafficFailure,
  });
  const { binding_id: bindingId } = bind();
  actions.setGitHubTrafficPermission({ bindingId, enabled: true });
  const previous = await actions.refreshGitHubProject({ bindingId, includeTraffic: true });
  const originalTraffic = previous.metrics.traffic;
  assert.equal(originalTraffic.data.cloneCount, 8);

  for (const [hour, reply, expected] of [
    ['11', response({ message: 'Forbidden' }, 403), 'github-project-traffic-access-denied'],
    ['12', new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }), 'github-project-traffic-rate-limited'],
    ['13', response({ clones: [] }), 'github-project-traffic-invalid-response'],
  ]) {
    instant = '2026-12-08T' + hour + ':00:00.000Z';
    trafficFailure = reply;
    await assert.rejects(actions.refreshGitHubProject({ bindingId, includeTraffic: true }), { message: expected });
    const after = actions.getGitHubProjectObservations({ bindingId });
    assert.equal(after.status, 'active');
    assert.equal(after.lastError, expected);
    assert.equal(after.metrics.releases.capturedAt, instant);
    assert.equal(after.metrics.stars.capturedAt, instant);
    assert.equal(after.metrics.feedback.capturedAt, instant);
    assert.deepEqual(after.metrics.traffic, originalTraffic);
  }

  trafficFailure = response({ count: 0, uniques: 0, clones: [] });
  instant = '2026-12-08T14:00:00.000Z';
  const recovered = await actions.refreshGitHubProject({ bindingId, includeTraffic: true });
  assert.equal(recovered.lastError, null);
  assert.equal(recovered.metrics.traffic.capturedAt, instant);
  assert.equal(recovered.metrics.traffic.data.cloneCount, 0);
  assert.ok(requests.filter(item => !item.url.includes('/traffic/')).every(item => !item.headers.authorization));
});

test('only a new traffic snapshot can resolve the original traffic reminder', async t => {
  const { store } = setup(t);
  const card = store.saveCard({ title: '合成流量提醒', projectName: '合成流量提醒' });
  const operations = createOperationsWorkspaceActions({ store, requireOwner() {} });
  await operations.addOperatingProjectCapability({ cardId: card.id, capability: 'github' });
  let instant = '2026-12-08T10:00:00.000Z';
  let allowed = true;
  const actions = createGitHubProjectObservations({ db: store.db, isOwnerAction: () => true, validateScope: () => true,
    now: () => new Date(instant), credentialProvider: { getGitHubToken: async () => 'synthetic-traffic-credential' },
    resolveVersion: ({ cardId }) => effectiveOperatingCapabilityVersion(store, cardId, 'github'),
    fetchImpl: async url => url.includes('/traffic/') ? (allowed ? response({ count: 1, uniques: 1 }) : response({}, 403))
      : response(url.includes('/releases?') || url.includes('/issues?') ? [] : repoFixture('synthetic', 'repository')),
  });
  const { binding_id: bindingId } = actions.bindGitHubProject({ projectId: card.id, cardId: card.id, owner: 'synthetic', repository: 'repository' });
  const permit = enabled => actions.setGitHubTrafficPermission({ bindingId, enabled });
  const refresh = includeTraffic => actions.refreshGitHubProject({ bindingId, includeTraffic });
  const list = operations.listOperatingSourceAttention;

  permit(true);
  await refresh(true);
  instant = '2026-12-08T11:00:00.000Z';
  allowed = false;
  await assert.rejects(refresh(true), /traffic-access-denied/);
  const [original] = list();
  assert.equal(original.severity, 'red');

  instant = '2026-12-08T12:00:00.000Z';
  await refresh(false);
  assert.deepEqual(list().map(({ id, severity }) => ({ id, severity })), [{ id: original.id, severity: 'red' }]);

  permit(false);
  instant = '2026-12-08T13:00:00.000Z';
  await refresh(false);
  assert.deepEqual(list(), []);
  permit(true);
  assert.equal(list()[0].id, original.id);
  operations.setOperatingCapabilityVersion({ cardId: card.id, capability: 'github', expectedVersion: 2, version: 1 });
  assert.deepEqual(list(), []);
  operations.setOperatingCapabilityVersion({ cardId: card.id, capability: 'github', expectedVersion: 1, version: 2 });
  assert.equal(list()[0].id, original.id);

  allowed = true;
  instant = '2026-12-08T14:00:00.000Z';
  await refresh(true);
  const [repaired] = list();
  assert.equal(repaired.id, original.id);
  assert.equal(repaired.severity, 'green');
  assert.equal(repaired.startedAt, original.startedAt);
  assert.equal(repaired.resolvedAt, instant);
  assert.equal(repaired.evidence.kind, 'github-traffic');
  assert.equal(repaired.evidence.capturedAt, instant);
  assert.equal(store.db.prepare('SELECT metric FROM workbench_github_project_observations WHERE observation_id=?')
    .get(repaired.evidence.id).metric, 'traffic');
  operations.setOperationsAttentionVisibility({ issueId: repaired.id, action: 'collapse' });
  assert.equal(list()[0].visibility, 'collapse');
  assert.deepEqual(list()[0].evidence, repaired.evidence);

  allowed = false;
  instant = '2026-12-08T15:00:00.000Z';
  await assert.rejects(refresh(true), /traffic-access-denied/);
  const { id, severity } = list().find(item => item.id !== repaired.id);
  assert.equal(severity, 'red');
  assert.deepEqual(list().map(item => item.id), [repaired.id, id]);
});

test('checks the module version and observed metrics without losing history on rollback', async t => {
  const { store, requests } = setup(t);
  const card = store.saveCard({ title: '合成模块版本', projectName: '合成模块版本' });
  const operations = createOperationsWorkspaceActions({ store, requireOwner() {} });
  await operations.addOperatingProjectCapability({ cardId: card.id, capability: 'github' });
  const actions = createGitHubProjectObservations({ db: store.db, isOwnerAction: () => true, validateScope: () => true,
    resolveVersion: ({ cardId }) => effectiveOperatingCapabilityVersion(store, cardId, 'github'),
    fetchImpl: async url => {
      requests.push(url);
      return url.includes('/releases') || url.includes('/issues') ? response([]) : response(repoFixture('synthetic', 'repo'));
    } });
  const binding = actions.bindGitHubProject({ projectId: card.id, cardId: card.id, owner: 'synthetic', repository: 'repo' });
  const change = (expectedVersion, version) => operations.setOperatingCapabilityVersion({ cardId: card.id, capability: 'github', expectedVersion, version });
  const blocker = goal => operatingSourceBlocker(store, { cardId: card.id, goal });
  assert.throws(() => change(2, 9), /version-invalid/);
  assert.equal(effectiveOperatingCapabilityVersion(store, card.id, 'github'), 2);
  change(2, 1);
  await actions.refreshGitHubProject({ bindingId: binding.binding_id });
  assert.equal(requests.length, 1);
  assert.equal(blocker('核对 GitHub 发行'), null);
  assert.equal(blocker('读取 GitHub 星标和反馈'), 'github-source-required');
  change(1, 2);
  assert.equal(blocker('读取 GitHub 星标和反馈'), 'github-source-required');
  await actions.refreshGitHubProject({ bindingId: binding.binding_id });
  assert.equal(requests.length, 4);
  assert.equal(blocker('读取 GitHub 星标和反馈'), null);
  change(2, 1);
  assert.equal(blocker('读取 GitHub 星标和反馈'), 'github-source-required');
  assert.deepEqual(actions.listGitHubProjectHistory({ projectId: card.id, cardId: card.id, owner: 'synthetic', repository: 'repo', metric: 'stars' })
    .map(item => item.data.count), [37]);
  assert.equal(actions.getGitHubProjectBinding({ projectId: card.id, cardId: card.id }).binding_id, binding.binding_id);
});

test('automatically rolls back only an unverified GitHub upgrade when the release endpoint still works', async t => {
  const { store } = setup(t);
  const card = store.saveCard({ title: '合成回退', projectName: '合成回退' });
  const operations = createOperationsWorkspaceActions({ store, requireOwner() {} });
  await operations.addOperatingProjectCapability({ cardId: card.id, capability: 'github' });
  const change = (expectedVersion, version) => operations.setOperatingCapabilityVersion({ cardId: card.id, capability: 'github', expectedVersion, version });
  const resolveVersion = ({ cardId }) => effectiveOperatingCapabilityVersion(store, cardId, 'github');
  let extrasStatus = 200;
  const actions = createGitHubProjectObservations({ db: store.db, isOwnerAction: () => true, validateScope: () => true, resolveVersion,
    rollBackVersion: input => rollBackUnverifiedGitHubVersion(store, input),
    fetchImpl: async url => url.includes('/releases') ? response([])
      : extrasStatus !== 200 ? response({}, extrasStatus) : url.includes('/issues') ? response([]) : response(repoFixture('synthetic', 'workspace')) });
  const binding = actions.bindGitHubProject({ projectId: card.id, cardId: card.id, owner: 'synthetic', repository: 'workspace' });
  const refresh = () => actions.refreshGitHubProject({ bindingId: binding.binding_id });
  await refresh(); // Keep old v2 history even through the next failed explicit upgrade.
  change(2, 1);
  change(1, 2);
  const newTrial = '2099-01-01T00:00:00.000Z';
  store.db.prepare("UPDATE workbench_operating_capabilities SET updated_at=? WHERE card_id=? AND capability='github'").run(newTrial, card.id);
  store.db.prepare(`UPDATE workbench_operating_capability_history SET changed_at=? WHERE row_id=
    (SELECT max(row_id) FROM workbench_operating_capability_history WHERE card_id=? AND capability='github')`).run(newTrial, card.id);
  extrasStatus = 500;
  const fallback = await refresh();
  assert.equal(fallback.moduleVersion, 1);
  assert.equal(fallback.status, 'active');
  assert.equal(fallback.lastError, 'github-project-module-rolled-back');
  assert.equal(fallback.metrics.stars.data.count, 37);
  assert.equal(actions.getGitHubProjectBinding({ projectId: card.id, cardId: card.id }).binding_id, binding.binding_id);
  assert.deepEqual({ ...store.db.prepare(`SELECT old_version AS prior,new_version AS next FROM workbench_operating_capability_history
    WHERE card_id=? ORDER BY row_id DESC LIMIT 1`).get(card.id) }, { prior: 2, next: 1 });
  change(1, 2);
  extrasStatus = 200;
  await refresh();
  extrasStatus = 500;
  await assert.rejects(refresh(), /github-project-http-error/);
  assert.equal(resolveVersion({ cardId: card.id }), 2);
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
