import { createHash } from 'node:crypto';
import { WORKFLOW_EXECUTION_KINDS } from './goal-workflow.mjs';

const AUTHORIZATION_TABLE = `CREATE TABLE IF NOT EXISTS preview_workflow_execution_authorizations (
  handoff_id TEXT PRIMARY KEY,
  parent_handoff_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  execution_kind TEXT NOT NULL,
  authorization_ref TEXT NOT NULL UNIQUE,
  snapshot_hash TEXT NOT NULL,
  reviewed_text_digest TEXT NOT NULL,
  model_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT`;

const hashValue = (value) => createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').digest('hex');

export function createWorkflowExecutionAuthorizer({ store, getGoalWorkflow } = {}) {
  if (!store?.db || typeof getGoalWorkflow !== 'function') throw new Error('workflow-execution-authorization-dependencies-invalid');
  store.db.exec(AUTHORIZATION_TABLE);
  return function authorizeWorkflowExecution(input) {
    const { handoffId, phase, authorizationRef, snapshotHash, reviewedText, modelId, action } = input ?? {};
    if (typeof handoffId !== 'string' || typeof authorizationRef !== 'string' || !authorizationRef
      || typeof snapshotHash !== 'string' || typeof reviewedText !== 'string' || typeof modelId !== 'string'
      || !WORKFLOW_EXECUTION_KINDS.includes(action)) throw new Error('workflow-execution-authorization-invalid');
    const attempt = getGoalWorkflow()?.getCurrentDispatchedAttempt(handoffId);
    if (!attempt) throw new Error('workflow-execution-attempt-not-current');
    if (attempt.executionKind !== 'local_text') throw new Error(`workflow-execution-held:${attempt.executionKind}`);
    if (attempt.executionKind !== action) throw new Error('workflow-execution-attempt-not-current');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || snapshotHash !== hashValue(handoff.snapshot) || reviewedText !== handoff.goal) {
      throw new Error('workflow-execution-reviewed-binding-changed');
    }
    if (phase === 'start' && (handoff.execution.status !== 'pending' || handoff.execution.queue
      || handoff.execution.sessionId || handoff.execution.requestId)) throw new Error('workflow-execution-start-not-pending');
    const phaseStatuses = {
      queue: ['pending', 'starting', 'queued', 'queued_paused'],
      claim: ['pending', 'starting', 'queued', 'running'],
      create: ['starting', 'running'],
      prompt: ['starting', 'running'],
    };
    if (phase !== 'start' && !phaseStatuses[phase]?.includes(handoff.execution.status)) throw new Error('workflow-execution-not-active');
    const textDigest = hashValue(reviewedText);
    const modelDigest = hashValue(modelId);
    const now = new Date().toISOString();
    if (phase === 'start') {
      const expiresAt = Date.now() + 5 * 60_000;
      const prior = store.db.prepare('SELECT status FROM preview_workflow_execution_authorizations WHERE handoff_id=?').get(handoffId);
      if (prior?.status === 'consumed') throw new Error('workflow-execution-authorization-already-consumed');
      store.db.prepare(`INSERT INTO preview_workflow_execution_authorizations
        (handoff_id,parent_handoff_id,step_id,attempt,execution_kind,authorization_ref,snapshot_hash,reviewed_text_digest,model_digest,expires_at,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'authorized',?,?)
        ON CONFLICT(handoff_id) DO UPDATE SET parent_handoff_id=excluded.parent_handoff_id,step_id=excluded.step_id,
          attempt=excluded.attempt,execution_kind=excluded.execution_kind,authorization_ref=excluded.authorization_ref,
          snapshot_hash=excluded.snapshot_hash,reviewed_text_digest=excluded.reviewed_text_digest,model_digest=excluded.model_digest,
          expires_at=excluded.expires_at,status='authorized',created_at=excluded.created_at,updated_at=excluded.updated_at`)
        .run(handoffId, attempt.parentHandoffId, attempt.stepId, attempt.attempt, action, authorizationRef,
          snapshotHash, textDigest, modelDigest, expiresAt, now, now);
      return authorizationRef;
    }
    const approval = store.db.prepare('SELECT * FROM preview_workflow_execution_authorizations WHERE handoff_id=?').get(handoffId);
    if (!approval || approval.status !== 'authorized' || approval.expires_at <= Date.now()
      || approval.parent_handoff_id !== attempt.parentHandoffId || approval.step_id !== attempt.stepId
      || approval.attempt !== attempt.attempt || approval.execution_kind !== action
      || approval.authorization_ref !== authorizationRef || approval.snapshot_hash !== snapshotHash
      || approval.reviewed_text_digest !== textDigest || approval.model_digest !== modelDigest) {
      throw new Error('workflow-execution-authorization-stale');
    }
    if (phase === 'prompt') {
      const consumed = store.db.prepare(`UPDATE preview_workflow_execution_authorizations SET status='consumed',updated_at=?
        WHERE handoff_id=? AND authorization_ref=? AND status='authorized' AND expires_at>?`)
        .run(now, handoffId, authorizationRef, Date.now());
      if (consumed.changes !== 1) throw new Error('workflow-execution-authorization-stale');
    }
    return true;
  };
}
