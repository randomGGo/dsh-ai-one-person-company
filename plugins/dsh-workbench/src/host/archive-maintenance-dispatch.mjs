import { createHash } from 'node:crypto';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../shared/default-organization.mjs';

const DISPATCH_TABLE = 'workbench_archive_maintenance_assignments';
const DISPATCHABLE = new Set(['pending-assessment', 'maintenance-required', 'assessment-stale']);
const SOURCE_CURRENT = new Set([...DISPATCHABLE, 'assessed-no-content-change', 'proposal-review', 'proposal-written']);
const validId = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 120;
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

function normalizeSource(item) {
  const sourceKind = item.sourceKind ?? (Number.isSafeInteger(item.checkpointVersion) ? 'checkpoint' : null);
  const sourceId = item.sourceId ?? item.handoffId ?? null;
  if (!['checkpoint', 'handoff', 'goal_workflow', 'handoff_runtime'].includes(sourceKind)
    || !validId(sourceId) || !/^[a-f0-9]{64}$/.test(item.sourceDigest ?? '')
    || (sourceKind === 'checkpoint' ? !Number.isSafeInteger(item.checkpointVersion) || item.checkpointVersion < 1
      : item.checkpointVersion !== undefined && item.checkpointVersion !== null)) {
    return null;
  }
  return { sourceKind, sourceId, sourceDigest: item.sourceDigest, checkpointVersion: item.checkpointVersion ?? null };
}

function deterministicRequestId(source) {
  const hex = sha256(`archive-maintenance-dispatch:v1\n${source.sourceKind}\n${source.sourceId}\n${source.sourceDigest}`).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

export function createArchiveMaintenanceDispatchService({ store, scanRequiredMaintenanceQueue, resolveCurrentArchiveContext,
  isGovernanceSource, authorizeOwnerDispatch = null, now = Date.now } = {}) {
  if (!store?.db || typeof store.getHandoff !== 'function' || typeof store.getCard !== 'function'
    || typeof store.createHandoff !== 'function' || typeof store.listAgents !== 'function'
    || typeof store.getAgentSessionState !== 'function' || typeof scanRequiredMaintenanceQueue !== 'function'
    || typeof resolveCurrentArchiveContext !== 'function' || typeof isGovernanceSource !== 'function') throw new Error('archive-maintenance-dispatch-dependencies-invalid');

  store.db.exec(`CREATE TABLE IF NOT EXISTS ${DISPATCH_TABLE} (
    assignment_id TEXT PRIMARY KEY,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('checkpoint','handoff','goal_workflow','handoff_runtime')),
    source_id TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    checkpoint_version INTEGER,
    project_name TEXT NOT NULL,
    card_id TEXT NOT NULL,
    archive_handoff_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','acknowledged','stale')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(source_kind,source_id,source_digest)
  ) STRICT;`);

  function currentSource(source, queue = null, acceptedStatuses = SOURCE_CURRENT) {
    source = normalizeSource(source);
    if (!source) throw new Error('archive-maintenance-source-binding-invalid');
    const target = store.getHandoff(source.sourceId);
    const projectName = target?.snapshot?.card?.projectName ?? null;
    if (!target || typeof projectName !== 'string' || !projectName) throw new Error('archive-maintenance-source-card-binding-invalid');
    queue ??= scanRequiredMaintenanceQueue({ limit: 500, projectName });
    if (queue?.ready !== true || !Array.isArray(queue.items)) throw new Error('archive-maintenance-queue-unavailable');
    const matches = queue.items.filter((item) => {
      const candidate = normalizeSource(item);
      return candidate && candidate.sourceKind === source.sourceKind && candidate.sourceId === source.sourceId
        && candidate.sourceDigest === source.sourceDigest && candidate.checkpointVersion === source.checkpointVersion
        && acceptedStatuses.has(item.status);
    });
    if (matches.length !== 1) throw new Error('archive-maintenance-source-not-dispatchable');
    const item = matches[0];
    const card = target?.cardId ? store.getCard(target.cardId) : null;
    if (!target || !card || !projectName || card.projectName !== projectName || target.snapshot?.card?.id !== card.id
      || item.projectName !== projectName) throw new Error('archive-maintenance-source-card-binding-invalid');
    const ownDispatch = store.db.prepare(`SELECT 1 FROM ${DISPATCH_TABLE} WHERE archive_handoff_id=? LIMIT 1`).get(target.id);
    const knownSystemSource = isGovernanceSource({ sourceKind: source.sourceKind, sourceId: source.sourceId, handoff: target });
    if (ownDispatch || knownSystemSource !== false) throw new Error(knownSystemSource === true || ownDispatch
      ? 'archive-maintenance-system-source-excluded' : 'archive-maintenance-system-source-check-invalid');
    if (source.sourceKind === 'handoff' || source.sourceKind === 'goal_workflow') {
      if (target.execution?.status !== 'completed') throw new Error('archive-maintenance-source-not-terminal');
    } else if (source.sourceKind === 'handoff_runtime'
      && !['failed', 'interrupted'].includes(target.execution?.status)) throw new Error('archive-maintenance-source-not-terminal');
    return { item, target, card, projectName };
  }

  function trustedArchiveTask(action) {
    const context = resolveCurrentArchiveContext({ action });
    if (!context || context.actorId !== DEFAULT_ARCHIVE_AGENT_ID || !validId(context.taskId)
      || context.handoffId !== context.taskId || !validId(context.sessionId) || !validId(context.requestId)) {
      throw new Error('archive-maintenance-dispatch-identity-invalid');
    }
    const handoff = store.getHandoff(context.taskId);
    const agent = store.listAgents?.().find((item) => item.id === DEFAULT_ARCHIVE_AGENT_ID && item.status === 'enabled');
    const states = store.getAgentSessionState?.({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: context.taskId });
    const current = (Array.isArray(states) ? states : []).filter((item) => item.isCurrent === true && item.sessionId === context.sessionId);
    if (!agent || !handoff || handoff.agentId !== DEFAULT_ARCHIVE_AGENT_ID || handoff.execution?.status !== 'running'
      || handoff.execution.sessionId !== context.sessionId || handoff.execution.requestId !== context.requestId
      || current.length !== 1 || current[0].employeeId !== DEFAULT_ARCHIVE_AGENT_ID || current[0].taskId !== context.taskId
      || current[0].handoffId !== context.taskId || !Number.isSafeInteger(current[0].bindingVersion)) {
      throw new Error('archive-maintenance-dispatch-session-binding-invalid');
    }
    return { context, handoff };
  }

  function assignmentRow(assignmentId) {
    return store.db.prepare(`SELECT assignment_id AS assignmentId,source_kind AS sourceKind,source_id AS sourceId,
      source_digest AS sourceDigest,checkpoint_version AS checkpointVersion,project_name AS projectName,card_id AS cardId,
      archive_handoff_id AS archiveHandoffId,status,created_at AS createdAt,updated_at AS updatedAt
      FROM ${DISPATCH_TABLE} WHERE assignment_id=?`).get(assignmentId);
  }

  function sourceFromRow(row) {
    const sourceKind = row.sourceKind ?? row.source_kind;
    const checkpointVersion = row.checkpointVersion ?? row.checkpoint_version ?? null;
    return { sourceKind, sourceId: row.sourceId ?? row.source_id,
      sourceDigest: row.sourceDigest ?? row.source_digest,
      ...(sourceKind === 'checkpoint' ? { checkpointVersion } : {}) };
  }

  function publicMetadata(row) {
    return { assignmentId: row.assignmentId, sourceKind: row.sourceKind, sourceId: row.sourceId,
      sourceDigest: row.sourceDigest, ...(row.checkpointVersion === null ? {} : { checkpointVersion: row.checkpointVersion }),
      projectName: row.projectName, cardId: row.cardId, archiveHandoffId: row.archiveHandoffId,
      status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }

  function createFor(item, queue) {
    const source = normalizeSource(item);
    if (!source || !DISPATCHABLE.has(item.status)) throw new Error('archive-maintenance-source-not-dispatchable');
    const current = currentSource(source, queue, DISPATCHABLE);
    const prior = store.db.prepare(`SELECT assignment_id AS assignmentId FROM ${DISPATCH_TABLE} WHERE source_kind=? AND source_id=? AND source_digest=?`)
      .get(source.sourceKind, source.sourceId, source.sourceDigest);
    if (prior) return { created: false, assignment: publicMetadata(assignmentRow(prior.assignmentId)) };
    const at = new Date(now()).toISOString();
    store.db.prepare(`UPDATE ${DISPATCH_TABLE} SET status='stale',updated_at=?
      WHERE source_kind=? AND source_id=? AND source_digest<>? AND status IN ('pending','acknowledged')`)
      .run(at, source.sourceKind, source.sourceId, source.sourceDigest);
    const assignmentId = sha256(`${source.sourceKind}\n${source.sourceId}\n${source.sourceDigest}`);
    const handoff = store.createHandoff({ requestId: deterministicRequestId(source), cardId: current.card.id,
      agentId: DEFAULT_ARCHIVE_AGENT_ID,
      goal: `复核已绑定的档案维护来源 ${source.sourceKind}:${source.sourceId}；先确认来源摘要与当前版本，再按当前已授权范围评估。` }, (createdHandoff) => {
      store.db.prepare(`INSERT INTO ${DISPATCH_TABLE}
        (assignment_id,source_kind,source_id,source_digest,checkpoint_version,project_name,card_id,archive_handoff_id,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?, 'pending',?,?) ON CONFLICT(source_kind,source_id,source_digest) DO NOTHING`)
        .run(assignmentId, source.sourceKind, source.sourceId, source.sourceDigest, source.checkpointVersion,
          current.projectName, current.card.id, createdHandoff.id, at, at);
      const durable = store.db.prepare(`SELECT archive_handoff_id AS archiveHandoffId FROM ${DISPATCH_TABLE}
        WHERE source_kind=? AND source_id=? AND source_digest=?`).get(source.sourceKind, source.sourceId, source.sourceDigest);
      if (!durable || durable.archiveHandoffId !== createdHandoff.id) throw new Error('archive-maintenance-dispatch-conflict');
    });
    return { created: true, assignment: publicMetadata(assignmentRow(assignmentId)) };
  }

  function scanAndDispatch({ limit = 100, projectName = null, createLimit = limit, continueScanning = false } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500
        || !Number.isSafeInteger(createLimit) || createLimit < 1 || createLimit > limit || typeof continueScanning !== 'boolean'
        || (projectName !== null && (typeof projectName !== 'string' || !projectName.trim()))) throw new Error('archive-maintenance-dispatch-limit-invalid');
      const queue = scanRequiredMaintenanceQueue({ limit, ...(projectName === null ? {} : { projectName }) });
      if (queue?.ready !== true || !Array.isArray(queue.items)) return { ready: false, createdCount: 0, existingCount: 0, blockedCount: 0, items: [] };
      const items = [];
      const scopedItems = projectName === null ? queue.items : queue.items.filter((item) => item.projectName === projectName);
      let createdCount = 0;
      for (const item of (continueScanning ? scopedItems : scopedItems.slice(0, limit))) {
        if (!DISPATCHABLE.has(item.status)) continue;
        try {
          const dispatched = createFor(item, queue);
          items.push({ ...dispatched, blockedReason: null });
          if (dispatched.created) createdCount += 1;
          if (continueScanning && createdCount >= createLimit) break;
        }
        catch (error) { items.push({ created: false, assignment: null, blockedReason: error?.message || 'archive-maintenance-dispatch-blocked' }); }
      }
      return { ready: true, createdCount: items.filter((item) => item.created).length,
        existingCount: items.filter((item) => item.assignment && !item.created).length,
        blockedCount: items.filter((item) => item.blockedReason).length, items };
  }

  return Object.freeze({
    scanAndDispatch,
    scanAndDispatchForOwner({ projectName, limit = 100 } = {}) {
      if (typeof projectName !== 'string' || !projectName.trim() || typeof authorizeOwnerDispatch !== 'function'
        || authorizeOwnerDispatch({ action: 'dispatch', projectName }) !== true) throw new Error('archive-maintenance-dispatch-owner-authorization-required');
      return scanAndDispatch({ projectName, limit: 500, createLimit: limit, continueScanning: true });
    },
    listForCurrentArchiveTask() {
      const { handoff } = trustedArchiveTask('archive-maintenance-dispatch-list');
      const rows = store.db.prepare(`SELECT assignment_id AS assignmentId,source_kind AS sourceKind,source_id AS sourceId,
        source_digest AS sourceDigest,checkpoint_version AS checkpointVersion,project_name AS projectName,card_id AS cardId,
        archive_handoff_id AS archiveHandoffId,status,created_at AS createdAt,updated_at AS updatedAt
        FROM ${DISPATCH_TABLE} WHERE archive_handoff_id=? ORDER BY created_at,assignment_id`).all(handoff.id);
      const queue = scanRequiredMaintenanceQueue({ limit: 500, projectName: handoff.snapshot?.card?.projectName ?? null });
      return { ready: queue?.ready === true, items: rows.map((row) => {
        const meta = publicMetadata(row);
        if (row.status === 'stale' || queue?.ready !== true) return { ...meta, status: 'stale' };
        const source = normalizeSource(sourceFromRow(row));
        const matching = source && queue.items.filter((item) => {
          const candidate = normalizeSource(item);
          return candidate && candidate.sourceKind === source.sourceKind && candidate.sourceId === source.sourceId
            && candidate.sourceDigest === source.sourceDigest && candidate.checkpointVersion === source.checkpointVersion;
        });
        if (matching?.length === 1 && !SOURCE_CURRENT.has(matching[0].status)) {
          return { ...meta, status: 'blocked', blockedReason: `source-${matching[0].status}` };
        }
        try { currentSource(row, queue); return meta; } catch { return { ...meta, status: 'stale' }; }
      }) };
    },
    acknowledgeForCurrentArchiveTask({ assignmentId } = {}) {
      if (!validId(assignmentId)) throw new Error('archive-maintenance-assignment-id-invalid');
      const { handoff } = trustedArchiveTask('archive-maintenance-dispatch-acknowledge');
      const row = assignmentRow(assignmentId);
      if (!row || row.archiveHandoffId !== handoff.id) throw new Error('archive-maintenance-assignment-not-found');
      currentSource(row);
      if (row.status === 'acknowledged') return publicMetadata(row);
      const changed = store.db.prepare(`UPDATE ${DISPATCH_TABLE} SET status='acknowledged',updated_at=?
        WHERE assignment_id=? AND archive_handoff_id=? AND status='pending'`).run(new Date(now()).toISOString(), assignmentId, handoff.id);
      if (Number(changed.changes) !== 1) throw new Error('archive-maintenance-assignment-stale');
      return publicMetadata(assignmentRow(assignmentId));
    },
    resolveAssignment({ archiveTaskId, targetHandoffId } = {}) {
      if (!validId(archiveTaskId) || !validId(targetHandoffId)) return null;
      const { handoff } = trustedArchiveTask('archive-maintenance-assignment-resolve');
      if (handoff.id !== archiveTaskId) throw new Error('archive-maintenance-dispatch-identity-invalid');
      const row = store.db.prepare(`SELECT * FROM ${DISPATCH_TABLE} WHERE archive_handoff_id=? AND source_id=? AND status='acknowledged'
        ORDER BY created_at DESC LIMIT 1`).get(handoff.id, targetHandoffId);
      if (!row) return null;
      try { currentSource(sourceFromRow(row)); } catch { return null; }
      return { assignmentId: row.assignment_id, projectName: row.project_name, targetTaskId: targetHandoffId,
        queueStatus: 'acknowledged', sourceKind: row.source_kind, sourceDigest: row.source_digest,
        ...(row.checkpoint_version === null ? {} : { checkpointVersion: row.checkpoint_version }) };
    },
  });
}
