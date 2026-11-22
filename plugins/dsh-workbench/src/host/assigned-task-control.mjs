import { createHash, randomUUID } from 'node:crypto';

const CONTROL_DDL = `
  CREATE TABLE IF NOT EXISTS workbench_assigned_task_controls (
    control_id TEXT PRIMARY KEY,
    parent_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    child_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    step_id TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK(attempt > 0),
    scope_json TEXT NOT NULL,
    scope_digest TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('authorized','queued','running','completed','failed','cancelled','outcome_unknown','revoked')),
    consumed_session_id TEXT,
    consumed_request_id TEXT,
    consumed_choice_json TEXT,
    consumed_choice_digest TEXT,
    result_digest TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_assigned_task_controls_parent
    ON workbench_assigned_task_controls(parent_handoff_id,status,created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_assigned_task_controls_active_child
    ON workbench_assigned_task_controls(parent_handoff_id,child_handoff_id,step_id,attempt)
    WHERE status IN ('authorized','queued','running','outcome_unknown');
`;

const sha256 = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

export function createAssignedTaskControlService({ store, goalWorkflow, isOwnerAction = () => false, now = Date.now,
  queueSelectedHandoff, recordGoalWorkflowResult } = {}) {
  if (!store?.getHandoff || !store?.db || typeof goalWorkflow?.get !== 'function'
    || typeof isOwnerAction !== 'function' || typeof now !== 'function'
    || typeof queueSelectedHandoff !== 'function' || typeof recordGoalWorkflowResult !== 'function') {
    throw new Error('assigned-task-control-dependencies-invalid');
  }
  store.db.exec(CONTROL_DDL);

  function owner() { if (isOwnerAction() !== true) throw new Error('assigned-task-control-owner-required'); }
  function handoff(id) { return typeof id === 'string' ? store.getHandoff(id) : null; }
  function nativeGrant(id) { return store.getNativeTextAuthorization(id); }
  function activeGrant(grant, { child = false } = {}) {
    return Boolean(grant && (child ? grant.status === 'active' : ['active', 'exhausted'].includes(grant.status))
      && !grant.revokedAt && Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > now());
  }

  function selectedChoice(child, { allowUnselected = false } = {}) {
    const choice = store.getManagedSessionExecutionChoice?.(child.id);
    if (!choice && allowUnselected) return null;
    if (!choice || !['new', 'reuse'].includes(choice.mode) || choice.employeeId !== child.agentId
      || choice.nativeAuthorizationId !== nativeGrant(child.id)?.authorizationId) {
      throw new Error('assigned-task-session-choice-required');
    }
    const reuse = store.getManagedSessionReuseForHandoff?.(child.id) ?? null;
    if (choice.mode === 'new') {
      if (reuse && !['revoked', 'cancelled', 'failed'].includes(reuse.status)) throw new Error('assigned-task-session-choice-conflict');
      return { selection: choice, mode: 'new', assignmentId: null, historyGrantId: null,
        historyBoundaryDigest: null, historyGrantExpiresAt: null };
    }
    if (!reuse || reuse.status !== 'reserved' || reuse.assignmentId !== choice.assignmentId
      || reuse.targetNativeAuthorizationId !== choice.nativeAuthorizationId || reuse.grantRevokedAt
      || !Number.isSafeInteger(reuse.grantExpiresAt) || reuse.grantExpiresAt <= now()) {
      throw new Error('assigned-task-history-reuse-unavailable');
    }
    return { selection: choice, mode: 'reuse', assignmentId: reuse.assignmentId, historyGrantId: reuse.grantId,
      historyBoundaryDigest: sha256(reuse.historyBoundary), historyGrantExpiresAt: reuse.grantExpiresAt };
  }

  function currentScope({ parentHandoffId, childHandoffId, expiresAt, allowParentInactive = false, clipToNativeExpiry = false } = {}) {
    const parent = handoff(parentHandoffId);
    const child = handoff(childHandoffId);
    if (!parent || !child || parent.snapshot?.purpose === 'query' || child.snapshot?.purpose === 'query'
      || parent.snapshot?.temporaryAssignment || child.snapshot?.temporaryAssignment) {
      throw new Error('assigned-task-handoff-scope-invalid');
    }
    if ((!allowParentInactive && !['starting', 'running'].includes(parent.execution.status))
      || (allowParentInactive && !['pending', 'starting', 'running'].includes(parent.execution.status))) {
      throw new Error('assigned-task-parent-not-live');
    }
    const parentNative = nativeGrant(parent.id);
    const childNative = nativeGrant(child.id);
    if (!activeGrant(parentNative) || !activeGrant(childNative, { child: true })) {
      throw new Error('assigned-task-native-authorization-invalid');
    }
    const parentProject = parent.snapshot?.card?.projectName ?? null;
    const childProject = child.snapshot?.card?.projectName ?? null;
    const parentCardId = parent.snapshot?.card?.id;
    const childCardId = child.snapshot?.card?.id;
    const liveCard = parentCardId && store.db.prepare(`SELECT id,project_name AS projectName,
      responsible_agent_id AS responsibleAgentId,deleted_at AS deletedAt FROM workbench_cards WHERE id=?`).get(parentCardId);
    if (parentProject !== childProject || parentCardId !== childCardId
      || !liveCard || liveCard.deletedAt || liveCard.projectName !== parentProject
      || liveCard.responsibleAgentId !== parent.snapshot?.card?.responsibleAgentId || parent.agentId !== child.agentId
      || parent.snapshot.agent?.id !== parent.agentId || child.snapshot.agent?.id !== child.agentId) {
      throw new Error('assigned-task-project-or-employee-mismatch');
    }
    if (child.execution.status !== 'pending' || child.execution.queue) throw new Error('assigned-task-child-already-started');
    const workflow = goalWorkflow.get(parent.id);
    const matches = (workflow?.steps ?? []).filter((step) => step.status === 'dispatched'
      && step.childHandoffId === child.id && step.assigneeId === parent.agentId
      && Number.isSafeInteger(step.attempt) && step.attempt > 0
      && step.attempts?.at(-1)?.attempt === step.attempt && step.attempts.at(-1)?.childHandoffId === child.id);
    if (workflow?.status !== 'active' || matches.length !== 1) throw new Error('assigned-task-direct-workflow-child-required');
    const step = matches[0];
    const requestedExpiry = expiresAt;
    const effectiveExpiry = clipToNativeExpiry
      ? Math.min(requestedExpiry, parentNative.expiresAt, childNative.expiresAt) : requestedExpiry;
    if (!Number.isSafeInteger(requestedExpiry) || requestedExpiry <= now() || effectiveExpiry <= now()
      || !clipToNativeExpiry && (requestedExpiry > parentNative.expiresAt || requestedExpiry > childNative.expiresAt)) {
      throw new Error('assigned-task-control-expiry-invalid');
    }
    return {
      version: 1,
      parentHandoffId: parent.id,
      parentEmployeeId: parent.agentId,
      parentSnapshotDigest: sha256(parent.snapshot),
      parentNativeAuthorizationId: parentNative.authorizationId,
      parentNativeExpiresAt: parentNative.expiresAt,
      parentRoute: { provider: parentNative.provider, model: parentNative.model, modelSelection: parentNative.modelSelection },
      childHandoffId: child.id,
      childEmployeeId: child.agentId,
      childProjectName: childProject,
      childSnapshotDigest: sha256(child.snapshot),
      childNativeAuthorizationId: childNative.authorizationId,
      childNativeExpiresAt: childNative.expiresAt,
      childRoute: { provider: childNative.provider, model: childNative.model, modelSelection: childNative.modelSelection },
      stepId: step.id,
      attempt: step.attempt,
      selectionPolicy: 'target-current-owner-authorized-choice',
      expiresAt: effectiveExpiry,
      maxStarts: 1,
    };
  }

  function preview(input) {
    owner();
    const scope = currentScope({ ...input, allowParentInactive: true, clipToNativeExpiry: true });
    const child = handoff(scope.childHandoffId);
    const choice = selectedChoice(child, { allowUnselected: true });
    return { parentHandoffId: scope.parentHandoffId, childHandoffId: scope.childHandoffId,
      parentEmployeeId: scope.parentEmployeeId, projectName: scope.childProjectName,
      stepId: scope.stepId, attempt: scope.attempt, choice: choice?.mode ?? null,
      historyGrantId: choice?.historyGrantId ?? null, expiresAt: scope.expiresAt, maxStarts: 1,
      parentNativeAuthorizationId: scope.parentNativeAuthorizationId,
      childNativeAuthorizationId: scope.childNativeAuthorizationId, previewDigest: sha256(scope) };
  }

  function issue(input) {
    owner();
    const expectedPreviewDigest = input?.expectedPreviewDigest;
    if (typeof expectedPreviewDigest !== 'string') throw new Error('assigned-task-control-preview-required');
    return store.transaction(() => {
      const scope = currentScope({ ...input, allowParentInactive: true });
      if (sha256(scope) !== expectedPreviewDigest) throw new Error('assigned-task-control-preview-stale');
      const controlId = randomUUID();
      const timestamp = now();
      store.db.prepare(`INSERT INTO workbench_assigned_task_controls
        (control_id,parent_handoff_id,child_handoff_id,step_id,attempt,scope_json,scope_digest,expires_at,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?, 'authorized',?,?)`).run(controlId, scope.parentHandoffId, scope.childHandoffId,
        scope.stepId, scope.attempt, JSON.stringify(scope), expectedPreviewDigest, scope.expiresAt, timestamp, timestamp);
      return { controlId, status: 'authorized', expiresAt: scope.expiresAt, maxStarts: 1,
        parentHandoffId: scope.parentHandoffId, childHandoffId: scope.childHandoffId,
        stepId: scope.stepId, attempt: scope.attempt };
    });
  }

  function readControl(controlId) {
    if (typeof controlId !== 'string') return null;
    const row = store.db.prepare('SELECT * FROM workbench_assigned_task_controls WHERE control_id=?').get(controlId);
    return row ? { controlId: row.control_id, parentHandoffId: row.parent_handoff_id,
      childHandoffId: row.child_handoff_id, stepId: row.step_id, attempt: row.attempt,
      scope: JSON.parse(row.scope_json), scopeDigest: row.scope_digest, expiresAt: row.expires_at,
      status: row.status, consumedSessionId: row.consumed_session_id,
      consumedRequestId: row.consumed_request_id,
      consumedChoice: row.consumed_choice_json ? JSON.parse(row.consumed_choice_json) : null,
      consumedChoiceDigest: row.consumed_choice_digest, resultDigest: row.result_digest } : null;
  }

  function listForAgent({ parentHandoffId, employeeId } = {}) {
    const rows = store.db.prepare(`SELECT control_id FROM workbench_assigned_task_controls
      WHERE parent_handoff_id=? AND status='authorized' AND expires_at>? ORDER BY created_at`).all(parentHandoffId, now());
    return rows.flatMap(({ control_id: controlId }) => {
      const row = readControl(controlId);
      try {
        const scope = currentScope({
          parentHandoffId: row.parentHandoffId, childHandoffId: row.childHandoffId,
          expiresAt: row.expiresAt, allowParentInactive: false,
        });
        const child = handoff(row.childHandoffId);
        const choice = selectedChoice(child, { allowUnselected: true });
        if (row.scope.parentEmployeeId !== employeeId || sha256(scope) !== row.scopeDigest) return [];
        return [{ controlId, childHandoffId: row.childHandoffId, stepId: row.stepId,
          attempt: row.attempt, choice: choice?.mode ?? null, expiresAt: row.expiresAt }];
      } catch { return []; }
    });
  }

  function listForOwner({ parentHandoffId } = {}) {
    owner();
    if (typeof parentHandoffId !== 'string' || !parentHandoffId.trim()) throw new Error('assigned-task-control-parent-required');
    return store.db.prepare(`SELECT control_id FROM workbench_assigned_task_controls
      WHERE parent_handoff_id=? ORDER BY created_at DESC,control_id`).all(parentHandoffId)
      .map(({ control_id: controlId }) => readControl(controlId))
      .filter(Boolean)
      .map((row) => ({ controlId: row.controlId, childHandoffId: row.childHandoffId, stepId: row.stepId,
        attempt: row.attempt, expiresAt: row.expiresAt, status: row.status,
        consumedSessionId: row.consumedSessionId, consumedRequestId: row.consumedRequestId }));
  }

  function consumeForQueueTransaction({ controlId, parentHandoffId, employeeId, parentSessionId, parentRequestId } = {}) {
    const row = readControl(controlId);
    if (!row || row.status !== 'authorized' || row.expiresAt <= now()
      || row.parentHandoffId !== parentHandoffId || row.scope.parentEmployeeId !== employeeId) {
      throw new Error('assigned-task-control-not-current');
    }
    const scope = currentScope({ parentHandoffId: row.parentHandoffId, childHandoffId: row.childHandoffId,
      expiresAt: row.expiresAt, allowParentInactive: false });
    const choice = selectedChoice(handoff(row.childHandoffId));
    if (choice.mode === 'reuse' && row.expiresAt > choice.historyGrantExpiresAt) {
      throw new Error('assigned-task-control-expiry-invalid');
    }
    if (sha256(scope) !== row.scopeDigest) throw new Error('assigned-task-control-scope-stale');
    const parent = handoff(parentHandoffId);
    const promptWindow = parent?.execution.status === 'starting' && parent.execution.promptIntentAt
      && parent.execution.promptIntentAuthorizationId === scope.parentNativeAuthorizationId
      && parent.execution.promptIntentSessionId === parentSessionId
      && parent.execution.promptIntentRequestId === parentRequestId;
    if (!parent || parent.agentId !== employeeId || parent.execution.sessionId !== parentSessionId
      || parent.execution.requestId !== parentRequestId || !(parent.execution.status === 'running' || promptWindow)) {
      throw new Error('assigned-task-control-parent-request-stale');
    }
    const choiceDigest = sha256(choice);
    const changed = store.db.prepare(`UPDATE workbench_assigned_task_controls
      SET status='queued',consumed_choice_json=?,consumed_choice_digest=?,consumed_session_id=?,consumed_request_id=?,updated_at=?
      WHERE control_id=? AND status='authorized' AND expires_at>?`)
      .run(JSON.stringify(choice), choiceDigest, parentSessionId, parentRequestId, now(), controlId, now());
    if (Number(changed.changes) !== 1) throw new Error('assigned-task-control-already-consumed');
    return { controlId, handoffId: row.childHandoffId, parentHandoffId,
      stepId: row.stepId, attempt: row.attempt, choice, choiceDigest,
      childNativeAuthorizationId: row.scope.childNativeAuthorizationId };
  }

  async function startForAgent({ controlId, parentHandoffId, employeeId, parentSessionId, parentRequestId } = {}) {
    const row = readControl(controlId);
    if (!row || row.status !== 'authorized') throw new Error('assigned-task-control-not-startable');
    const scope = currentScope({ parentHandoffId, childHandoffId: row.childHandoffId,
      expiresAt: row.expiresAt, allowParentInactive: false });
    selectedChoice(handoff(row.childHandoffId));
    if (row.scope.parentEmployeeId !== employeeId || sha256(scope) !== row.scopeDigest) {
      throw new Error('assigned-task-control-scope-stale');
    }
    const result = await queueSelectedHandoff({ handoffId: row.childHandoffId, controlId,
      consumeForQueue: () => consumeForQueueTransaction({ controlId, parentHandoffId, employeeId, parentSessionId, parentRequestId }) });
    const after = readControl(controlId);
    if (after?.status !== 'queued' || result?.handoffId !== row.childHandoffId
      || !['queued', 'starting', 'running'].includes(result?.status)) {
      throw new Error('assigned-task-host-queue-not-confirmed');
    }
    return { controlId, handoffId: row.childHandoffId, status: result.status, queued: true };
  }

  function revoke({ controlId } = {}) {
    owner();
    return store.transaction(() => {
      const changed = store.db.prepare(`UPDATE workbench_assigned_task_controls SET status='revoked',updated_at=?
        WHERE control_id=? AND status='authorized'`).run(now(), controlId);
      return { revoked: Number(changed.changes) === 1 };
    });
  }

  async function captureCompletedHandoff(childHandoffId) {
    const row = store.db.prepare(`SELECT control_id FROM workbench_assigned_task_controls
      WHERE child_handoff_id=? AND status IN ('queued','running','completed','outcome_unknown')
      ORDER BY created_at DESC LIMIT 1`).get(childHandoffId);
    if (!row) return { captured: false, status: 'uncontrolled' };
    const control = readControl(row.control_id);
    const child = handoff(childHandoffId);
    if (!control || !child) throw new Error('assigned-task-result-handoff-missing');
    if (control.status === 'completed') {
      const repeated = store.getHandoff(childHandoffId);
      if (repeated?.execution?.status !== 'completed' || !repeated.execution.result
        || sha256(repeated.execution.result) !== control.resultDigest) throw new Error('assigned-task-result-receipt-stale');
      return { captured: true, status: 'completed', controlId: control.controlId,
        handoffId: childHandoffId, consumedChoice: control.consumedChoice,
        consumedChoiceDigest: control.consumedChoiceDigest,
        result: repeated.execution.result, resultDigest: control.resultDigest };
    }
    if (!['queued','running','outcome_unknown'].includes(control.status)) throw new Error('assigned-task-result-control-not-current');
    if (!control.consumedChoice || sha256(control.consumedChoice) !== control.consumedChoiceDigest
      || sha256(child.snapshot) !== control.scope.childSnapshotDigest || child.id !== control.childHandoffId
      || child.agentId !== control.scope.childEmployeeId || child.snapshot?.card?.projectName !== control.scope.childProjectName) {
      throw new Error('assigned-task-result-snapshot-stale');
    }
    const workflow = goalWorkflow.get(control.parentHandoffId);
    const step = workflow?.steps?.find((item) => item.id === control.stepId);
    const attempt = step?.attempts?.at(-1);
    if (!workflow || workflow.status !== 'active' || !step || step.attempt !== control.attempt
      || step.childHandoffId !== child.id || attempt?.attempt !== control.attempt || attempt?.childHandoffId !== child.id) {
      throw new Error('assigned-task-result-workflow-binding-stale');
    }
    const status = child.execution.status;
    if (status === 'interrupted') {
      store.db.prepare(`UPDATE workbench_assigned_task_controls SET status='outcome_unknown',updated_at=?
        WHERE control_id=? AND status IN ('queued','running')`).run(now(), control.controlId);
      return { captured: false, status: 'outcome_unknown', controlId: control.controlId, handoffId: child.id };
    }
    if (status === 'cancelled' || status === 'failed') {
      store.db.prepare(`UPDATE workbench_assigned_task_controls SET status=?,updated_at=?
        WHERE control_id=? AND status IN ('queued','running','outcome_unknown')`).run(status, now(), control.controlId);
      return { captured: false, status, controlId: control.controlId, handoffId: child.id };
    }
    if (status !== 'completed' || !child.execution.result || !child.execution.sessionId || !child.execution.requestId
      || child.execution.queue?.state && child.execution.queue.state !== 'done') {
      if (['starting','running'].includes(status)) {
        store.db.prepare(`UPDATE workbench_assigned_task_controls SET status='running',updated_at=?
          WHERE control_id=? AND status IN ('queued','running')`).run(now(), control.controlId);
        return { captured: false, status: 'running', controlId: control.controlId, handoffId: child.id };
      }
      if (['queued','pending'].includes(status)) return { captured: false, status, controlId: control.controlId, handoffId: child.id };
      throw new Error('assigned-task-result-not-completed');
    }
    const resultDigest = sha256(child.execution.result);
    const evidence = { controlId: control.controlId, parentHandoffId: control.parentHandoffId,
      childHandoffId: child.id, stepId: control.stepId, attempt: control.attempt,
      childRequestId: child.execution.requestId, childSessionId: child.execution.sessionId,
      consumedChoice: control.consumedChoice, consumedChoiceDigest: control.consumedChoiceDigest,
      snapshotDigest: control.scope.childSnapshotDigest, result: child.execution.result, resultDigest,
      submittedBy: { source: 'assigned-task-control', controlId: control.controlId } };
    await recordGoalWorkflowResult(evidence);
    store.db.prepare(`UPDATE workbench_assigned_task_controls SET status='completed',result_digest=?,updated_at=?
      WHERE control_id=? AND status IN ('queued','running','outcome_unknown')`)
      .run(resultDigest, now(), control.controlId);
    return { captured: true, status: 'completed', controlId: control.controlId,
      handoffId: child.id, consumedChoice: control.consumedChoice,
      consumedChoiceDigest: control.consumedChoiceDigest,
      result: child.execution.result, resultDigest };
  }

  return Object.freeze({ preview, issue, revoke, readControl, listForAgent, listForOwner,
    consumeForQueueTransaction, startForAgent, captureCompletedHandoff });
}
