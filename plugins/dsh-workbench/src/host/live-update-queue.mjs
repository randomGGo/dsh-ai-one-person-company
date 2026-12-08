import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LIVE_UPDATE_QUEUE_PROTOCOL, readLiveUpdateHold } from '../shared/live-update-hold.mjs';

const MAX_QUEUED_CHECKPOINTS = 100;
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const marker = id => `workbench-live-update:${id}`;
const hash = entries => createHash('sha256').update(JSON.stringify(entries)).digest('hex');
const hasStartEvidence = fields => fields.some(value => value !== null);

function queueRows(db, state, operationId) {
  const checkpoint = state === 'queued_paused';
  return db.prepare(`SELECT h.id,h.execution_status,h.execution_request_id,h.execution_session_id,h.execution_source_id,
      h.execution_prompt_intent_at,h.execution_prompt_intent_authorization_id,h.execution_prompt_intent_session_id,
      h.execution_prompt_intent_request_id,h.execution_started_at,h.execution_completed_at,h.execution_result_json,
      q.seq,q.requested_at,q.scope_binding_sha256,
      EXISTS(SELECT 1 FROM workbench_agent_session_records s WHERE s.task_id=h.id) AS has_prior_session
    FROM workbench_execution_queue q JOIN workbench_handoffs h ON h.id=q.handoff_id
    WHERE q.state=? ${checkpoint ? 'AND q.pause_reason=?' : ''} ORDER BY q.seq LIMIT ?`)
    .all(state, ...(checkpoint ? [marker(operationId)] : []), MAX_QUEUED_CHECKPOINTS + 1);
}

function capturePlan(rows) {
  if (!rows.length || rows.length > MAX_QUEUED_CHECKPOINTS || rows.some(row => row.execution_status !== 'pending'
    || !UUID.test(row.id) || !HEX.test(row.scope_binding_sha256 ?? '')
    || row.has_prior_session !== 0 || hasStartEvidence([row.execution_request_id, row.execution_session_id, row.execution_source_id,
      row.execution_prompt_intent_at, row.execution_prompt_intent_authorization_id, row.execution_prompt_intent_session_id,
      row.execution_prompt_intent_request_id, row.execution_started_at, row.execution_completed_at, row.execution_result_json]))) {
    throw new Error('live-update-queue-checkpoint-unavailable');
  }
  return { version: LIVE_UPDATE_QUEUE_PROTOCOL, count: rows.length,
    digest: hash(rows.map(row => [row.id, row.seq, row.requested_at, row.scope_binding_sha256])) };
}

function currentQueueGrant(store, row) {
  try {
    const task = store.getHandoff(row.id);
    if (!task?.cardId || task.snapshot?.purpose === 'query' || store.hasUndispatchedRetryReceipt(row.id)
      || store.getManagedSessionExecutionChoice(row.id)?.mode === 'reuse') return null;
    const proof = store.assertExecutionIsolation({ handoffId: row.id, phase: 'queue' });
    const native = proof?.mode === 'native-text-proof' && store.getNativeTextAuthorization(row.id);
    return native && native.grantHandoffId === row.id
      && proof.authorizationVerified === true && proof.authorizationId === native.authorizationId
      && native.modelRequests === 0 && !native.goalWorkflowStage
      && proof.allowDshFileTools !== true && proof.allowArchiveExcerpts !== true
      && !proof.managedSessionReuseDigest && !proof.managedSessionGovernedRecoveryDigest
      && proof.bindingDigest === row.scope_binding_sha256 ? native : null;
  } catch { return null; }
}

function samePlan(left, right) {
  return left?.version === LIVE_UPDATE_QUEUE_PROTOCOL && right?.version === LIVE_UPDATE_QUEUE_PROTOCOL
    && left.count === right.count && left.digest === right.digest;
}

function matchesCheckpoint(expected, rows) {
  try { return samePlan(expected, capturePlan(rows)); } catch { return false; }
}

function authorizeJournal(store, operationId, state, buildTime) {
  const stateDir = path.dirname(store.databasePath);
  const hold = readLiveUpdateHold(stateDir);
  if (state === 'resume' ? hold !== null : hold !== operationId) throw new Error('live-update-queue-checkpoint-hold-changed');
  const file = path.join(stateDir, 'safe-start', 'live-active.json');
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 32 * 1024) {
    throw new Error('live-update-queue-checkpoint-journal-invalid');
  }
  const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  const finishing = state === 'resume';
  if (journal.formatVersion !== 1 || journal.id !== operationId || journal.hostPid !== process.pid
    || (finishing ? journal.phase !== 'verified' || !['accepted','restored','cancelled'].includes(journal.outcome) : journal.phase !== 'holding')
    || (journal.outcome === 'accepted' ? journal.candidate?.buildTime : journal.previous?.buildTime) !== buildTime) {
    throw new Error('live-update-queue-checkpoint-journal-invalid');
  }
  return journal.queueCheckpoint;
}

export async function updateQueueCheckpoint({ store, operationId, state, buildTime, maintenance, resolveExecutionRoute }) {
  if (!UUID.test(operationId ?? '') || !['plan','park','resume'].includes(state)) throw new Error('live-update-queue-checkpoint-invalid');
  if (state !== 'resume' && (maintenance?.active !== true || maintenance.operationId !== operationId
    || maintenance.inFlightActions !== 0 || ['watches','operations','preparing','launching','activeCount']
      .some(key => maintenance.execution?.[key] !== 0))) throw new Error('live-update-queue-checkpoint-not-quiet');
  if (state === 'resume' && maintenance?.active !== false) throw new Error('live-update-queue-checkpoint-hold-changed');
  const expected = authorizeJournal(store, operationId, state, buildTime);
  const verifiedRoutes = new Map();
  if (state === 'resume' && typeof resolveExecutionRoute === 'function') {
    const checkpoints = queueRows(store.db, 'queued_paused', operationId);
    if (matchesCheckpoint(expected, checkpoints)) {
      for (const row of checkpoints) {
        const grant = currentQueueGrant(store, row);
        if (!grant) continue;
        try {
          const route = await resolveExecutionRoute(grant.employeeId, grant.modelSelection);
          if (route?.provider === grant.provider && route.model === grant.model) verifiedRoutes.set(row.id, grant.authorizationId);
        } catch { /* Leave a task paused if its approved route cannot be verified. */ }
      }
      if (!samePlan(expected, authorizeJournal(store, operationId, state, buildTime))) {
        throw new Error('live-update-queue-checkpoint-changed');
      }
    }
  }
  return store.transaction(() => {
    const { db } = store;
    if (state === 'resume') {
      const checkpoints = queueRows(db, 'queued_paused', operationId);
      if (!checkpoints.length) return { status: 'settled', resumed: 0, needsReview: 0 };
      // A user or another process may have changed the preserved queue between releases.
      // Never authorize a subset of a different checkpoint.
      if (!matchesCheckpoint(expected, checkpoints)) {
        db.prepare("UPDATE workbench_execution_queue SET pause_reason=? WHERE state='queued_paused' AND pause_reason=?")
          .run('升级后队列身份需重新核对；在原任务继续', marker(operationId));
        return { status: 'settled', resumed: 0, needsReview: checkpoints.length };
      }
      const resume = db.prepare(`UPDATE workbench_execution_queue SET state=?,pause_reason=?
        WHERE handoff_id=? AND seq=? AND state='queued_paused' AND pause_reason=? AND scope_binding_sha256=?`);
      let resumed = 0;
      for (const row of checkpoints) {
        const grant = currentQueueGrant(store, row);
        const verified = grant && verifiedRoutes.get(row.id) === grant.authorizationId;
        const reason = verified ? null : grant
          ? '升级后原模型线路不可用或已变化；请在原任务核对模型和授权'
          : '升级后原授权需重新核对；在原任务继续';
        const result = resume.run(verified ? 'queued' : 'queued_paused', reason,
          row.id, row.seq, marker(operationId), row.scope_binding_sha256);
        if (Number(result.changes) !== 1) throw new Error('live-update-queue-checkpoint-changed');
        if (verified) resumed++;
      }
      return { status: 'settled', resumed, needsReview: checkpoints.length - resumed };
    }
    const rows = queueRows(db, 'queued', operationId);
    const plan = capturePlan(rows);
    if (rows.some(row => !currentQueueGrant(store, row))) throw new Error('live-update-queue-checkpoint-unavailable');
    if (state === 'plan') return plan;
    if (!samePlan(expected, plan)) throw new Error('live-update-queue-checkpoint-changed');
    const pause = db.prepare(`UPDATE workbench_execution_queue SET state='queued_paused',pause_reason=?
      WHERE handoff_id=? AND seq=? AND state='queued' AND scope_binding_sha256=?`);
    for (const row of rows) {
      if (Number(pause.run(marker(operationId), row.id, row.seq, row.scope_binding_sha256).changes) !== 1) {
        throw new Error('live-update-queue-checkpoint-changed');
      }
    }
    return plan;
  });
}
