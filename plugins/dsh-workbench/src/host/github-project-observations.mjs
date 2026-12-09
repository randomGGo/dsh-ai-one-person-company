import { randomUUID } from 'node:crypto';

const API = 'https://api.github.com';
const ANCHOR = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const PUBLIC_FAILURES = new Set(['github-project-network-unavailable', 'github-project-rate-limited',
  'github-project-source-not-found', 'github-project-source-access-denied', 'github-project-source-moved',
  'github-project-http-error', 'github-project-invalid-response']);

export const GITHUB_PROJECT_OBSERVATIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS workbench_github_project_bindings (
    binding_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    project_card_id TEXT NOT NULL,
    repository_owner TEXT NOT NULL,
    repository_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','disabled','disconnected')),
    traffic_permission INTEGER NOT NULL DEFAULT 0 CHECK (traffic_permission IN (0,1)),
    last_success_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, project_card_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_github_project_observations (
    observation_id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL REFERENCES workbench_github_project_bindings(binding_id),
    project_id TEXT NOT NULL,
    project_card_id TEXT NOT NULL,
    repository_owner TEXT NOT NULL,
    repository_name TEXT NOT NULL,
    metric TEXT NOT NULL CHECK (metric IN ('releases','stars','feedback','traffic')),
    captured_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_github_project_observations_source
    ON workbench_github_project_observations(project_id, project_card_id, repository_owner, repository_name, metric, captured_at DESC);
`;

function anchor(input = {}) {
  const projectId = input.projectId;
  const cardId = input.cardId;
  if (typeof projectId !== 'string' || !ANCHOR.test(projectId) || typeof cardId !== 'string' || !ANCHOR.test(cardId)) {
    throw new Error('github-project-anchor-invalid');
  }
  return { projectId, cardId };
}

function source(input = {}) {
  const owner = typeof input.owner === 'string' ? input.owner.trim().toLowerCase() : input.owner;
  const repository = typeof input.repository === 'string' ? input.repository.trim().toLowerCase() : input.repository;
  if (typeof owner !== 'string' || !REPO_PART.test(owner) || typeof repository !== 'string' || !REPO_PART.test(repository)) {
    throw new Error('github-project-repository-invalid');
  }
  return { owner, repository };
}

function releaseAssetUrl(value, owner, repository) {
  try {
    const url = new URL(value);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password
      || parts.length < 6 || parts[0].toLowerCase() !== owner || parts[1].toLowerCase() !== repository
      || parts[2] !== 'releases' || parts[3] !== 'download') return null;
    return url.href;
  } catch { return null; }
}

function rateLimited(response) {
  return response.status === 429 || (response.status === 403
    && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
}

async function publicJson(response) {
  if (rateLimited(response)) throw new Error('github-project-rate-limited');
  if ([401, 403].includes(response.status)) throw new Error('github-project-source-access-denied');
  if ([301, 302, 303, 307, 308].includes(response.status)) throw new Error('github-project-source-moved');
  if (!response.ok) throw new Error(response.status === 404 ? 'github-project-source-not-found' : 'github-project-http-error');
  try { return await response.json(); }
  catch { throw new Error('github-project-invalid-response'); }
}

async function trafficJson(response) {
  if (rateLimited(response)) throw new Error('github-project-traffic-rate-limited');
  if ([401, 403, 404].includes(response.status)) throw new Error('github-project-traffic-access-denied');
  if (!response.ok) throw new Error('github-project-traffic-unavailable');
  try { return await response.json(); }
  catch { throw new Error('github-project-traffic-invalid-response'); }
}

function dateOrNull(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

export function createGitHubProjectObservations({ db, isOwnerAction, validateScope, fetchImpl = globalThis.fetch,
  credentialProvider, resolveVersion = () => 2, rollBackVersion = () => false, now = () => new Date() }) {
  if (typeof validateScope !== 'function') throw new Error('github-project-scope-validator-required');
  db.exec(GITHUB_PROJECT_OBSERVATIONS_SCHEMA);
  const inFlight = new Map();
  const configurationChanges = new Map();
  const revisionOf = id => configurationChanges.get(id) ?? 0;
  const markChanged = id => configurationChanges.set(id, revisionOf(id) + 1);
  const requireOwner = () => { if (!isOwnerAction()) throw new Error('github-project-owner-required'); };
  const requireScope = (target) => { if (!validateScope(target)) throw new Error('github-project-scope-invalid'); };
  const getBinding = (bindingId) => db.prepare('SELECT * FROM workbench_github_project_bindings WHERE binding_id=?').get(bindingId);
  const list = ({ projectId, cardId }) => db.prepare(`SELECT * FROM workbench_github_project_bindings
    WHERE project_id=? AND project_card_id=?`).get(projectId, cardId);
  const bindingScope = (binding) => {
    if (!binding) throw new Error('github-project-binding-unavailable');
    const target = { projectId: binding.project_id, cardId: binding.project_card_id };
    requireScope(target);
    return target;
  };

  function getGitHubProjectBinding(input = {}) {
    requireOwner();
    const target = anchor(input);
    requireScope(target);
    return list(target) ?? null;
  }

  function bindGitHubProject(input = {}) {
    requireOwner();
    const target = anchor(input);
    requireScope(target);
    const repo = source(input);
    const timestamp = now().toISOString();
    const prior = list(target);
    const bindingId = prior?.binding_id ?? randomUUID();
    if (prior?.repository_owner === repo.owner && prior.repository_name === repo.repository && prior.status !== 'disabled') return prior;
    db.prepare(`INSERT INTO workbench_github_project_bindings
      (binding_id,project_id,project_card_id,repository_owner,repository_name,status,traffic_permission,created_at,updated_at)
      VALUES(?,?,?,?,?,'active',0,?,?) ON CONFLICT(project_id,project_card_id) DO UPDATE SET
      repository_owner=excluded.repository_owner, repository_name=excluded.repository_name,
      status=CASE WHEN repository_owner=excluded.repository_owner AND repository_name=excluded.repository_name THEN 'disconnected' ELSE 'active' END,
      traffic_permission=CASE WHEN repository_owner=excluded.repository_owner AND repository_name=excluded.repository_name THEN traffic_permission ELSE 0 END,
      last_success_at=CASE WHEN repository_owner=excluded.repository_owner AND repository_name=excluded.repository_name THEN last_success_at ELSE NULL END,
      last_error=CASE WHEN repository_owner=excluded.repository_owner AND repository_name=excluded.repository_name THEN last_error ELSE NULL END,
      updated_at=excluded.updated_at`)
      .run(bindingId, target.projectId, target.cardId, repo.owner, repo.repository, timestamp, timestamp);
    markChanged(bindingId);
    return getBinding(bindingId);
  }

  function setGitHubProjectStatus({ bindingId, status } = {}) {
    requireOwner();
    if (!['active', 'disabled', 'disconnected'].includes(status)) throw new Error('github-project-status-invalid');
    const current = getBinding(bindingId);
    bindingScope(current);
    if (current.status === status) return current;
    db.prepare('UPDATE workbench_github_project_bindings SET status=?,updated_at=? WHERE binding_id=?')
      .run(status, now().toISOString(), bindingId);
    markChanged(bindingId);
    return getBinding(bindingId);
  }

  function setGitHubTrafficPermission({ bindingId, enabled } = {}) {
    requireOwner();
    const current = getBinding(bindingId);
    bindingScope(current);
    if (typeof enabled !== 'boolean') throw new Error('github-project-permission-invalid');
    if (Boolean(current.traffic_permission) === enabled) return current;
    db.prepare('UPDATE workbench_github_project_bindings SET traffic_permission=?,updated_at=? WHERE binding_id=?')
      .run(Number(enabled), now().toISOString(), bindingId);
    markChanged(bindingId);
    return getBinding(bindingId);
  }

  function record(binding, metric, payload, capturedAt) {
    db.prepare(`INSERT INTO workbench_github_project_observations
      (observation_id,binding_id,project_id,project_card_id,repository_owner,repository_name,metric,captured_at,payload_json)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), binding.binding_id, binding.project_id, binding.project_card_id,
      binding.repository_owner, binding.repository_name, metric, capturedAt, JSON.stringify(payload));
    db.prepare(`UPDATE workbench_github_project_bindings SET status='active',last_success_at=?,last_error=NULL,updated_at=? WHERE binding_id=?`)
      .run(capturedAt, capturedAt, binding.binding_id);
  }

  async function refreshGitHubProject({ bindingId, includeTraffic = false } = {}) {
    requireOwner();
    const binding = getBinding(bindingId);
    const target = bindingScope(binding);
    const version = resolveVersion(target);
    if (binding.status === 'disabled') throw new Error('github-project-source-inactive');
    if (includeTraffic && (version < 2 || !binding.traffic_permission)) throw new Error('github-project-traffic-permission-required');
    const revision = revisionOf(bindingId);
    const operationKey = JSON.stringify([bindingId, revision, version, includeTraffic]);
    if (inFlight.has(operationKey)) return inFlight.get(operationKey);
    const isCurrent = current => current && current.status !== 'disabled' && revisionOf(bindingId) === revision
      && current.repository_owner === binding.repository_owner && current.repository_name === binding.repository_name
      && validateScope(target) && resolveVersion(target) === version;
    const currentBinding = () => {
      const current = getBinding(bindingId);
      if (!isCurrent(current)) throw new Error('github-project-binding-changed');
      return current;
    };
    const work = (async () => {
      const base = `${API}/repos/${encodeURIComponent(binding.repository_owner)}/${encodeURIComponent(binding.repository_name)}`;
      const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
      const signal = AbortSignal.timeout(10_000);
      const get = async path => {
        let reply;
        try { reply = await fetchImpl(`${base}${path}`, { headers, redirect: 'manual', signal }); }
        catch { throw new Error('github-project-network-unavailable'); }
        return publicJson(reply);
      };
      try {
        const [releases, extras] = await Promise.all([
          get('/releases?per_page=10'),
          version >= 2 ? Promise.all([get(''), get('/issues?state=all&per_page=20')])
            .then(value => ({ value }), error => ({ error })) : { value: [] },
        ]);
        currentBinding();
        if (!Array.isArray(releases) || releases.some(item => !Number.isSafeInteger(item?.id) || typeof item.tag_name !== 'string')) {
          throw new Error('github-project-invalid-response');
        }
        const rolledBack = extras.error && ['github-project-source-not-found', 'github-project-http-error'].includes(extras.error.message)
          && rollBackVersion({ ...target, bindingId, owner: binding.repository_owner, repository: binding.repository_name });
        if (extras.error && !rolledBack) throw extras.error;
        const [repoData, issues] = extras.value ?? [];
        if (version >= 2 && !rolledBack && (!repoData || typeof repoData !== 'object' || Array.isArray(repoData) || !Array.isArray(issues)
          || issues.some(item => !item || typeof item !== 'object'))) {
          throw new Error('github-project-invalid-response');
        }
        const capturedAt = now().toISOString();
        const feedback = Array.isArray(issues) ? issues.filter(item => !item.pull_request).map(item => ({
          id: item.id, number: item.number, title: item.title, state: item.state, url: item.html_url,
          updatedAt: dateOrNull(item.updated_at), comments: Number.isSafeInteger(item.comments) ? item.comments : 0,
        })) : [];
        const results = [
          ['releases', releases.map(item => ({
            id: item.id, tag: item.tag_name, title: item.name ?? item.tag_name, url: item.html_url,
            publishedAt: dateOrNull(item.published_at), prerelease: Boolean(item.prerelease), draft: Boolean(item.draft),
            assets: (Array.isArray(item.assets) ? item.assets : []).map(asset => ({
              id: asset.id, name: asset.name, size: asset.size,
              downloadUrl: releaseAssetUrl(asset.browser_download_url, binding.repository_owner, binding.repository_name),
              downloadCount: Number.isSafeInteger(asset.download_count) ? asset.download_count : 0,
            })).filter(asset => asset.downloadUrl),
          }))],
        ];
        if (version >= 2 && !rolledBack) {
          const count = Number.isSafeInteger(repoData?.stargazers_count) && repoData.stargazers_count >= 0 ? repoData.stargazers_count : null;
          results.push(['stars', { count, url: repoData?.html_url }], ['feedback', feedback]);
        }
        for (const [metric, payload] of results) record(binding, metric, payload, capturedAt);
        if (rolledBack) {
          db.prepare("UPDATE workbench_github_project_bindings SET last_error='github-project-module-rolled-back' WHERE binding_id=?").run(bindingId);
          return getGitHubProjectObservations({ bindingId });
        }
        if (includeTraffic) {
          const grant = currentBinding();
          const checkGrant = () => {
            const current = currentBinding();
            if (!current.traffic_permission || current.updated_at !== grant.updated_at) throw new Error('github-project-traffic-permission-required');
          };
          if (!grant.traffic_permission) throw new Error('github-project-traffic-permission-required');
          const token = await credentialProvider?.getGitHubToken?.({ owner: binding.repository_owner,
            repository: binding.repository_name, scope: 'repo-traffic-read' });
          checkGrant();
          if (typeof token !== 'string' || !token.trim()) throw new Error('github-project-traffic-credential-required');
          const authHeaders = { ...headers, authorization: `Bearer ${token}` };
          const getTraffic = path => fetchImpl(`${base}${path}`, { headers: authHeaders, redirect: 'error', signal })
            .catch(() => { throw new Error('github-project-traffic-unavailable'); }).then(trafficJson);
          const [views, clones] = await Promise.all([getTraffic('/traffic/views'), getTraffic('/traffic/clones')]);
          checkGrant();
          const counts = [views?.count, views?.uniques, clones?.count, clones?.uniques];
          if (!counts.every(value => Number.isSafeInteger(value) && value >= 0)) {
            throw new Error('github-project-traffic-invalid-response');
          }
          record(binding, 'traffic', { views: views.views ?? [], clones: clones.clones ?? [],
            viewCount: views.count, uniqueVisitors: views.uniques, cloneCount: clones.count,
            uniqueCloners: clones.uniques, window: 'last-14-days' }, now().toISOString());
        }
        return getGitHubProjectObservations({ bindingId });
      } catch (error) {
        if (!isCurrent(getBinding(bindingId))) throw new Error('github-project-binding-changed');
        const reason = error?.message;
        db.prepare(`UPDATE workbench_github_project_bindings SET status=CASE WHEN ? THEN 'disconnected' ELSE status END,
          last_error=?,updated_at=? WHERE binding_id=?`)
          .run(Number(PUBLIC_FAILURES.has(reason)), String(reason ?? 'github-project-refresh-failed').slice(0, 120), now().toISOString(), bindingId);
        throw error;
      }
    })();
    inFlight.set(operationKey, work);
    try { return await work; } finally { inFlight.delete(operationKey); }
  }

  function getGitHubProjectObservations({ bindingId } = {}) {
    requireOwner();
    const binding = getBinding(bindingId);
    const target = bindingScope(binding);
    const rows = db.prepare(`SELECT observation_id,metric,captured_at,payload_json FROM workbench_github_project_observations
      WHERE binding_id=? AND repository_owner=? AND repository_name=? ORDER BY captured_at DESC,rowid DESC`)
      .all(bindingId, binding.repository_owner, binding.repository_name);
    const latest = {};
    for (const row of rows) if (!latest[row.metric]) latest[row.metric] = { id: row.observation_id, capturedAt: row.captured_at, data: JSON.parse(row.payload_json) };
    return { bindingId, projectId: binding.project_id, cardId: binding.project_card_id,
      repository: `${binding.repository_owner}/${binding.repository_name}`, status: binding.status, moduleVersion: resolveVersion(target),
      trafficPermission: Boolean(binding.traffic_permission), lastSuccessAt: binding.last_success_at,
      lastError: binding.last_error, metrics: latest };
  }

  function listGitHubProjectHistory({ projectId, cardId, owner, repository, metric } = {}) {
    requireOwner();
    const target = anchor({ projectId, cardId });
    requireScope(target);
    const repo = source({ owner, repository });
    if (metric !== undefined && !['releases', 'stars', 'feedback', 'traffic'].includes(metric)) throw new Error('github-project-metric-invalid');
    const rows = db.prepare(`SELECT observation_id,repository_owner,repository_name,metric,captured_at,payload_json
      FROM workbench_github_project_observations WHERE project_id=? AND project_card_id=? AND repository_owner=? AND repository_name=?
      ${metric ? 'AND metric=?' : ''} ORDER BY captured_at DESC,rowid DESC`)
      .all(...(metric ? [target.projectId, target.cardId, repo.owner, repo.repository, metric]
        : [target.projectId, target.cardId, repo.owner, repo.repository]));
    return rows.map(row => ({ id: row.observation_id, projectId: target.projectId, cardId: target.cardId,
      repository: `${row.repository_owner}/${row.repository_name}`, metric: row.metric, capturedAt: row.captured_at,
      data: JSON.parse(row.payload_json) }));
  }

  function listGitHubProjectSources(input = {}) {
    requireOwner();
    const target = anchor(input);
    requireScope(target);
    return db.prepare(`SELECT repository_owner AS owner,repository_name AS repository,MAX(captured_at) AS latestAt
      FROM workbench_github_project_observations WHERE project_id=? AND project_card_id=?
      GROUP BY repository_owner,repository_name ORDER BY latestAt DESC,repository_owner,repository_name`)
      .all(target.projectId, target.cardId);
  }

  return { getGitHubProjectBinding, bindGitHubProject, setGitHubProjectStatus, setGitHubTrafficPermission,
    refreshGitHubProject, getGitHubProjectObservations, listGitHubProjectHistory, listGitHubProjectSources };
}
