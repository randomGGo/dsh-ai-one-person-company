import { createHash, randomBytes } from 'node:crypto';
import { normalizeRelPath, LISTED_ONLY_TOP_DIRS } from '../../../../src/main/archive/guard.ts';

const OPERATIONS = new Set(['card', 'metrics', 'metricHistory', 'history', 'search', 'archive']);
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_TTL_MS = 15 * 60 * 1000;

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function sameSnapshot(handoff, snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex')
    === handoff.snapshot_sha256;
}

function grantMatches(profileJson, bindingId, relativePath) {
  const profile = parseObject(profileJson);
  const grants = Array.isArray(profile?.archiveGrants) ? profile.archiveGrants : [];
  return grants.some((grant) => {
    if (!grant || grant.archiveBindingId !== bindingId || !Array.isArray(grant.operations) || !grant.operations.includes('read') || typeof grant.path !== 'string') return false;
    let prefix;
    try { prefix = normalizeRelPath(grant.path); } catch { return false; }
    return relativePath === prefix || relativePath.startsWith(`${prefix}/`);
  });
}

export function createTaskScopedAccess({ store, archiveWorkspace, authorizeIssue, authorizeDelegatedRead = null, authorizePrePromptRead = null,
  authorizeOwnerPreview = null, now = Date.now, tokenTtlMs = DEFAULT_TTL_MS, ownerPreviewOnly = false }) {
  if (!store?.db || typeof authorizeIssue !== 'function') throw new Error('task-scoped-access-dependencies-invalid');
  if (authorizeDelegatedRead !== null && typeof authorizeDelegatedRead !== 'function') throw new Error('task-scoped-delegated-read-authorization-invalid');
  if (authorizePrePromptRead !== null && typeof authorizePrePromptRead !== 'function') throw new Error('task-scoped-preprompt-read-authorization-invalid');
  if (authorizeOwnerPreview !== null && typeof authorizeOwnerPreview !== 'function') throw new Error('task-scoped-owner-preview-authorization-invalid');
  if (typeof ownerPreviewOnly !== 'boolean') throw new Error('task-scoped-preview-mode-invalid');
  if (!Number.isSafeInteger(tokenTtlMs) || tokenTtlMs < 1000 || tokenTtlMs > MAX_TTL_MS) throw new Error('task-scoped-access-ttl-invalid');
  const db = store.db;
  const tokens = new Map();

  function validateContext(context) {
    const row = db.prepare(`SELECT h.id,h.goal,h.card_id,h.agent_id,h.snapshot_json,h.status,h.execution_status,h.execution_session_id,h.execution_request_id,h.execution_started_at,h.execution_completed_at,
        c.id AS live_card_id,c.title AS live_title,c.project_name AS live_project_name,c.responsible_agent_id AS live_responsible_agent_id,c.description AS live_description,c.deleted_at,
        a.id AS live_agent_id,a.name AS live_agent_name,a.description AS live_agent_description,a.project_name AS live_agent_project_name,a.status AS live_agent_status,a.role_label AS live_agent_role,q.state AS queue_state
      FROM workbench_handoffs h JOIN workbench_cards c ON c.id=h.card_id JOIN agents a ON a.id=h.agent_id LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id WHERE h.id=?`).get(context.handoffId);
    if (row && context.requestId !== undefined && row.execution_request_id !== context.requestId) throw new Error('task-scoped-request-changed');
    const runtimeLive = row?.execution_status === 'running' && Boolean(row.execution_session_id);
    const prePromptLive = context.phase === 'pre-prompt' && row?.execution_status === 'starting'
      && row.execution_session_id === context.sessionId && row.execution_request_id === context.requestId
      && ['prompt-loader', 'model-tool'].includes(context.purpose)
      && authorizePrePromptRead?.({ handoffId: row.id, sessionId: context.sessionId, requestId: context.requestId, employeeId: row.agent_id, purpose: context.purpose }) === true;
    const ownerPreviewAuthorized = context.ownerPreview === true && authorizeOwnerPreview?.({ handoffId: row?.id,
      agentId: row?.agent_id, projectName: row?.live_project_name, responsibleAgentId: row?.live_responsible_agent_id,
      snapshot: parseObject(row?.snapshot_json), forContinuation: context.forContinuation === true }) === true;
    const ownerPreviewPending = row?.execution_status === 'pending' && (!row.queue_state || ['queued', 'queued_paused'].includes(row.queue_state));
    const ownerPreviewContinuation = context.forContinuation === true && ownerPreviewAuthorized
      && row?.execution_status === 'interrupted' && row.execution_session_id && row.execution_request_id && row.queue_state === 'claimed';
    const ownerPreviewLive = ownerPreviewOnly && row?.status === 'pending_execution_adapter'
      && (ownerPreviewPending || ownerPreviewContinuation);
    if (!row || row.status !== 'pending_execution_adapter' || (!runtimeLive && !prePromptLive && !ownerPreviewLive) || row.deleted_at !== null || row.live_agent_status !== 'enabled') throw new Error('task-scoped-handoff-not-live');
    if (context.sessionId !== undefined && row.execution_session_id !== context.sessionId) throw new Error('task-scoped-session-changed');
    let snapshot = parseObject(row.snapshot_json);
    if (!snapshot || snapshot.version !== 1 || snapshot.goal !== row.goal || snapshot.card?.id !== row.card_id || snapshot.agent?.id !== row.agent_id || snapshot.agent.name !== row.live_agent_name || snapshot.agent.description !== row.live_agent_description || snapshot.card.projectName !== row.live_project_name || snapshot.agent.projectName !== row.live_agent_project_name || (row.live_agent_project_name !== null && row.live_agent_project_name !== row.live_project_name) || (context.snapshotHash && !sameSnapshot({ snapshot_sha256: context.snapshotHash }, snapshot))) throw new Error('task-scoped-snapshot-changed');
    const isTemporary = Boolean(snapshot.temporaryAssignment);
    if (snapshot.card.responsibleAgentId !== row.live_responsible_agent_id) throw new Error('task-scoped-assignment-changed');
    if (!isTemporary && !ownerPreviewAuthorized
      && (row.live_responsible_agent_id !== row.agent_id || snapshot.card.responsibleAgentId !== row.live_responsible_agent_id)) {
      const sameProject = row.live_project_name !== null
        && (row.live_agent_project_name === null || row.live_project_name === row.live_agent_project_name)
        && snapshot.card.projectName === row.live_project_name
        && (snapshot.agent.projectName === null || snapshot.agent.projectName === row.live_project_name)
        && snapshot.card.responsibleAgentId === row.live_responsible_agent_id;
      const authorized = sameProject && authorizeDelegatedRead?.({
        handoffId: row.id, cardId: row.card_id, agentId: row.agent_id, projectName: row.live_project_name,
        responsibleAgentId: row.live_responsible_agent_id, snapshot,
      }) === true;
      if (!authorized) throw new Error('task-scoped-assignment-changed');
    }
    if (isTemporary) {
      if (typeof store.executionAssignmentBinding !== 'function') throw new Error('task-scoped-temporary-assignment-unverified');
      const binding = store.executionAssignmentBinding({ id: row.id, goal: row.goal, cardId: row.card_id, agentId: row.agent_id, snapshot });
      if (!binding || binding.assignment?.scope !== 'this_handoff_only' || binding.assignment?.handoffId !== row.id || binding.assignment?.cardId !== row.card_id || binding.assignment?.agentId !== row.agent_id || binding.assignment?.projectName !== row.live_project_name) throw new Error('task-scoped-temporary-assignment-unverified');
    }
    if (runtimeLive && typeof store.isWorkbenchSession === 'function' && !store.isWorkbenchSession(row.execution_session_id)) throw new Error('task-scoped-session-unverified');
    const card = { id: row.live_card_id, title: row.live_title, projectName: row.live_project_name, responsibleAgentId: row.live_responsible_agent_id, description: row.live_description };
    if (snapshot.card.id !== card.id || snapshot.card.title !== card.title || snapshot.card.description !== card.description) throw new Error('task-scoped-card-snapshot-changed');
    const metrics = db.prepare('SELECT id,name,value,unit,period,source,source_label,updated_at FROM workbench_metrics WHERE card_id=? ORDER BY updated_at DESC,name').all(row.card_id);
    return { row, snapshot, card, metrics };
  }

  function requireToken(token) {
    if (typeof token !== 'string') throw new Error('task-scoped-token-invalid');
    const context = tokens.get(token);
    if (!context) throw new Error('task-scoped-token-invalid');
    if (now() >= context.expiresAt) { tokens.delete(token); throw new Error('task-scoped-token-expired'); }
    return context;
  }

  function cardData(live) {
    return { title: live.card.title, projectName: live.card.projectName, description: live.card.description };
  }

  function metricData(row) {
    return { id: row.id, name: row.name, value: row.value == null ? null : Number(row.value), unit: row.unit, period: row.period, updatedAt: row.updated_at };
  }

  function authorizedArchivePath(live, rel) {
    if (typeof archiveWorkspace?.getArchiveLocation !== 'function' || typeof archiveWorkspace?.readArchiveDocument !== 'function') throw new Error('task-scoped-archive-unavailable');
    return archiveWorkspace.getArchiveLocation().then((location) => {
      assertArchivePath(live, rel, location);
      return location;
    });
  }

  function assertArchivePath(live, rel, location) {
    const link = db.prepare('SELECT 1 FROM archive_workspace_card_links WHERE card_id=? AND rel_path=?').get(live.row.card_id, rel);
    if (!link) throw new Error('task-scoped-archive-link-required');
    const profileRow = db.prepare('SELECT config_json FROM workbench_agent_profiles WHERE agent_id=?').get(live.row.agent_id);
    if (!location?.identityValid || typeof location.bindingId !== 'string' || !location.bindingId
      || !grantMatches(profileRow?.config_json, location.bindingId, rel)) throw new Error('task-scoped-archive-grant-required');
  }

  return {
    async issue(handoffId) {
      if (typeof handoffId !== 'string' || !handoffId || await authorizeIssue({ handoffId }) !== true) throw new Error('task-scoped-issuer-not-authorized');
      const seed = { handoffId };
      const live = validateContext(seed);
      const snapshotHash = createHash('sha256').update(JSON.stringify(live.snapshot), 'utf8').digest('hex');
      const issuedAt = now();
      for (const [key, value] of tokens) if (issuedAt >= value.expiresAt) tokens.delete(key);
      if (tokens.size >= 1000) throw new Error('task-scoped-token-capacity');
      const token = randomBytes(32).toString('base64url');
      tokens.set(token, { handoffId, snapshotHash, sessionId: live.row.execution_session_id ?? null, requestId: live.row.execution_request_id ?? null, phase: 'running', expiresAt: issuedAt + tokenTtlMs });
      return token;
    },
    async issueForPrePrompt({ handoffId, sessionId, requestId, purpose = 'prompt-loader' } = {}) {
      if (typeof handoffId !== 'string' || !handoffId || typeof sessionId !== 'string' || !sessionId
        || typeof requestId !== 'string' || !requestId || !['prompt-loader', 'model-tool'].includes(purpose)
        || await authorizeIssue({ handoffId }) !== true
        || typeof authorizePrePromptRead !== 'function') throw new Error('task-scoped-preprompt-read-not-authorized');
      const seed = { handoffId, sessionId, requestId, purpose, phase: 'pre-prompt' };
      const live = validateContext(seed);
      const snapshotHash = createHash('sha256').update(JSON.stringify(live.snapshot), 'utf8').digest('hex');
      const issuedAt = now();
      for (const [key, value] of tokens) if (issuedAt >= value.expiresAt) tokens.delete(key);
      if (tokens.size >= 1000) throw new Error('task-scoped-token-capacity');
      const token = randomBytes(32).toString('base64url');
      tokens.set(token, { ...seed, snapshotHash, expiresAt: issuedAt + tokenTtlMs });
      return token;
    },
    async listArchiveDocuments(token, { limit = 50 } = {}) {
      const context = requireToken(token);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('task-scoped-archive-list-limit-invalid');
      validateContext(context);
      if (typeof archiveWorkspace?.getArchiveLocation !== 'function') throw new Error('task-scoped-archive-unavailable');
      const before = await archiveWorkspace.getArchiveLocation();
      requireToken(token);
      const current = validateContext(context);
      if (!before?.identityValid || typeof before.bindingId !== 'string' || !before.bindingId) throw new Error('task-scoped-archive-grant-required');
      const paths = db.prepare('SELECT rel_path FROM archive_workspace_card_links WHERE card_id=? ORDER BY rel_path LIMIT 501').all(current.row.card_id);
      const documents = [];
      let truncated = paths.length > 500;
      for (const item of paths.slice(0, 500)) {
        let relativePath;
        try { relativePath = normalizeRelPath(item.rel_path); } catch { continue; }
        if (!/\.md$/i.test(relativePath) || LISTED_ONLY_TOP_DIRS.has(relativePath.split('/')[0])) continue;
        try { assertArchivePath(current, relativePath, before); }
        catch { continue; }
        if (documents.length >= limit) { truncated = true; break; }
        documents.push({ relativePath, bindingId: before.bindingId });
      }
      requireToken(token);
      validateContext(context);
      const after = await archiveWorkspace.getArchiveLocation();
      requireToken(token);
      validateContext(context);
      if (!after?.identityValid || after.bindingId !== before.bindingId) throw new Error('task-scoped-archive-binding-changed');
      return { documents, truncated };
    },
    async previewArchiveDocuments({ handoffId, archiveBindingId, forContinuation = false } = {}) {
      if (!ownerPreviewOnly || typeof handoffId !== 'string' || !handoffId || typeof archiveBindingId !== 'string' || !archiveBindingId) {
        throw new Error('task-scoped-archive-preview-not-authorized');
      }
      if (typeof forContinuation !== 'boolean') throw new Error('task-scoped-archive-preview-not-authorized');
      const context = { handoffId, ownerPreview: true, forContinuation };
      const live = validateContext(context);
      const pending = live.row.execution_status === 'pending' && live.row.execution_session_id === null && live.row.execution_request_id === null;
      const continuation = forContinuation && live.row.execution_status === 'interrupted'
        && Boolean(live.row.execution_session_id && live.row.execution_request_id) && live.row.queue_state === 'claimed';
      if (!pending && !continuation) {
        throw new Error('task-scoped-archive-preview-task-started');
      }
      if (typeof archiveWorkspace?.getArchiveLocation !== 'function') throw new Error('task-scoped-archive-unavailable');
      const before = await archiveWorkspace.getArchiveLocation();
      const current = validateContext(context);
      if (!before?.identityValid || before.bindingId !== archiveBindingId) throw new Error('task-scoped-archive-binding-changed');
      const paths = db.prepare('SELECT rel_path FROM archive_workspace_card_links WHERE card_id=? ORDER BY rel_path LIMIT 501').all(current.row.card_id);
      let truncated = paths.length > 500;
      const documents = [];
      for (const item of paths.slice(0, 500)) {
        let relativePath;
        try { relativePath = normalizeRelPath(item.rel_path); } catch { continue; }
        if (!/\.md$/i.test(relativePath) || LISTED_ONLY_TOP_DIRS.has(relativePath.split('/')[0])) continue;
        try { assertArchivePath(current, relativePath, before); } catch { continue; }
        if (documents.length === 50) { truncated = true; break; }
        documents.push({ relativePath, bindingId: before.bindingId });
      }
      const final = validateContext(context);
      const after = await archiveWorkspace.getArchiveLocation();
      const finalLive = validateContext(context);
      if (!after?.identityValid || after.bindingId !== before.bindingId || final.row.id !== finalLive.row.id) {
        throw new Error('task-scoped-archive-binding-changed');
      }
      for (const item of documents) assertArchivePath(finalLive, item.relativePath, after);
      return { documents, truncated };
    },
    async read(token, request) {
      const context = requireToken(token);
      if (!request || typeof request !== 'object' || Array.isArray(request)
        || (Object.getPrototypeOf(request) !== Object.prototype && Object.getPrototypeOf(request) !== null)
        || !Object.hasOwn(request, 'operation') || Object.keys(request).some((key) => !['operation', 'query', 'metricId', 'relativePath'].includes(key)) || !OPERATIONS.has(request.operation)) throw new Error('task-scoped-operation-not-allowed');
      const live = validateContext(context);
      const snapshotMetricIds = new Set((live.snapshot.card?.metrics ?? []).map((metric) => metric.id));
      let result;
      switch (request.operation) {
        case 'card':
          result = { card: cardData(live) };
          break;
        case 'metrics':
          result = { metrics: live.metrics.filter((metric) => snapshotMetricIds.has(metric.id)).map(metricData) };
          break;
        case 'metricHistory': {
          if (Object.keys(request).some((key) => !['operation', 'metricId'].includes(key)) || typeof request.metricId !== 'string' || !snapshotMetricIds.has(request.metricId) || !live.metrics.some((item) => item.id === request.metricId)) throw new Error('task-scoped-metric-not-assigned');
          const rows = db.prepare(`SELECT name,value,unit,period,updated_at,captured_at FROM workbench_metric_history WHERE card_id=? AND metric_id=? ORDER BY history_id DESC LIMIT 100`).all(live.row.card_id, request.metricId);
          result = { metricHistory: rows.map((row) => ({ name: row.name, value: row.value == null ? null : Number(row.value), unit: row.unit, period: row.period, updatedAt: row.updated_at, capturedAt: row.captured_at })) };
          break;
        }
        case 'history': {
          const execution = parseObject(db.prepare('SELECT execution_result_json FROM workbench_handoffs WHERE id=?').get(context.handoffId)?.execution_result_json ?? 'null');
          result = { history: { goal: live.row.goal, status: live.row.execution_status, startedAt: live.row.execution_started_at ?? null, completedAt: live.row.execution_completed_at ?? null, summary: typeof execution?.summary === 'string' ? execution.summary.slice(0, 4000) : null } };
          break;
        }
        case 'search': {
          if (Object.keys(request).some((key) => !['operation', 'query'].includes(key)) || typeof request.query !== 'string' || !request.query.trim() || request.query.length > 120) throw new Error('task-scoped-search-invalid');
          const needle = request.query.trim().toLocaleLowerCase();
          const haystack = [{ type: 'card', value: live.card.title }, { type: 'card', value: live.card.projectName }, { type: 'card', value: live.card.description }, ...live.metrics.filter((metric) => snapshotMetricIds.has(metric.id)).map((metric) => ({ type: 'metric', value: metric.name }))];
          const hits = haystack.filter((item) => typeof item.value === 'string' && item.value.toLocaleLowerCase().includes(needle)).slice(0, 20).map(({ type, value }) => ({ type, text: value.slice(0, 300) }));
          result = { hits };
          break;
        }
        case 'archive': {
          if (Object.keys(request).some((key) => !['operation', 'relativePath'].includes(key)) || typeof request.relativePath !== 'string') throw new Error('task-scoped-archive-path-invalid');
          const relativePath = normalizeRelPath(request.relativePath);
          if (!/\.md$/i.test(relativePath) || LISTED_ONLY_TOP_DIRS.has(relativePath.split('/')[0])) throw new Error('task-scoped-archive-path-denied');
          const before = await authorizedArchivePath(live, relativePath);
          requireToken(token);
          const currentLive = validateContext(context);
          const currentLocation = await authorizedArchivePath(currentLive, relativePath);
          requireToken(token);
          const readLive = validateContext(context);
          assertArchivePath(readLive, relativePath, currentLocation);
          if (before.bindingId !== currentLocation.bindingId) throw new Error('task-scoped-archive-binding-changed');
          const document = await archiveWorkspace.readArchiveDocument(relativePath, null, currentLocation.bindingId);
          requireToken(token);
          const postReadLive = validateContext(context);
          const after = await authorizedArchivePath(postReadLive, relativePath);
          if (before.bindingId !== after.bindingId || document.relativePath !== relativePath || typeof document.text !== 'string') throw new Error('task-scoped-archive-binding-changed');
          result = { document: { relativePath, text: document.text.slice(0, 512 * 1024), truncated: Boolean(document.truncated) || document.text.length > 512 * 1024 } };
          break;
        }
        default:
          throw new Error('task-scoped-operation-not-allowed');
      }
      requireToken(token);
      validateContext(context);
      return result;
    },
    revoke(token) { return tokens.delete(token); },
  };
}
