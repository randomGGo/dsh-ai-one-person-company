import { createOperatingSourceAttention } from './operating-source-attention.mjs';
import { createOperatingVideoTeam } from './operating-video-team.mjs';
import { parseGitHubObservationPayload } from './recovery/operating-recovery-observations.mjs';
import { stableJsonString } from '../shared/stable-json.mjs';
import { DEFAULT_PROJECT_MANAGER_AGENT_ID } from '../shared/default-organization.mjs';
import { DOUYIN_PROJECT_METRICS, latestThreeDouyinWorks } from '../shared/douyin-observation.mjs';
import { VIDEO_EDITING_ROLE_KEYS } from '../shared/video-editing-readiness.mjs';
import { CAPABILITY_VERSIONS, OWNER_ATTENTION_ACTIONS, PROJECT_CAPABILITIES, PROJECT_PRESETS, latestCapabilityVersion } from '../shared/operations-workspace.mjs';

export const OPERATIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS workbench_operating_projects (
    card_id TEXT PRIMARY KEY REFERENCES workbench_cards(id),
    preset TEXT NOT NULL,
    preset_version INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_operating_project_progress (
    card_id TEXT PRIMARY KEY REFERENCES workbench_operating_projects(card_id),
    check_date TEXT,
    last_progress_date TEXT,
    last_progress_note TEXT NOT NULL DEFAULT '',
    business_status TEXT NOT NULL DEFAULT 'normal' CHECK (business_status IN ('normal', 'paused', 'blocked', 'waiting_input')),
    status_reason TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_operating_capabilities (
    card_id TEXT NOT NULL REFERENCES workbench_cards(id),
    capability TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (card_id, capability)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_operating_capability_history (
    row_id INTEGER PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES workbench_cards(id),
    capability TEXT NOT NULL,
    old_version INTEGER NOT NULL,
    new_version INTEGER NOT NULL,
    changed_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_operating_preferences (
    setting TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_attention_visibility (
    issue_id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    changed_at TEXT NOT NULL
  ) STRICT;
`;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function validOperatingProjectScope(store, { cardId, projectId } = {}) {
  if (typeof cardId !== 'string' || projectId !== cardId) return false;
  const card = store.getCard(cardId);
  return Boolean(card?.projectName && !card.deletedAt && !card.archivedAt);
}

export function effectiveOperatingCapabilityVersion(store, cardId, capability) {
  return store.db.prepare('SELECT version FROM workbench_operating_capabilities WHERE card_id=? AND capability=?')
    .get(cardId, capability)?.version ?? latestCapabilityVersion(capability);
}

export function rollBackUnverifiedGitHubVersion(store, { cardId, bindingId, owner, repository }) {
  return store.transaction(() => {
    const current = store.db.prepare("SELECT version,updated_at FROM workbench_operating_capabilities WHERE card_id=? AND capability='github'").get(cardId);
    const change = store.db.prepare(`SELECT old_version,new_version,changed_at FROM workbench_operating_capability_history
      WHERE card_id=? AND capability='github' ORDER BY row_id DESC LIMIT 1`).get(cardId);
    if (current?.version !== 2 || change?.new_version !== 2 || change.old_version !== 1 || current.updated_at !== change.changed_at) return false;
    const verified = store.db.prepare(`SELECT 1 FROM workbench_github_project_observations WHERE binding_id=?
      AND repository_owner=? AND repository_name=? AND metric IN ('stars','feedback') AND captured_at>=? LIMIT 1`)
      .get(bindingId, owner, repository, change.changed_at);
    if (verified) return false;
    const at = new Date().toISOString();
    store.db.prepare("UPDATE workbench_operating_capabilities SET version=1,updated_at=? WHERE card_id=? AND capability='github'").run(at, cardId);
    store.db.prepare(`INSERT INTO workbench_operating_capability_history(card_id,capability,old_version,new_version,changed_at)
      VALUES(?,'github',2,1,?)`).run(cardId, at);
    return true;
  });
}

function adoptLegacyProjectProgress(db, cardId = null) {
  const adopted = db.prepare(`INSERT INTO workbench_operating_project_progress
    (card_id,check_date,last_progress_date,last_progress_note,business_status,status_reason,updated_at)
    SELECT card.id,p.check_date,p.last_progress_date,p.last_progress_note,p.business_status,p.status_reason,p.updated_at
    FROM workbench_project_progress p JOIN workbench_cards card ON card.project_name=p.project_name
    JOIN workbench_operating_projects project ON project.card_id=card.id
    WHERE (? IS NULL OR card.id=?) AND card.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM workbench_cards other WHERE other.project_name=card.project_name AND other.id<>card.id)
    ON CONFLICT(card_id) DO NOTHING RETURNING card_id`).all(cardId, cardId);
  const remove = db.prepare('DELETE FROM workbench_project_progress WHERE project_name=(SELECT project_name FROM workbench_cards WHERE id=?)');
  for (const row of adopted) remove.run(row.card_id);
}

export function registerOperatingProjectForCard(store, cardId, preset = 'general') {
  if (typeof cardId !== 'string' || !Object.hasOwn(PROJECT_PRESETS, preset)) throw new Error('operations-project-invalid');
  const card = store.getCard(cardId);
  if (!card?.projectName || card.deletedAt || card.archivedAt) throw new Error('operations-project-unavailable');
  return store.transaction(() => {
    const existing = store.db.prepare('SELECT preset FROM workbench_operating_projects WHERE card_id=?').get(cardId);
    if (existing) return { cardId, registered: false };
    const at = new Date().toISOString();
    store.db.prepare('INSERT INTO workbench_operating_projects VALUES(?,?,1,?,?)').run(cardId, preset, at, at);
    adoptLegacyProjectProgress(store.db, cardId);
    return { cardId, registered: true };
  });
}

function douyinProjectSourceEvidence(db, accountIdentity, snapshotId, includeWorks = false) {
  if (!snapshotId) return null;
  const row = db.prepare(`SELECT snapshot_id AS id,observed_at AS capturedAt,works_coverage AS coverage,
    json_extract(source_json,'$.kind') AS sourceKind, CASE WHEN ? THEN works_json END AS worksJson,
    CASE WHEN ? THEN json_extract(source_json,'$.label') END AS sourceLabel FROM workbench_preview_douyin_snapshots
    WHERE account_identity=? AND snapshot_id=? AND json_array_length(works_json)>0`)
    .get(Number(includeWorks), Number(includeWorks), accountIdentity, snapshotId);
  if (!row) return null;
  const { id, capturedAt, coverage, sourceKind } = row;
  const kind = sourceKind === 'manual' && coverage === 'imported_rows_only' ? 'manual'
    : !sourceKind && coverage === 'latest_three_published_visible' ? 'observed' : null;
  if (!kind) return null;
  const evidence = { id, capturedAt, kind };
  if (includeWorks) {
    const savedWorks = JSON.parse(row.worksJson);
    const works = kind === 'observed' ? latestThreeDouyinWorks(savedWorks) : savedWorks;
    evidence.coverage = coverage;
    if (row.sourceLabel) evidence.sourceLabel = row.sourceLabel;
    evidence.works = works.map(({ workId, title, releaseDate, releaseTime, metrics }) => ({
      ...(workId ? { workId } : {}), title, releaseDate, ...(releaseTime ? { releaseTime } : {}),
      metrics: Object.fromEntries(Object.entries(DOUYIN_PROJECT_METRICS).map(([key, label]) => [label, metrics[key] ?? null])),
    }));
  }
  return evidence;
}

function gitHubObservationFacts(row) {
  try {
    const value = parseGitHubObservationPayload(row);
    switch (row.metric) {
      case 'releases':
        return value.map(({ id, tag, publishedAt, url }) => ({ id, tag, publishedAt, url }));
      case 'feedback':
        return { sampledCount: value.length, example: value[0] ? { number: value[0].number, url: value[0].url } : null };
      case 'stars':
        return value;
      case 'traffic': {
        const { window, viewCount, uniqueVisitors, cloneCount, uniqueCloners } = value;
        return { window, viewCount, uniqueVisitors, cloneCount, uniqueCloners };
      }
      default: return null;
    }
  } catch { return null; }
}

function selectedGitHubEvidence(db, cardId, binding, githubSource, version) {
  if (!binding || githubSource.repository !== `${binding.repository_owner}/${binding.repository_name}`) return null;
  const find = db.prepare(`SELECT observation_id AS id,metric,captured_at AS capturedAt,payload_json,repository_owner,repository_name
    FROM workbench_github_project_observations
    WHERE observation_id=? AND binding_id=? AND project_id=? AND project_card_id=? AND repository_owner=? AND repository_name=?`);
  const evidence = githubSource.observationIds.map(id => find.get(
    id, binding.binding_id, cardId, cardId, binding.repository_owner, binding.repository_name));
  if (evidence.some(item => !item || item.metric !== 'releases' && version < 2 || item.metric === 'traffic' && !binding.traffic_permission)
    || new Set(evidence.map(item => item.metric)).size !== evidence.length) return null;
  return evidence.map(row => ({ id: row.id, metric: row.metric, capturedAt: row.capturedAt, facts: gitHubObservationFacts(row) }));
}

function checkPinnedGitHubEvidence(store, operating) {
  const { cardId, githubSource } = operating;
  if (!validOperatingProjectScope(store, { cardId, projectId: cardId })) return { reason: 'operating-source-changed' };
  const binding = store.db.prepare(`SELECT * FROM workbench_github_project_bindings
    WHERE project_id=? AND project_card_id=?`).get(cardId, cardId);
  if (binding && githubSource.repository !== `${binding.repository_owner}/${binding.repository_name}`) return { reason: 'operating-source-changed' };
  if (binding?.status !== 'active' || !binding.last_success_at) return { reason: 'github-source-required' };
  const observations = selectedGitHubEvidence(store.db, cardId, binding, githubSource,
    effectiveOperatingCapabilityVersion(store, cardId, 'github'));
  if (!observations || !Array.isArray(operating.evidence) || observations.length !== operating.evidence.length
    || observations.some((item, index) => {
      const saved = operating.evidence[index];
      return item.id !== saved?.id || item.metric !== saved.metric || item.capturedAt !== saved.capturedAt
        || saved.facts !== undefined && stableJsonString(item.facts) !== stableJsonString(saved.facts);
    })) return { reason: 'github-source-required' };
  return { evidence: { repository: githubSource.repository, observations } };
}

export function getGitHubTaskEvidence(store, handoff, rootHandoffId = null) {
  let operating = handoff?.snapshot?.ceoPlanScope?.operating;
  if (rootHandoffId && !operating && store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='workbench_unassigned_target_handoffs'").get()) {
    const plan = store.db.prepare(`SELECT p.scope_json FROM workbench_ceo_goal_plans p
      JOIN workbench_unassigned_target_handoffs h ON h.target_id=p.target_id WHERE h.handoff_id=?`).get(rootHandoffId);
    if (plan) operating = JSON.parse(plan.scope_json).operating;
  }
  if (!operating?.githubSource) return null;
  if (rootHandoffId && handoff?.cardId !== operating.cardId) return { reason: 'operating-source-changed' };
  return checkPinnedGitHubEvidence(store, operating);
}

export function captureOperatingTaskScope(store, { cardId, capability, sourceSnapshotId, githubSource }) {
  if (githubSource !== undefined && (capability !== 'github' || !githubSource || Array.isArray(githubSource)
    || Object.keys(githubSource).some(key => key !== 'repository' && key !== 'observationIds')
    || typeof githubSource.repository !== 'string' || !Array.isArray(githubSource.observationIds)
    || githubSource.observationIds.length > 4 || new Set(githubSource.observationIds).size !== githubSource.observationIds.length
    || githubSource.observationIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 100))) {
    throw new Error('github-suggestion-source-unavailable');
  }
  if (sourceSnapshotId !== undefined && (capability !== 'douyin'
    || typeof sourceSnapshotId !== 'string' || !sourceSnapshotId.trim() || sourceSnapshotId.length > 100)) {
    throw new Error('douyin-source-snapshot-unavailable');
  }
  if (!Object.hasOwn(PROJECT_CAPABILITIES, capability) || !validOperatingProjectScope(store, { cardId, projectId: cardId })) {
    throw new Error('operations-project-unavailable');
  }
  const scope = { cardId, capability };
  const { db } = store;
  if (capability === 'github') {
    const binding = db.prepare(`SELECT binding_id,repository_owner,repository_name,traffic_permission FROM workbench_github_project_bindings
      WHERE project_id=? AND project_card_id=?`).get(cardId, cardId);
    if (githubSource !== undefined) {
      const evidence = selectedGitHubEvidence(db, cardId, binding, githubSource, effectiveOperatingCapabilityVersion(store, cardId, 'github'));
      if (!evidence) throw new Error('github-suggestion-source-unavailable');
      scope.source = githubSource.repository;
      scope.githubSource = { repository: githubSource.repository, observationIds: [...githubSource.observationIds] };
      scope.evidence = evidence;
    } else if (binding) {
      scope.source = `${binding.repository_owner}/${binding.repository_name}`;
      const latest = db.prepare(`SELECT observation_id AS id,metric,captured_at AS capturedAt FROM workbench_github_project_observations
        WHERE binding_id=? AND repository_owner=? AND repository_name=? ORDER BY captured_at DESC,observation_id DESC LIMIT 12`)
        .all(binding.binding_id, binding.repository_owner, binding.repository_name);
      scope.evidence = [...new Map(latest.reverse().map(entry => [entry.metric, entry])).values()];
    }
  }
  if (capability === 'douyin' && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_preview_douyin_accounts'").get()) {
    const binding = db.prepare('SELECT account_identity,last_snapshot_id FROM workbench_preview_douyin_accounts WHERE card_id=?').get(cardId);
    if (binding?.account_identity) {
      scope.source = binding.account_identity;
      const evidence = douyinProjectSourceEvidence(db, binding.account_identity, sourceSnapshotId ?? binding.last_snapshot_id,
        sourceSnapshotId !== undefined);
      scope.evidence = evidence ? [evidence] : [];
      if (sourceSnapshotId !== undefined && evidence) scope.sourceSnapshotId = sourceSnapshotId;
    }
  }
  if (sourceSnapshotId !== undefined && !scope.sourceSnapshotId) throw new Error('douyin-source-snapshot-unavailable');
  return scope;
}

export function operatingTaskMemberAllowed(store, cardId, agent) {
  if (!cardId || !agent?.projectName) return true;
  const card = store.getCard(cardId);
  if (!card || card.projectName !== agent.projectName) return false;
  if (card.responsibleAgentId === agent.id) return true;
  const { db } = store;
  const anotherProject = db.prepare(`SELECT 1 FROM workbench_operating_projects p JOIN workbench_cards c ON c.id=p.card_id
    WHERE c.project_name=? AND p.card_id<>? AND c.deleted_at IS NULL AND c.archived_at IS NULL LIMIT 1`)
    .get(card.projectName, cardId);
  if (!anotherProject) return true;
  return Boolean(db.prepare('SELECT 1 FROM workbench_operating_team WHERE card_id=? AND agent_id=?').get(cardId, agent.id)
    || db.prepare(`SELECT 1 FROM workbench_ceo_goal_plans WHERE json_extract(scope_json,'$.operating.cardId')=?
      AND json_extract(scope_json,'$.staffing.agentId')=? LIMIT 1`).get(cardId, agent.id));
}

export function operatingSourceBlocker(store, { cardId, goal, operating } = {}) {
  if (operating?.githubSource) {
    if (cardId !== operating.cardId) return 'operating-source-changed';
    const blocked = checkPinnedGitHubEvidence(store, operating).reason;
    if (blocked) return blocked;
  } else if (operating?.source && captureOperatingTaskScope(store, { cardId, capability: operating.capability }).source !== operating.source) {
    return 'operating-source-changed';
  }
  if (!cardId || typeof goal !== 'string' || !operating && !/读取|查看|核对|观察|统计|取数|复盘|比较|分析|汇总/.test(goal)) return null;
  const db = store.db;
  const githubMetrics = (operating?.capability === 'github' || /GitHub/i.test(goal)) && [
    ['releases', /发布|发行/], ['stars', /星标/], ['feedback', /反馈/], ['traffic', /流量/],
  ].filter(([, words]) => words.test(goal)).map(([metric]) => metric);
  if (operating?.capability === 'github' && !githubMetrics.length) githubMetrics.push('releases');
  if (githubMetrics?.length) {
    const binding = db.prepare(`SELECT * FROM workbench_github_project_bindings WHERE project_card_id=? AND project_id=?`).get(cardId, cardId);
    if (!binding || binding.status !== 'active' || !binding.last_success_at) return 'github-source-required';
    const version = effectiveOperatingCapabilityVersion(store, cardId, 'github');
    const available = new Set(db.prepare(`SELECT DISTINCT metric FROM workbench_github_project_observations
      WHERE binding_id=? AND repository_owner=? AND repository_name=?`).all(
      binding.binding_id, binding.repository_owner, binding.repository_name).map(row => row.metric));
    if (githubMetrics.some(metric => !available.has(metric) || (metric !== 'releases' && version < 2)
      || (metric === 'traffic' && !binding.traffic_permission))) return 'github-source-required';
  }
  if (operating?.capability === 'douyin' || /抖音/.test(goal) && /作品|账号|播放|关注|收藏|转发|评论/.test(goal)) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_preview_douyin_accounts'").get()) return 'douyin-source-required';
    const binding = db.prepare(`SELECT a.account_identity,a.last_status,a.last_success_at,COALESCE(s.enabled,1) AS enabled
      FROM workbench_preview_douyin_accounts a LEFT JOIN workbench_project_douyin_settings s ON s.card_id=a.card_id WHERE a.card_id=?`).get(cardId);
    if (!binding?.enabled) return 'douyin-source-required';
    const selected = operating?.sourceSnapshotId && douyinProjectSourceEvidence(db, binding.account_identity, operating.sourceSnapshotId);
    if (operating?.sourceSnapshotId && !selected) return 'douyin-source-required';
    if (selected?.kind !== 'manual' && (!binding.last_success_at || binding.last_status !== 'ok')) return 'douyin-source-required';
  }
  return null;
}

export function createOperationsWorkspaceActions({ store, requireOwner }) {
  store.transaction(() => {
    const hadStableProgress = store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='workbench_operating_project_progress' AND type='table'").get();
    store.db.exec(OPERATIONS_SCHEMA);
    if (!hadStableProgress) adoptLegacyProjectProgress(store.db);
  });
  if (!store.db.prepare('PRAGMA table_info(workbench_operating_capabilities)').all().some(column => column.name === 'updated_at')) {
    store.transaction(() => {
      store.db.exec('ALTER TABLE workbench_operating_capabilities ADD COLUMN updated_at TEXT');
      store.db.exec('UPDATE workbench_operating_capabilities SET updated_at=created_at');
    });
  }
  const videoTeam = createOperatingVideoTeam(store);
  const attention = createOperatingSourceAttention(store, cardId => effectiveOperatingCapabilityVersion(store, cardId, 'github'));
  const cardInProject = id => {
    const card = typeof id === 'string' ? store.getCard(id) : null;
    if (!card?.projectName) throw new Error('operations-project-unavailable');
    store.requireActiveCard(id);
    return card;
  };
  const capabilitiesFor = (cardId) => store.db.prepare(`SELECT capability,version,created_at AS createdAt
    FROM workbench_operating_capabilities WHERE card_id=? ORDER BY capability`).all(cardId);
  const addCapability = (cardId, capability, at) => {
    store.db.prepare(`INSERT INTO workbench_operating_capabilities (card_id,capability,version,created_at,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(card_id,capability) DO NOTHING`).run(cardId, capability, latestCapabilityVersion(capability), at, at);
  };

  function inspectOperatingTaskCapability({ cardId, capability } = {}) {
    if (!Object.hasOwn(PROJECT_CAPABILITIES, capability)) return null;
    cardInProject(cardId);
    const video = capability === 'video' ? videoTeam.list(cardId) : [];
    const installed = capabilitiesFor(cardId).some(item => item.capability === capability)
      || capability === 'github' && cardId === 'dsh-workbench-default-card-v1-workbench';
    const roles = capability === 'video' ? VIDEO_EDITING_ROLE_KEYS
      .filter(role => !video.some(member => member.role === role && member.status === 'enabled')) : [];
    return { cardId, capability, ...(capability === 'video'
      ? { kind: 'team', roles, ready: installed && roles.length === 0, videoTeam: video,
        editorId: video.find(member => member.role === 'editor' && member.status === 'enabled')?.id ?? null }
      : { kind: 'module', ready: installed }) };
  }

  function listOperatingProjects() {
    requireOwner();
    const cards = new Map(store.listCards().map(card => [card.id, card]));
    const profiles = store.db.prepare(`SELECT card_id AS cardId,1 AS registered,preset,preset_version AS presetVersion,
      created_at AS createdAt,updated_at AS updatedAt FROM workbench_operating_projects ORDER BY created_at,card_id`).all();
    const standalone = new Set(store.db.prepare('SELECT DISTINCT card_id FROM workbench_operating_capabilities').all().map(row => row.card_id));
    for (const item of profiles) standalone.delete(item.cardId);
    const all = [...profiles, ...[...standalone].map(cardId => ({ cardId, preset: 'general', presetVersion: 1 }))];
    return all.flatMap(profile => {
      const card = cards.get(profile.cardId);
      return card?.projectName ? [{ ...profile, name: card.projectName, capabilities: capabilitiesFor(profile.cardId), videoTeam: videoTeam.list(profile.cardId) }] : [];
    });
  }

  async function createOperatingProject({ requestId, name, preset } = {}) {
    requireOwner();
    if (typeof requestId !== 'string' || !uuid.test(requestId) || typeof name !== 'string' || !name.trim() || name.trim().length > 80
      || !Object.hasOwn(PROJECT_PRESETS, preset)) throw new Error('operations-project-invalid');
    const saved = store.transaction(() => {
      const prior = store.db.prepare('SELECT preset FROM workbench_operating_projects WHERE card_id=?').get(requestId);
      if (prior) {
        if (prior.preset !== preset || cardInProject(requestId).projectName !== name.trim()) throw new Error('request-id-conflict');
        return { card: store.getCard(requestId), capabilities: capabilitiesFor(requestId) };
      }
      const projectName = name.trim();
      const owner = store.listAgents().find(agent => agent.id === DEFAULT_PROJECT_MANAGER_AGENT_ID && agent.status === 'enabled');
      const card = store.saveCard({ id: requestId, createOnly: true, title: projectName, projectName,
        responsibleAgentId: owner?.id ?? null, description: '' });
      const at = new Date().toISOString();
      store.db.prepare('INSERT INTO workbench_operating_projects VALUES(?,?,1,?,?)').run(card.id, preset, at, at);
      if (PROJECT_PRESETS[preset].capability) addCapability(card.id, PROJECT_PRESETS[preset].capability, at);
      return { card, capabilities: capabilitiesFor(card.id) };
    });
    if (preset === 'video') await videoTeam.fill(saved.card.id);
    return { ...saved, videoTeam: videoTeam.list(saved.card.id) };
  }

  async function addOperatingProjectCapability({ cardId, capability } = {}) {
    requireOwner();
    if (!Object.hasOwn(PROJECT_CAPABILITIES, capability)) throw new Error('operations-capability-invalid');
    store.transaction(() => {
      const card = cardInProject(cardId);
      addCapability(card.id, capability, new Date().toISOString());
    });
    if (capability === 'video') await videoTeam.fill(cardId);
    return { cardId, capabilities: capabilitiesFor(cardId), videoTeam: videoTeam.list(cardId) };
  }

  function setOperatingCapabilityVersion({ cardId, capability, version, expectedVersion } = {}) {
    requireOwner();
    if (!Object.hasOwn(CAPABILITY_VERSIONS, capability) || !Number.isInteger(version)
      || !Object.hasOwn(CAPABILITY_VERSIONS[capability], version)) throw new Error('operations-capability-version-invalid');
    return store.transaction(() => {
      cardInProject(cardId);
      const current = effectiveOperatingCapabilityVersion(store, cardId, capability);
      if (current === version) return { cardId, capability, version };
      if (current !== expectedVersion) throw new Error('operations-capability-version-changed');
      const at = new Date().toISOString();
      addCapability(cardId, capability, at);
      store.db.prepare('UPDATE workbench_operating_capabilities SET version=?,updated_at=? WHERE card_id=? AND capability=?').run(version, at, cardId, capability);
      store.db.prepare(`INSERT INTO workbench_operating_capability_history(card_id,capability,old_version,new_version,changed_at)
        VALUES(?,?,?,?,?)`).run(cardId, capability, current, version, at);
      return { cardId, capability, version };
    });
  }

  function getOperatingPreferences() {
    requireOwner();
    return Object.fromEntries(store.db.prepare('SELECT setting,value FROM workbench_operating_preferences').all().map(row => [row.setting, row.value]));
  }

  function saveOperatingPreference({ setting, value } = {}) {
    requireOwner();
    const allowed = { 'overview-view': ['graph', 'list', 'projects'], 'desk-task-filter': ['attention', 'running', 'done'] };
    if (!Object.hasOwn(allowed, setting) || !allowed[setting].includes(value)) throw new Error('operations-preference-invalid');
    store.db.prepare(`INSERT INTO workbench_operating_preferences VALUES(?,?,?)
      ON CONFLICT(setting) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE value<>excluded.value`)
      .run(setting, value, new Date().toISOString());
    return { setting, value };
  }

  function listOperationsAttentionVisibility() {
    requireOwner();
    return store.db.prepare('SELECT issue_id AS issueId,action,changed_at AS changedAt FROM workbench_attention_visibility').all();
  }

  function setOperationsAttentionVisibility({ issueId, action } = {}) {
    requireOwner();
    if (typeof issueId !== 'string' || issueId.length > 240 || !/^[a-z-]+:[A-Za-z0-9:_-]+$/.test(issueId)
      || !OWNER_ATTENTION_ACTIONS.includes(action)) throw new Error('operations-attention-invalid');
    return store.transaction(() => {
      store.db.prepare(`INSERT INTO workbench_attention_visibility VALUES(?,?,?)
        ON CONFLICT(issue_id) DO UPDATE SET action=excluded.action,changed_at=excluded.changed_at WHERE action<>excluded.action`)
        .run(issueId, action, new Date().toISOString());
      return store.db.prepare('SELECT issue_id AS issueId,action,changed_at AS changedAt FROM workbench_attention_visibility WHERE issue_id=?').get(issueId);
    });
  }

  return { listOperatingProjects, createOperatingProject, addOperatingProjectCapability, setOperatingCapabilityVersion, inspectOperatingTaskCapability,
    getOperatingPreferences, saveOperatingPreference,
    listOperationsAttentionVisibility, setOperationsAttentionVisibility,
    listOperatingSourceAttention() { requireOwner(); return attention.read(); } };
}
