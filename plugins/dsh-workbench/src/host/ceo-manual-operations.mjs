import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { projectProgressFact } from '../shared/project-progress.mjs';

const SCHEMA = `CREATE TABLE IF NOT EXISTS workbench_ceo_manual_patrols (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT`;

const HANDOFF_SCHEMA = `CREATE TABLE IF NOT EXISTS workbench_ceo_manual_review_handoffs (
  patrol_id TEXT PRIMARY KEY REFERENCES workbench_ceo_manual_patrols(id) ON DELETE CASCADE,
  handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE
) STRICT`;

function summarize(store, getModelRequestStatus, getArchiveMaintenanceQueue, getPatrolHandoffIds) {
  const patrolHandoffIds = getPatrolHandoffIds();
  const handoffs = store.listPatrolHandoffFacts().filter((item) => !patrolHandoffIds.has(item.id));
  const sessions = store.listAgentSessionUsages(undefined, { statuses: ['starting', 'running', 'interrupted'] });
  const targets = store.listUnassignedTargets();
  const open = handoffs.filter((item) => ['pending', 'starting', 'running', 'interrupted', 'queued_paused'].includes(item.status));
  const failed = handoffs.filter((item) => item.status === 'failed');
  const paused = handoffs.filter((item) => item.queueState === 'queued_paused');
  const parked = handoffs.filter((item) => item.parkVersion !== null);
  const parkedIds = new Set(parked.map((item) => item.id));
  const unknownInterrupted = handoffs.filter((item) => item.status === 'interrupted' && item.parkVersion === null);
  const pendingTargets = targets.filter((item) => !item.cardId);
  const activeSessions = sessions.filter((item) => !patrolHandoffIds.has(item.taskId) && !parkedIds.has(item.taskId));
  const permissionRequests = store.listPatrolExecutionPermissionFacts()
    .filter((item) => !patrolHandoffIds.has(item.handoffId));
  let archiveMaintenance = { status: 'unavailable', scannedCount: null, scopeLimit: 100, mayBeTruncated: null, items: [] };
  try {
    const queue = getArchiveMaintenanceQueue?.();
    if (queue?.ready === true && Array.isArray(queue.items)) {
      const items = queue.items.filter((item) => !patrolHandoffIds.has(item.sourceId ?? item.handoffId)
        && ['pending-assessment', 'proposal-review', 'proposal-written',
        'proposal-needs-recovery', 'assessment-stale', 'blocked', 'awaiting-review', 'maintenance-required'].includes(item.status));
      archiveMaintenance = { status: 'available', scannedCount: items.length, scopeLimit: 100, mayBeTruncated: queue.items.length >= 100, items: items.map((item) => ({
        sourceKind: item.sourceKind ?? 'checkpoint', sourceId: item.sourceId ?? item.handoffId ?? null, status: item.status,
      })) };
    }
  } catch { /* Archive queue is reported unavailable when its read path fails. */ }
  let modelRequests = null;
  try { modelRequests = getModelRequestStatus?.() ?? null; } catch { modelRequests = null; }
  const projectProgress = typeof store.listProjectProgress === 'function'
    ? store.listProjectProgress().map(projectProgressFact) : [];
  const snapshot = {
    kind: 'manual_read_only_patrol',
    source: 'workbench_host_persistent_state',
    generatedAt: new Date().toISOString(),
    counts: { handoffs: handoffs.length, open: open.length, failed: failed.length, pausedQueue: paused.length,
      parkedAwaitingGovernance: parked.length, unknownInterrupted: unknownInterrupted.length,
      pendingTargetAttribution: pendingTargets.length, pendingExecutionPermission: permissionRequests.length, activeSessions: activeSessions.length,
      archiveMaintenanceItemsScanned: archiveMaintenance.scannedCount },
    archiveMaintenance,
    runtime: { modelRequests: modelRequests ? { active: modelRequests.active, queued: modelRequests.queued, limit: modelRequests.limit,
      coverage: modelRequests.coverage, observations: (modelRequests.observations ?? []).slice(-5) } : null,
      modelExecutionDuration: null },
    items: [
      ...failed.map((item) => ({ type: 'failed_handoff', handoffId: item.id, goal: item.goal, status: item.status })),
      ...paused.map((item) => ({ type: 'queued_paused', handoffId: item.id, goal: item.goal,
        status: item.status, pauseReason: item.pauseReason })),
      ...parked.map((item) => ({ type: 'parked_waiting_governance', handoffId: item.id, goal: item.goal,
        status: item.status, parkVersion: item.parkVersion })),
      ...unknownInterrupted.map((item) => ({ type: 'unknown_interruption', handoffId: item.id, goal: item.goal,
        status: item.status })),
      ...pendingTargets.map((item) => ({ type: 'unassigned_target', targetId: item.id, goal: item.goal, status: item.status })),
      ...permissionRequests.map((item) => ({ type: 'pending_execution_permission', requestId: item.id, handoffId: item.handoffId, status: item.status })),
      ...activeSessions.map((item) => ({ type: 'active_session', employeeId: item.employeeId, taskId: item.taskId,
        sessionId: item.sessionId, requestId: item.requestId, status: item.status, sessionStatus: item.sessionStatus })),
    ],
    projectProgress,
    interpretation: '程序按当前持久状态汇总；未调用模型，不代表 CEO 的语义判断。',
  };
  const { generatedAt: _generatedAt, runtime: _runtime, management: _management, ...stable } = snapshot;
  const tableExists = (name) => Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const workflowIds = new Set();
  const workflowChildIds = new Set();
  const activePlanSteps = new Map();
  // Keep unreadable rows and JSON null in the existing invalid-workflow fingerprint.
  const workflows = tableExists('workbench_goal_workflows')
    ? store.db.prepare(`SELECT handoff_id AS handoffId,workflow_json AS workflowJson FROM workbench_goal_workflows
      WHERE CASE WHEN json_valid(workflow_json) THEN
        json_extract(workflow_json,'$.status')='active' OR json_type(workflow_json)='null'
        ELSE 1 END ORDER BY handoff_id`).all()
      .filter((row) => !patrolHandoffIds.has(row.handoffId)).flatMap((row) => {
        try {
          const plan = JSON.parse(row.workflowJson);
          if (plan.status !== 'active' || !Array.isArray(plan.steps)) return [];
          workflowIds.add(row.handoffId);
          activePlanSteps.set(row.handoffId, new Map(plan.steps.map((step) => [step.id, step])));
          return [{ handoffId: row.handoffId, status: plan.status, steps: plan.steps.map((step) => {
            if (typeof step.childHandoffId === 'string') workflowChildIds.add(step.childHandoffId);
            return { id: step.id,
              title: step.title, acceptance: step.acceptance, executionKind: step.executionKind ?? 'local_text',
              ...(step.requiredFiles ? { requiredFiles: step.requiredFiles } : {}),
              acceptanceItems: Array.isArray(step.acceptanceItems) ? step.acceptanceItems.map((item) => ({ id: item.id, criterion: item.criterion })) : [],
              assigneeId: step.assigneeId ?? null, reviewerAgentId: step.reviewerAgentId ?? null,
              status: step.status, attempt: step.attempt };
          }) }];
        } catch { return [{ handoffId: row.handoffId, invalid: true }]; }
      }) : [];
  const workflowScope = JSON.stringify([...workflowIds]);
  if (workflowIds.size && tableExists('workbench_goal_workflow_reviews')) {
    for (const row of store.db.prepare(`SELECT root_handoff_id AS rootHandoffId,step_id AS stepId,attempt,review_handoff_id AS handoffId
      FROM workbench_goal_workflow_reviews WHERE root_handoff_id IN (SELECT value FROM json_each(?))`).all(workflowScope)) {
      const step = activePlanSteps.get(row.rootHandoffId)?.get(row.stepId);
      if (step && step.attempt === row.attempt && step.status === 'submitted') workflowChildIds.add(row.handoffId);
    }
  }
  if (workflowIds.size && tableExists('workbench_goal_workflow_collections')) {
    for (const row of store.db.prepare(`SELECT root_handoff_id AS rootHandoffId,step_id AS stepId,attempt,task_handoff_id AS handoffId
      FROM workbench_goal_workflow_collections WHERE root_handoff_id IN (SELECT value FROM json_each(?))`).all(workflowScope)) {
      const step = activePlanSteps.get(row.rootHandoffId)?.get(row.stepId);
      if (step && step.attempt === row.attempt && ['accepted','submitted'].includes(step.status)) workflowChildIds.add(row.handoffId);
    }
  }
  const checkpoints = (workflowIds.size || workflowChildIds.size) && tableExists('workbench_context_governance')
    ? store.db.prepare(`SELECT handoff_id AS handoffId,version,checkpoint_json AS checkpointJson FROM workbench_context_governance
        WHERE handoff_id IN (SELECT value FROM json_each(?)) ORDER BY handoff_id`)
      .all(JSON.stringify([...workflowIds, ...workflowChildIds])).map((row) => {
        try {
          const checkpoint = JSON.parse(row.checkpointJson);
          return { handoffId: row.handoffId, version: row.version, stage: checkpoint.stage,
            blockers: checkpoint.blockers, nextStep: checkpoint.nextStep, archiveDisposition: checkpoint.archiveDisposition };
        } catch { return { handoffId: row.handoffId, version: row.version, invalid: true }; }
      }) : [];
  const decisions = workflowIds.size && tableExists('workbench_goal_workflow_decisions')
    ? store.db.prepare(`SELECT decision_id AS decisionId,root_handoff_id AS rootHandoffId,step_id AS stepId,version,status
        FROM workbench_goal_workflow_decisions
        WHERE root_handoff_id IN (SELECT value FROM json_each(?)) ORDER BY decision_id`).all(workflowScope) : [];
  const workflowFactsDigest = createHash('sha256').update(JSON.stringify({ workflows, checkpoints, decisions })).digest('hex');
  const fingerprint = createHash('sha256').update(JSON.stringify({ stable, workflowFactsDigest })).digest('hex');
  return { snapshot, fingerprint };
}

export function createCeoManualOperationsService(store, { getModelRequestStatus = () => null,
  getArchiveMaintenanceQueue = () => null } = {}) {
  if (!store?.db || typeof store.listPatrolHandoffFacts !== 'function' || typeof store.listPatrolExecutionPermissionFacts !== 'function') {
    throw new Error('ceo-manual-operations-store-required');
  }
  store.db.exec(SCHEMA);
  store.db.exec(HANDOFF_SCHEMA);
  const getPatrolHandoffIds = () => {
    const ids = new Set(store.db.prepare('SELECT handoff_id FROM workbench_ceo_manual_review_handoffs').all().map((row) => row.handoff_id));
    if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get()) {
      for (const row of store.db.prepare('SELECT handoff_id FROM workbench_ceo_controlled_occurrences WHERE handoff_id IS NOT NULL').all()) ids.add(row.handoff_id);
    }
    return ids;
  };
  const readSnapshot = (row, readHandoff = (handoffId) => store.getHandoff(handoffId)) => {
    if (!row) return null;
    const snapshot = JSON.parse(row.snapshot_json);
    const handoff = store.db.prepare('SELECT handoff_id FROM workbench_ceo_manual_review_handoffs WHERE patrol_id=?').get(snapshot.id);
    const analysis = handoff ? readHandoff(handoff.handoff_id) : null;
    return { ...snapshot, analysisHandoffId: handoff?.handoff_id ?? null, analysisHandoffStatus: analysis?.execution?.status ?? null };
  };
  const readLatest = (readHandoff) => readSnapshot(store.db.prepare('SELECT snapshot_json FROM workbench_ceo_manual_patrols ORDER BY created_at DESC,rowid DESC LIMIT 1').get(), readHandoff);
  function createReviewHandoff(patrolId) {
    const row = store.db.prepare('SELECT * FROM workbench_ceo_manual_patrols WHERE id=?').get(patrolId);
    if (!row) throw new Error('ceo-manual-patrol-not-found');
    const prior = store.db.prepare('SELECT handoff_id FROM workbench_ceo_manual_review_handoffs WHERE patrol_id=?').get(patrolId);
    if (prior) return store.getHandoff(prior.handoff_id);
    const adminCard = store.getCard('dsh-workbench-default-card-v1-workbench');
    if (!adminCard || adminCard.projectName !== 'AI一人公司' || !store.getEnabledAgentProfile(DEFAULT_CEO_AGENT_ID)) throw new Error('ceo-review-card-unavailable');
    const requestHex = createHash('sha256').update(`dsh-workbench:ceo-manual-review:v1:${patrolId}`).digest('hex').slice(0, 32);
    const requestId = `${requestHex.slice(0, 8)}-${requestHex.slice(8, 12)}-5${requestHex.slice(13, 16)}-8${requestHex.slice(17, 20)}-${requestHex.slice(20)}`;
    return store.createHandoff({ requestId, cardId: adminCard.id, agentId: DEFAULT_CEO_AGENT_ID,
      goal: `CEO 巡查快照分析。请使用 workbench_manage_goal_workflow 的 read-ceo-patrol 操作读取当前任务关联的持久快照，并标记风险、重复唤醒和待确认项；不得创建或启动任务、不得联网。` }, (handoff) => {
      const current = store.db.prepare('SELECT handoff_id FROM workbench_ceo_manual_review_handoffs WHERE patrol_id=?').get(patrolId);
      if (current) {
        if (current.handoff_id !== handoff.id) throw new Error('ceo-manual-review-handoff-conflict');
        return;
      }
      store.db.prepare('INSERT INTO workbench_ceo_manual_review_handoffs (patrol_id,handoff_id) VALUES (?,?)').run(patrolId, handoff.id);
    });
  }
  return {
    getLatest: readLatest,
    getBusinessFingerprint() { return summarize(store, getModelRequestStatus, getArchiveMaintenanceQueue, getPatrolHandoffIds).fingerprint; },
    runManualPatrol() {
      const { snapshot, fingerprint } = summarize(store, getModelRequestStatus, getArchiveMaintenanceQueue, getPatrolHandoffIds);
      const prior = store.db.prepare('SELECT snapshot_json FROM workbench_ceo_manual_patrols WHERE fingerprint=?').get(fingerprint);
      let saved;
      if (prior) saved = readSnapshot(prior);
      else {
        const id = randomUUID();
        store.db.prepare('INSERT INTO workbench_ceo_manual_patrols (id,fingerprint,snapshot_json,created_at) VALUES (?,?,?,?)')
          .run(id, fingerprint, JSON.stringify({ ...snapshot, id, fingerprint }), snapshot.generatedAt);
        saved = readSnapshot(store.db.prepare('SELECT snapshot_json FROM workbench_ceo_manual_patrols WHERE id=?').get(id));
      }
      createReviewHandoff(saved.id);
      return readSnapshot(store.db.prepare('SELECT snapshot_json FROM workbench_ceo_manual_patrols WHERE id=?').get(saved.id));
    },
    createReviewHandoff,
    getReviewHandoff(patrolId) {
      const row = store.db.prepare('SELECT handoff_id FROM workbench_ceo_manual_review_handoffs WHERE patrol_id=?').get(patrolId);
      return row ? store.getHandoff(row.handoff_id) : null;
    },
    readPatrolForHandoff(handoffId, { offset = 0, limit = 20 } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
        throw new Error('ceo-manual-patrol-page-invalid');
      }
      const handoff = store.getHandoff(handoffId);
      if (!handoff || handoff.agentId !== DEFAULT_CEO_AGENT_ID || handoff.snapshot?.agent?.id !== DEFAULT_CEO_AGENT_ID
        || !['pending', 'queued', 'queued_paused', 'starting', 'running'].includes(handoff.execution?.status)) throw new Error('ceo-manual-patrol-handoff-invalid');
      const relation = store.db.prepare('SELECT patrol_id AS patrolId FROM workbench_ceo_manual_review_handoffs WHERE handoff_id=?').get(handoffId);
      if (!relation) throw new Error('ceo-manual-patrol-handoff-unlinked');
      const row = store.db.prepare('SELECT snapshot_json FROM workbench_ceo_manual_patrols WHERE id=?').get(relation.patrolId);
      if (!row) throw new Error('ceo-manual-patrol-not-found');
      const snapshot = JSON.parse(row.snapshot_json);
      const items = snapshot.items;
      return { snapshotId: snapshot.id, fingerprint: snapshot.fingerprint, counts: snapshot.counts,
        archiveMaintenance: snapshot.archiveMaintenance, omittedItemCount: Math.max(0, items.length - offset - limit),
        offset, nextOffset: offset + limit < items.length ? offset + limit : null, items: items.slice(offset, offset + limit),
        projectProgress: (snapshot.projectProgress ?? []).slice(offset, offset + limit),
        omittedProjectProgressCount: Math.max(0, (snapshot.projectProgress ?? []).length - offset - limit),
        nextProjectProgressOffset: offset + limit < (snapshot.projectProgress ?? []).length ? offset + limit : null };
    },
  };
}
