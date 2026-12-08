import { liveRotationReviewMarker, liveRotationMarker } from '../shared/live-update-hold.mjs';
import { rotationPacketDigest } from './context-governance.mjs';
import { createHash } from 'node:crypto';

const hex = /^[a-f0-9]{64}$/;

export function liveRotationGrant(store, handoff) {
  if (!handoff?.cardId || handoff.snapshot?.purpose === 'query' || handoff.snapshot?.archiveRecovery
    || handoff.snapshot?.ceoPlanScope || handoff.snapshot?.ceoStaffingScope
    || !['running', 'interrupted'].includes(handoff.execution.status) || handoff.execution.result !== null
    || handoff.execution.osRunnerBound || !handoff.execution.promptIntentAt
    || handoff.execution.promptIntentSessionId !== handoff.execution.sessionId
    || handoff.execution.promptIntentRequestId !== handoff.execution.requestId) return null;
  const grant = store.getNativeTextAuthorization(handoff.id);
  const choice = store.getManagedSessionExecutionChoice(handoff.id);
  if (!grant || grant.grantHandoffId !== handoff.id || grant.authorizationId !== handoff.execution.promptIntentAuthorizationId
    || grant.allowArchiveExcerpts || grant.allowDshFileTools || grant.goalWorkflowStage
    || grant.targetAttributionScope || grant.targetAttributionScopeDigest
    || !(grant.modelRequests > 0) || choice?.mode === 'reuse' || choice?.nativeSessionSettings || choice?.nativeSessionSettingsInvalid
    || (choice && choice.nativeAuthorizationId !== grant.authorizationId)
    || !store.getNativeTextAuthorizationPreflight(handoff.id).current) return null;
  if (store.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=? OR root_handoff_id=?').get(handoff.id, handoff.id)
    || store.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?').get(handoff.id)) return null;
  return grant;
}

export function parkedLiveRotationIds(store, operationId) {
  return store.db.prepare(`SELECT handoff_id AS id FROM workbench_execution_queue
    WHERE state='claimed' AND pause_reason=? ORDER BY seq LIMIT 101`).all(liveRotationMarker(operationId)).map((row) => row.id);
}

export function leaveLiveRotationForReview(store, handoffId, operationId, reason) {
  return store.transaction(() => {
    const task = store.getHandoff(handoffId);
    if (task?.execution.status !== 'interrupted') return false;
    const marked = store.db.prepare(`UPDATE workbench_execution_queue SET pause_reason=?
      WHERE handoff_id=? AND state='claimed' AND pause_reason=?`).run(liveRotationReviewMarker(operationId), handoffId, liveRotationMarker(operationId));
    if (Number(marked.changes) !== 1) return false;
    store.failHandoffExecution(handoffId, reason, 'interrupted', null,
      { sessionId: task.execution.sessionId, requestId: task.execution.requestId });
    return true;
  });
}

export function inspectLiveRotation(store, handoffId, operationId) {
  const row = store.db.prepare(`SELECT seq,scope_binding_sha256 AS scope FROM workbench_execution_queue
    WHERE handoff_id=? AND state='claimed' AND pause_reason=?`).get(handoffId, liveRotationMarker(operationId));
  if (!row || !hex.test(row.scope ?? '')) return null;
  const task = store.getHandoff(handoffId);
  const park = store.getExecutionSlotPark(handoffId);
  const grant = liveRotationGrant(store, task);
  if (!grant || park?.status !== 'parked' || !Number.isSafeInteger(park.terminalSeq)
    || park.terminalSeq < 0 || !park.terminalTurn || park.sessionId !== task.execution.sessionId
    || park.requestId !== task.execution.requestId) return null;
  const intents = store.getAgentSessionSwitchRequests({ taskId: handoffId }).filter((intent) =>
    intent.fromSessionId === park.sessionId && ['requested', 'ready', 'blocked', 'draining'].includes(intent.status));
  const intent = intents[0];
  const packet = intent?.resumePacket;
  const binding = store.getAgentSessionState({ employeeId: task.agentId, taskId: handoffId }).find((entry) => entry.isCurrent);
  const checkpoint = store.db.prepare('SELECT version FROM workbench_context_governance WHERE handoff_id=?').get(handoffId);
  if (intents.length !== 1 || intent.status !== 'ready' || intent.targetSessionId || intent.targetRequestId
    || intent.employeeId !== task.agentId || binding?.bindingVersion !== intent.expectedBindingVersion || binding.sessionId !== park.sessionId
    || !packet || packet.status !== 'ready' || packet.handoffId !== handoffId || packet.checkpointVersion !== checkpoint?.version
    || !['running', 'interrupted'].includes(packet.executionBinding?.status) || packet.executionBinding.resultDigest !== null
    || packet.executionBinding.sessionId !== park.sessionId || packet.executionBinding.requestId !== park.requestId
    || rotationPacketDigest(packet) !== packet.summaryDigest) return null;

  const packetDigest = rotationPacketDigest({ ...packet, executionBinding: { ...packet.executionBinding, status: 'running' } });
  const digest = createHash('sha256').update(JSON.stringify([
    handoffId, row.seq, row.scope, task.agentId, park.version, park.sessionId, park.requestId, park.terminalSeq, park.terminalTurn,
    intent.intentId, intent.expectedBindingVersion, packetDigest, grant.authorizationId, grant.modelRequests, grant.maxModelRequests,
    grant.expiresAt, grant.modelRouteDigest,
  ])).digest('hex');
  return { handoffId, digest, park, grant };
}
