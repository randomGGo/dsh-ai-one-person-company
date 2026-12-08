import { createHash, randomUUID } from 'node:crypto';
import { managedSessionHistoryBoundary } from './managed-session-history-projection.mjs';

const sha256 = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

export function createManagedSessionChoiceService({ store, agentRegistry, getHistoryState, nativeSessionSettings = null,
  inspectManualFileSession = null, isOwnerAction = () => false } = {}) {
  if (!store?.getHandoff || !store?.db || typeof agentRegistry?.get !== 'function' || typeof getHistoryState !== 'function') {
    throw new Error('managed-session-choice-dependencies-invalid');
  }

  function owner() { if (isOwnerAction() !== true) throw new Error('managed-session-choice-owner-required'); }
  function assertManualFileSession(handoffId, settings = null) {
    const issue = inspectManualFileSession?.(handoffId, settings)?.issue;
    if (issue) throw new Error(issue);
  }
  function nativeGrant(handoffId) {
    const grant = store.getNativeTextAuthorization(handoffId);
    if (!grant || grant.status !== 'active') throw new Error('managed-session-reuse-native-authorization-required');
    return grant;
  }
  function routeOf(handoffId) {
    const row = store.db.prepare(`SELECT provider_id AS provider,model_id AS model,model_selection_json AS modelSelection
      FROM workbench_native_text_authorizations WHERE handoff_id=? ORDER BY issued_at DESC,rowid DESC LIMIT 1`).get(handoffId);
    if (!row) throw new Error('managed-session-reuse-route-unavailable');
    return { provider: row.provider, model: row.model, modelSelection: JSON.parse(row.modelSelection) };
  }
  function lineageFor(sessionId, employeeId, projectName, route, activeTargetHandoffId = null) {
    const origin = store.db.prepare('SELECT employee_id AS employeeId,task_id AS taskId FROM workbench_agent_session_records WHERE session_id=?').get(sessionId);
    if (!origin || origin.employeeId !== employeeId) throw new Error('managed-session-reuse-source-identity-invalid');
    const assignments = store.db.prepare(`SELECT target_handoff_id AS taskId FROM workbench_managed_session_reuse_assignments
      WHERE source_session_id=? AND status IN ('completed','failed') ORDER BY created_at,assignment_id`).all(sessionId);
    const taskIds = [...new Set([origin.taskId, ...assignments.map((row) => row.taskId).filter((taskId) => taskId !== activeTargetHandoffId)])];
    const lineage = [];
    for (const taskId of taskIds) {
      const row = store.db.prepare(`SELECT h.id,h.agent_id AS employeeId,h.execution_status AS status,
        h.execution_request_id AS requestId,
        h.execution_session_id AS sessionId,h.snapshot_json AS snapshot,c.project_name AS projectName,c.title AS cardTitle
        FROM workbench_handoffs h JOIN workbench_cards c ON c.id=h.card_id WHERE h.id=?`).get(taskId);
      const handoff = row && store.getHandoff(taskId);
      if (!row || !handoff || row.employeeId !== employeeId || row.sessionId !== sessionId || row.status !== 'completed'
        || row.projectName !== projectName || handoff.snapshot?.purpose === 'query') throw new Error('managed-session-reuse-lineage-unavailable');
      const historicalRoute = routeOf(taskId);
      if (historicalRoute.provider !== route.provider || historicalRoute.model !== route.model
        || JSON.stringify(historicalRoute.modelSelection) !== JSON.stringify(route.modelSelection)) {
        throw new Error('managed-session-reuse-lineage-route-mismatch');
      }
      if (typeof row.requestId !== 'string' || !row.requestId) throw new Error('managed-session-reuse-lineage-request-unknown');
      lineage.push({ taskId, requestId: row.requestId, cardTitle: row.cardTitle, projectName: row.projectName, status: row.status,
        nativeAuthorizationId: store.getNativeTextAuthorization(taskId)?.authorizationId ?? null });
    }
    const active = store.db.prepare(`SELECT id FROM workbench_handoffs WHERE execution_session_id=?
      AND execution_status IN ('starting','running','interrupted') LIMIT 1`).get(sessionId);
    if (active && active.id !== activeTargetHandoffId) throw new Error('managed-session-reuse-source-not-terminal');
    return { sourceTaskId: origin.taskId, lineage };
  }
  function liveIdleAgent(sessionId, employeeId) {
    let agent;
    try { agent = agentRegistry.get(sessionId); } catch {}
    if (!agent || agent.id !== sessionId || agent.session?.id !== sessionId || typeof agent.whenIdle !== 'function') {
      throw new Error('managed-session-reuse-live-session-unavailable');
    }
    const source = store.db.prepare('SELECT employee_id FROM workbench_agent_session_records WHERE session_id=?').get(sessionId);
    if (!source || source.employee_id !== employeeId) throw new Error('managed-session-reuse-source-identity-invalid');
    return agent;
  }
  function currentBoundary(sessionId) {
    let state;
    try { state = getHistoryState(sessionId); } catch {}
    return managedSessionHistoryBoundary(state);
  }
  function continuationRecoveryPreview({ handoffId, sourceEvidence } = {}) {
    owner();
    const target = store.getHandoff(handoffId);
    const reuse = store.getManagedSessionReuseForHandoff(handoffId);
    if (!target || target.execution.status !== 'interrupted' || target.execution.result !== null
      || !reuse || reuse.status !== 'unknown' || reuse.targetHandoffId !== handoffId
      || reuse.targetEmployeeId !== target.agentId || reuse.sourceEmployeeId !== target.agentId
      || reuse.sourceSessionId !== target.execution.sessionId || target.execution.requestId !== sourceEvidence?.requestId
      || sourceEvidence.sessionId !== reuse.sourceSessionId || sourceEvidence.handoffId !== handoffId
      || !Number.isSafeInteger(sourceEvidence.terminalSeq) || !Number.isSafeInteger(sourceEvidence.snapshotCursor)
      || !/^[a-f0-9]{64}$/.test(sourceEvidence.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(sourceEvidence.originalTurnDigest ?? '')) {
      throw new Error('managed-session-recovery-source-binding-invalid');
    }
    const grantRow = store.db.prepare(`SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?
      AND target_handoff_id=?`).get(reuse.grantId, handoffId);
    if (!grantRow || grantRow.source_session_id !== reuse.sourceSessionId
      || grantRow.target_employee_id !== target.agentId || grantRow.target_native_authorization_id !== reuse.targetNativeAuthorizationId
      || grantRow.history_boundary_json !== JSON.stringify(reuse.historyBoundary)
      || grantRow.lineage_json !== JSON.stringify(reuse.lineage)) throw new Error('managed-session-recovery-grant-binding-stale');
    let state;
    try { state = getHistoryState(reuse.sourceSessionId); } catch {}
    const boundary = managedSessionHistoryBoundary(state);
    const priorBoundary = reuse.historyBoundary;
    if (!boundary || boundary.lastSeq !== sourceEvidence.snapshotCursor
      || boundary.requestIds.length !== priorBoundary.requestIds.length + 1
      || JSON.stringify(boundary.requestIds.slice(0, priorBoundary.requestIds.length)) !== JSON.stringify(priorBoundary.requestIds)
      || boundary.requestIds.at(-1) !== sourceEvidence.requestId
      || boundary.unattributedUserMessageCount !== priorBoundary.unattributedUserMessageCount
      || state?.prefixDigests?.[priorBoundary.eventCount - 1] !== priorBoundary.eventDigest) {
      throw new Error('managed-session-recovery-history-scope-stale');
    }
    const recoverySource = { version: 1, handoffId, employeeId: target.agentId, sessionId: reuse.sourceSessionId,
      requestId: sourceEvidence.requestId, terminalSeq: sourceEvidence.terminalSeq, terminalReason: sourceEvidence.terminalReason,
      terminalTurn: sourceEvidence.terminalTurn, snapshotCursor: sourceEvidence.snapshotCursor,
      sourceEvidenceDigest: sourceEvidence.sourceEvidenceDigest, originalTurnDigest: sourceEvidence.originalTurnDigest };
    const scope = { version: 1, assignmentId: reuse.assignmentId, previousGrantId: reuse.grantId,
      previousNativeAuthorizationId: reuse.targetNativeAuthorizationId, handoffId, employeeId: target.agentId,
      sessionId: reuse.sourceSessionId, sourceProjectName: reuse.sourceProjectName, sourceRoute: reuse.sourceRoute,
      lineage: reuse.lineage, historyBoundary: boundary, recoverySource,
      disclosure: 'Owner续作后，模型将看到该会话完整保留历史；本次范围包含已核对的原请求及其终态，不包含后续未知请求。' };
    return { scope, digest: sha256(scope), grantExpiresAt: grantRow.expires_at, grantStatus: grantRow.revoked_at ? 'revoked'
      : grantRow.expires_at <= Date.now() ? 'expired' : 'active' };
  }
  function governedContinuationPreview({ handoffId, sourceEvidence, authorizationId = null } = {}) {
    owner();
    const target = store.getHandoff(handoffId);
    const reuse = store.getManagedSessionReuseForHandoff(handoffId);
    const choice = store.getManagedSessionExecutionChoice(handoffId);
    if (!target || target.execution.status !== 'interrupted' || target.execution.result !== null
      || !reuse || reuse.status !== 'unknown' || reuse.targetHandoffId !== handoffId
      || reuse.targetEmployeeId !== target.agentId || reuse.sourceEmployeeId !== target.agentId
      || reuse.sourceSessionId !== target.execution.sessionId || target.execution.requestId !== sourceEvidence?.requestId
      || sourceEvidence.sessionId !== reuse.sourceSessionId || sourceEvidence.handoffId !== handoffId
      || !Number.isSafeInteger(sourceEvidence.terminalSeq) || !Number.isSafeInteger(sourceEvidence.snapshotCursor)
      || !/^[a-f0-9]{64}$/.test(sourceEvidence.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(sourceEvidence.originalTurnDigest ?? '')
      || choice?.mode !== 'reuse' || choice.assignmentId !== reuse.assignmentId
      || choice.nativeAuthorizationId !== reuse.targetNativeAuthorizationId) {
      throw new Error('managed-session-governed-recovery-source-binding-invalid');
    }
    const grant = store.db.prepare(`SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?
      AND target_handoff_id=?`).get(reuse.grantId, handoffId);
    const source = store.db.prepare(`SELECT employee_id AS employeeId,task_id AS taskId FROM workbench_agent_session_records
      WHERE session_id=?`).get(reuse.sourceSessionId);
    if (grant?.revoked_at) throw new Error('managed-session-governed-recovery-history-grant-revoked');
    const previousChoice = { handoffId: choice.handoffId, employeeId: choice.employeeId, mode: choice.mode,
      assignmentId: choice.assignmentId, nativeAuthorizationId: choice.nativeAuthorizationId,
      choiceSource: choice.choiceSource ?? null, chosenAt: choice.chosenAt };
    const choiceDigest = sha256([choice.handoffId, choice.employeeId, choice.mode, choice.choiceSource ?? null,
      choice.assignmentId, choice.nativeAuthorizationId, choice.chosenAt]);
    if (!grant || grant.revoked_at || grant.source_session_id !== reuse.sourceSessionId || grant.target_employee_id !== target.agentId
      || grant.target_native_authorization_id !== reuse.targetNativeAuthorizationId
      || grant.history_boundary_json !== JSON.stringify(reuse.historyBoundary) || grant.lineage_json !== JSON.stringify(reuse.lineage)
      || !source || source.employeeId !== target.agentId || grant.source_task_id !== source.taskId
      || grant.source_project_name !== reuse.sourceProjectName
      || reuse.targetNativeAuthorizationId === authorizationId) {
      throw new Error('managed-session-governed-recovery-source-stale');
    }
    const recoverySource = { handoffId, employeeId: target.agentId, sessionId: reuse.sourceSessionId,
      requestId: sourceEvidence.requestId, terminalSeq: sourceEvidence.terminalSeq, terminalReason: sourceEvidence.terminalReason,
      terminalTurn: sourceEvidence.terminalTurn, snapshotCursor: sourceEvidence.snapshotCursor,
      sourceEvidenceDigest: sourceEvidence.sourceEvidenceDigest, originalTurnDigest: sourceEvidence.originalTurnDigest };
    const scope = { version: 1, sessionMode: 'governed-new-session', assignmentId: reuse.assignmentId,
      previousGrantId: reuse.grantId, previousNativeAuthorizationId: reuse.targetNativeAuthorizationId,
      handoffId, employeeId: target.agentId, sessionId: reuse.sourceSessionId, sourceTaskId: source.taskId,
      sourceProjectName: reuse.sourceProjectName, sourceRoute: reuse.sourceRoute, previousChoice, choiceDigest,
      oldHistoryBoundaryDigest: sha256(reuse.historyBoundary), lineageDigest: sha256(reuse.lineage), recoverySource,
      checkpointVersion: sourceEvidence.checkpointVersion ?? null, summaryDigest: sourceEvidence.summaryDigest ?? null,
      disclosure: '新建受管 Session；只带入本次 Owner 核对的治理续作包，不复用旧会话全文历史。' };
    return { scope, digest: sha256(scope), grantStatus: grant.revoked_at ? 'revoked'
      : grant.expires_at <= Date.now() ? 'expired' : 'active', grantExpiresAt: grant.expires_at };
  }
  function governedContinuationAuthorizationBinding({ handoffId, sourceEvidence, authorizationId, expectedRecovery = null } = {}) {
    const preview = governedContinuationPreview({ handoffId, sourceEvidence, authorizationId });
    const native = store.getNativeTextAuthorization(handoffId);
    const { recoverySource, ...scope } = preview.scope;
    const recovery = { ...scope, ownerDecisionAt: expectedRecovery?.ownerDecisionAt ?? new Date().toISOString(),
      sourceRequestId: recoverySource.requestId, terminalSeq: recoverySource.terminalSeq,
      terminalReason: recoverySource.terminalReason, terminalTurn: recoverySource.terminalTurn,
      snapshotCursor: recoverySource.snapshotCursor, sourceEvidenceDigest: recoverySource.sourceEvidenceDigest,
      originalTurnDigest: recoverySource.originalTurnDigest, packetVersion: sourceEvidence.packetVersion,
      authorizationId, expiresAt: native?.expiresAt ?? null,
      allowArchiveExcerpts: native?.allowArchiveExcerpts === true,
      archiveScopeDigest: native?.archiveScopeDigest ?? null,
      provider: native?.provider ?? null, model: native?.model ?? null, modelSelection: native?.modelSelection ?? null };
    if (!native || native.authorizationId !== authorizationId || native.status !== 'active'
      || !Number.isSafeInteger(native.expiresAt) || native.expiresAt <= Date.now()
      || !native.modelSelection || typeof native.allowArchiveExcerpts !== 'boolean'
      || native.allowArchiveExcerpts && !/^[a-f0-9]{64}$/.test(native.archiveScopeDigest ?? '')
      || !native.allowArchiveExcerpts && native.archiveScopeDigest !== null
      || expectedRecovery && JSON.stringify(recovery) !== JSON.stringify(expectedRecovery)) {
      throw new Error('managed-session-governed-recovery-native-binding-stale');
    }
    return recovery;
  }
  function continuationRecoveryAuthorizationBinding({ handoffId, sourceEvidence, authorizationId, expectedRecovery = null, phase = 'reserve' } = {}) {
    if (phase === 'launch') {
      const reuse = store.getManagedSessionReuseForHandoff(handoffId);
      const native = store.getNativeTextAuthorization(handoffId);
      const row = expectedRecovery && store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?')
        .get(expectedRecovery.grantId);
      const execution = store.getHandoff(handoffId)?.execution;
      const savedSource = row?.recovery_source_json ? JSON.parse(row.recovery_source_json) : null;
      if (!expectedRecovery || reuse?.status !== 'unknown' || reuse.assignmentId !== expectedRecovery.assignmentId
        || reuse.grantId !== expectedRecovery.previousGrantId
        || reuse.targetNativeAuthorizationId !== expectedRecovery.previousNativeAuthorizationId
        || !native || native.status !== 'active' || native.authorizationId !== authorizationId
        || !row || row.target_native_authorization_id !== authorizationId || row.revoked_at || row.expires_at <= Date.now()
        || row.expires_at > native.expiresAt || row.history_boundary_json !== JSON.stringify(expectedRecovery.historyBoundary)
        || execution?.status !== 'interrupted' || execution.sessionId !== expectedRecovery.sessionId
        || execution.requestId !== expectedRecovery.sourceRequestId || sourceEvidence?.sourceEvidenceDigest !== expectedRecovery.sourceEvidenceDigest
        || sourceEvidence?.originalTurnDigest !== expectedRecovery.originalTurnDigest
        || sourceEvidence?.snapshotCursor !== expectedRecovery.snapshotCursor
        || savedSource?.sourceEvidenceDigest !== expectedRecovery.sourceEvidenceDigest
        || savedSource?.requestId !== expectedRecovery.sourceRequestId) throw new Error('managed-session-recovery-launch-binding-stale');
      return expectedRecovery;
    }
    const preview = continuationRecoveryPreview({ handoffId, sourceEvidence });
    const native = store.getNativeTextAuthorization(handoffId);
    const row = native && store.db.prepare(`SELECT * FROM workbench_managed_session_history_grants
      WHERE target_handoff_id=? AND target_native_authorization_id=? AND recovery_source_json IS NOT NULL
      ORDER BY created_at DESC,grant_id DESC LIMIT 1`).get(handoffId, authorizationId);
    if (!native || native.authorizationId !== authorizationId || native.status !== 'active'
      || !row || row.source_session_id !== preview.scope.sessionId
      || row.source_employee_id !== preview.scope.employeeId || row.target_employee_id !== preview.scope.employeeId
      || row.history_boundary_json !== JSON.stringify(preview.scope.historyBoundary)
      || row.lineage_json !== JSON.stringify(preview.scope.lineage)
      || JSON.stringify(JSON.parse(row.recovery_source_json)) !== JSON.stringify(preview.scope.recoverySource)
      || row.expires_at > native.expiresAt) throw new Error('managed-session-recovery-new-grant-stale');
    return { version: 1, assignmentId: preview.scope.assignmentId, previousGrantId: preview.scope.previousGrantId,
      grantId: row.grant_id, previousNativeAuthorizationId: preview.scope.previousNativeAuthorizationId,
      authorizationId, handoffId, employeeId: preview.scope.employeeId, sessionId: preview.scope.sessionId,
      sourceRequestId: preview.scope.recoverySource.requestId, terminalSeq: preview.scope.recoverySource.terminalSeq,
      terminalReason: preview.scope.recoverySource.terminalReason, terminalTurn: preview.scope.recoverySource.terminalTurn,
      snapshotCursor: preview.scope.recoverySource.snapshotCursor,
      sourceEvidenceDigest: preview.scope.recoverySource.sourceEvidenceDigest,
      originalTurnDigest: preview.scope.recoverySource.originalTurnDigest,
      historyBoundary: preview.scope.historyBoundary, lineage: preview.scope.lineage, expiresAt: row.expires_at };
  }
  function assertAgentChoiceParent(input) { return store.assertManagedSessionAgentChoiceParent(input); }
  function buildPreview({ handoffId, sessionId, allowRunningOwnedTask = false }) {
    const target = store.getHandoff(handoffId);
    if (!target || (allowRunningOwnedTask ? !['starting', 'running'].includes(target.execution.status) : target.execution.status !== 'pending')
      || (target.execution.queue && !(allowRunningOwnedTask && target.execution.queue.state === 'claimed'))
      || target.snapshot?.purpose === 'query' || target.snapshot?.temporaryAssignment
      || target.snapshot?.archiveRecovery) throw new Error('managed-session-reuse-target-ineligible');
    if (target.execution.status === 'pending' && store.hasUndispatchedRetryReceipt(handoffId)) {
      throw new Error('native-retry-new-session-choice-required');
    }
    const grant = nativeGrant(handoffId);
    const route = routeOf(handoffId);
    if (typeof target.snapshot?.card?.projectName !== 'string' || !target.snapshot.card.projectName.trim()) {
      throw new Error('managed-session-reuse-project-scope-required');
    }
    let agent;
    try { agent = store.requireEligibleAgent(target.agentId, target.snapshot.card.projectName); } catch {}
    if (!agent || target.snapshot.agent?.id !== target.agentId) {
      throw new Error('managed-session-reuse-target-agent-invalid');
    }
    const live = liveIdleAgent(sessionId, target.agentId);
    const source = store.db.prepare(`SELECT r.session_id AS sessionId,r.employee_id AS employeeId,r.task_id AS taskId,
      c.project_name AS projectName FROM workbench_agent_session_records r JOIN workbench_handoffs h ON h.id=r.task_id
      JOIN workbench_cards c ON c.id=h.card_id WHERE r.session_id=?`).get(sessionId);
    if (!source || source.employeeId !== target.agentId || source.projectName !== target.snapshot.card?.projectName) {
      throw new Error('managed-session-reuse-project-or-employee-mismatch');
    }
    const boundary = currentBoundary(sessionId);
    if (!boundary || boundary.eventCount < 1 || boundary.unattributedUserMessageCount !== 0) throw new Error('managed-session-history-boundary-unsupported');
    const lineage = lineageFor(sessionId, target.agentId, source.projectName, route, allowRunningOwnedTask ? handoffId : null);
    if (JSON.stringify(boundary.requestIds) !== JSON.stringify(lineage.lineage.map((item) => item.requestId))) {
      throw new Error('managed-session-reuse-unattributed-history');
    }
    const native = grant;
    const scope = { version: 1, targetHandoffId: handoffId, targetEmployeeId: target.agentId,
      targetProjectName: target.snapshot.card.projectName, targetNativeAuthorizationId: native.authorizationId,
      targetNativeExpiresAt: native.expiresAt, targetRoute: route, sourceSessionId: sessionId,
      sourceEmployeeId: source.employeeId, sourceProjectName: source.projectName, sourceTaskId: lineage.sourceTaskId,
      lineage: lineage.lineage, historyBoundary: boundary,
      disclosure: '模型复用此Session时会带入该会话截至授权游标的全部保留历史，不能只筛选其中一个旧任务。' };
    return { scope, previewDigest: sha256(scope), agent: live };
  }
  async function refreshAndBuild(input) {
    const first = buildPreview(input);
    await first.agent.whenIdle();
    if (agentRegistry.get(input.sessionId) !== first.agent || first.agent.session?.id !== input.sessionId) {
      throw new Error('managed-session-reuse-live-session-changed');
    }
    const current = buildPreview(input);
    if (first.previewDigest !== current.previewDigest) throw new Error('managed-session-history-cursor-changed');
    return current;
  }
  function assertStoredReuse({ handoffId, sessionId, phase, historyState = null }) {
    const reuse = store.getManagedSessionReuseForHandoff(handoffId);
    if (!reuse || reuse.sourceSessionId !== sessionId
      || (['create','prompt'].includes(phase) && reuse.status !== 'starting')
      || (phase === 'switch' && reuse.status !== 'reserved')
      || (['route','model'].includes(phase) && !['starting','running'].includes(reuse.status))
      || reuse.grantRevokedAt || reuse.grantExpiresAt <= Date.now()) return false;
    const target = store.getHandoff(handoffId);
    const native = store.getNativeTextAuthorization(handoffId);
    if (!target || !native || native.status !== 'active' || native.authorizationId !== reuse.targetNativeAuthorizationId
      || reuse.grantNativeAuthorizationId !== native.authorizationId || target.agentId !== reuse.targetEmployeeId
      || target.snapshot?.purpose === 'query' || target.snapshot?.card?.projectName !== reuse.sourceProjectName) return false;
    let currentLineage;
    let grantRow;
    try {
      const route = routeOf(handoffId);
      currentLineage = lineageFor(sessionId, target.agentId, reuse.sourceProjectName, route, handoffId);
      grantRow = store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(reuse.grantId);
    } catch { return false; }
    if (!grantRow || grantRow.source_session_id !== sessionId || grantRow.source_employee_id !== target.agentId
      || grantRow.target_employee_id !== target.agentId || grantRow.target_handoff_id !== handoffId
      || grantRow.target_project_name !== reuse.sourceProjectName || grantRow.target_native_authorization_id !== native.authorizationId
      || grantRow.history_boundary_json !== JSON.stringify(reuse.historyBoundary)
      || grantRow.lineage_json !== JSON.stringify(reuse.lineage) || grantRow.revoked_at || grantRow.expires_at <= Date.now()
      || grantRow.source_route_json !== JSON.stringify(routeOf(handoffId))
      || JSON.stringify(currentLineage.lineage) !== JSON.stringify(reuse.lineage)) return false;
    const recoverySource = reuse.recoverySource;
    if (recoverySource && (recoverySource.handoffId !== handoffId || recoverySource.employeeId !== target.agentId
      || recoverySource.sessionId !== sessionId || recoverySource.snapshotCursor !== reuse.historyBoundary.lastSeq
      || recoverySource.sourceEvidenceDigest?.length !== 64 || recoverySource.originalTurnDigest?.length !== 64
      || reuse.historyBoundary.requestIds?.at(-1) !== recoverySource.requestId
      || recoverySource.requestId === target.execution.requestId)) return false;
    if (historyState) {
      const current = managedSessionHistoryBoundary(historyState);
      if (!current || current.lastSeq < reuse.historyBoundary.lastSeq || current.eventCount < reuse.historyBoundary.eventCount
        || historyState.prefixDigests?.[reuse.historyBoundary.eventCount - 1] !== reuse.historyBoundary.eventDigest) return false;
      if (['create','prompt','switch'].includes(phase) && JSON.stringify(current) !== JSON.stringify(reuse.historyBoundary)) return false;
      if (['route','model'].includes(phase)) {
        const requestId = target?.execution?.requestId;
        if (typeof requestId !== 'string' || current.unattributedUserMessageCount !== reuse.historyBoundary.unattributedUserMessageCount
          || JSON.stringify(current.requestIds) !== JSON.stringify([...reuse.historyBoundary.requestIds, requestId])) return false;
      }
    }
    const live = liveIdleAgent(sessionId, target.agentId);
    return agentRegistry.get(sessionId) === live;
  }
  return Object.freeze({
    previewContinuationRecovery: continuationRecoveryPreview,
    previewGovernedContinuation: governedContinuationPreview,
    governedContinuationAuthorizationBinding,
    continuationRecoveryAuthorizationBinding,
    listCandidates(handoffId) {
      owner();
      const target = store.getHandoff(handoffId);
      nativeGrant(handoffId);
      if (!target || target.execution.status !== 'pending' || target.execution.queue
        || target.snapshot?.purpose === 'query' || target.snapshot?.archiveRecovery) return [];
      if (store.hasUndispatchedRetryReceipt(handoffId)) return [];
      const rows = store.db.prepare(`SELECT r.session_id AS sessionId,r.employee_id AS employeeId,r.task_id AS taskId,
        c.project_name AS projectName,c.title AS cardTitle FROM workbench_agent_session_records r
        JOIN workbench_handoffs h ON h.id=r.task_id JOIN workbench_cards c ON c.id=h.card_id
        WHERE r.employee_id=? AND r.stage='terminal' AND c.project_name=? ORDER BY r.last_used_at DESC LIMIT 30`)
        .all(target.agentId, target.snapshot.card?.projectName);
      const seen = new Set();
      return rows.filter((row) => {
        if (seen.has(row.sessionId)) return false;
        seen.add(row.sessionId);
        try {
          const candidate = buildPreview({ handoffId, sessionId: row.sessionId });
          return Boolean(candidate.scope);
        } catch { return false; }
      }).map((row) => {
        const { scope, previewDigest } = buildPreview({ handoffId, sessionId: row.sessionId });
        return { sessionId: row.sessionId, sourceTaskId: scope.sourceTaskId, sourceCardTitle: row.cardTitle,
          projectName: row.projectName, lineage: scope.lineage, historyBoundary: scope.historyBoundary,
          route: scope.targetRoute, previewDigest, live: true };
      });
    },
    async preview(input) {
      owner();
      const { scope, previewDigest } = await refreshAndBuild(input);
      return { ...scope, previewDigest };
    },
    async issue(input) {
      owner();
      if (!Number.isSafeInteger(input?.expiresAt) || input.expiresAt <= Date.now()) throw new Error('managed-session-history-grant-expiry-invalid');
      const current = await refreshAndBuild(input);
      if (input.expectedPreviewDigest !== current.previewDigest || input.expiresAt > current.scope.targetNativeExpiresAt) {
        throw new Error('managed-session-history-preview-stale');
      }
      const grantId = randomUUID();
      const createdAt = new Date().toISOString();
      const scope = current.scope;
      store.transaction(() => {
        const target = store.getHandoff(scope.targetHandoffId);
        const native = store.getNativeTextAuthorization(scope.targetHandoffId);
        if (!target || target.execution.status !== 'pending' || target.execution.queue
          || !native || native.status !== 'active' || native.authorizationId !== scope.targetNativeAuthorizationId
          || native.expiresAt < input.expiresAt) throw new Error('managed-session-history-preview-stale');
        store.db.prepare(`INSERT INTO workbench_managed_session_history_grants
          (grant_id,source_session_id,source_employee_id,source_task_id,source_project_name,source_route_json,lineage_json,
            history_boundary_json,target_employee_id,target_handoff_id,target_project_name,target_native_authorization_id,
            expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(grantId, scope.sourceSessionId, scope.sourceEmployeeId, scope.sourceTaskId, scope.sourceProjectName,
            JSON.stringify(scope.targetRoute), JSON.stringify(scope.lineage), JSON.stringify(scope.historyBoundary),
            scope.targetEmployeeId, scope.targetHandoffId, scope.targetProjectName, scope.targetNativeAuthorizationId,
            input.expiresAt, createdAt);
      });
      return { grantId, handoffId: scope.targetHandoffId, sourceSessionId: scope.sourceSessionId,
        lineage: scope.lineage, historyBoundary: scope.historyBoundary, targetNativeAuthorizationId: scope.targetNativeAuthorizationId,
        expiresAt: input.expiresAt, revokedAt: null, status: 'active' };
    },
    async choose(input) {
      owner();
      if (input?.mode === 'new') {
        const keys = Object.keys(input);
        if (keys.some((key) => !['handoffId', 'mode', 'workspaceId', 'permissionPreset'].includes(key))
          || (input.workspaceId === undefined) !== (input.permissionPreset === undefined)) throw new Error('managed-session-choice-invalid');
        const settings = input.workspaceId === undefined ? null
          : nativeSessionSettings?.bind({ workspaceId: input.workspaceId, permissionPreset: input.permissionPreset });
        if (input.workspaceId !== undefined && !settings) throw new Error('dsh-native-session-settings-unavailable');
        assertManualFileSession(input.handoffId, settings);
        return store.chooseNewSessionForHandoff(input.handoffId, settings ? {
          workspaceId: settings.workspaceId, workspacePath: settings.workspacePath, workspaceCanonicalPath: settings.workspaceCanonicalPath,
          permissionPreset: settings.permissionPreset,
          presetSpec: settings.presetSpec,
        } : null);
      }
      if (input?.mode !== 'reuse' || typeof input.handoffId !== 'string' || typeof input.sessionId !== 'string'
        || typeof input.grantId !== 'string') throw new Error('managed-session-choice-invalid');
      assertManualFileSession(input.handoffId);
      const preview = await refreshAndBuild({ handoffId: input.handoffId, sessionId: input.sessionId });
      assertManualFileSession(input.handoffId);
      const grant = store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(input.grantId);
      if (!grant || grant.target_handoff_id !== input.handoffId || grant.source_session_id !== input.sessionId
        || grant.revoked_at || grant.expires_at <= Date.now() || grant.target_native_authorization_id !== preview.scope.targetNativeAuthorizationId
        || grant.history_boundary_json !== JSON.stringify(preview.scope.historyBoundary)
        || grant.lineage_json !== JSON.stringify(preview.scope.lineage)) throw new Error('managed-session-history-grant-invalid');
      return store.reserveManagedSessionReuse({ handoffId: input.handoffId, grantId: input.grantId,
        assignmentId: randomUUID(), nativeAuthorizationId: preview.scope.targetNativeAuthorizationId,
        boundary: preview.scope.historyBoundary });
    },
    async listAgentChoices(input) {
      const { target } = assertAgentChoiceParent(input);
      const native = nativeGrant(target.id);
      const existingChoice = store.getManagedSessionExecutionChoice(target.id);
      const candidates = [];
      if (!existingChoice) {
        const grants = store.db.prepare(`SELECT grant_id AS grantId,source_session_id AS sessionId,expires_at AS expiresAt
          FROM workbench_managed_session_history_grants WHERE target_handoff_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC`)
          .all(target.id, Date.now());
        for (const grant of grants) {
          try {
            const preview = await refreshAndBuild({ handoffId: target.id, sessionId: grant.sessionId });
            const lineage = store.db.prepare('SELECT source_task_id AS sourceTaskId FROM workbench_managed_session_history_grants WHERE grant_id=?').get(grant.grantId);
            const grantRow = store.db.prepare('SELECT history_boundary_json,lineage_json,target_native_authorization_id AS nativeAuthorizationId FROM workbench_managed_session_history_grants WHERE grant_id=?').get(grant.grantId);
            if (grantRow?.nativeAuthorizationId !== native.authorizationId
              || grantRow.history_boundary_json !== JSON.stringify(preview.scope.historyBoundary)
              || grantRow.lineage_json !== JSON.stringify(preview.scope.lineage)) continue;
            candidates.push({ mode: 'reuse', handoffId: target.id, sessionId: grant.sessionId, grantId: grant.grantId,
              sourceTaskId: lineage.sourceTaskId, lineage: preview.scope.lineage, expiresAt: grant.expiresAt,
              previewDigest: preview.previewDigest });
          } catch {}
        }
      }
      assertAgentChoiceParent(input);
      return { handoffId: target.id, status: target.execution.status, choice: existingChoice?.mode ?? null,
        nativeAuthorizationId: native.authorizationId, choices: existingChoice ? [] : [{ mode: 'new' }, ...candidates] };
    },
    async listOwnTaskChoices(input) {
      if (typeof input?.assertCurrentActor !== 'function') throw new Error('managed-session-agent-own-task-actor-check-required');
      const actor = { handoffId: input.handoffId, employeeId: input.employeeId, sessionId: input.parentSessionId,
        requestId: input.parentRequestId, authorizationId: input.parentAuthorizationId, route: input.parentRoute };
      const { target, native } = store.assertManagedSessionAgentOwnTaskChoice(actor);
      const existingChoice = store.getManagedSessionExecutionChoice(target.id);
      const candidates = [];
      if (!existingChoice) {
        const grants = store.db.prepare(`SELECT grant_id AS grantId,source_session_id AS sessionId,expires_at AS expiresAt
          FROM workbench_managed_session_history_grants WHERE target_handoff_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC`)
          .all(target.id, Date.now());
        for (const grant of grants) {
          try {
            const occupied = store.db.prepare(`SELECT 1 FROM workbench_managed_session_reuse_assignments
              WHERE source_session_id=? AND target_handoff_id<>? AND status IN ('reserved','starting','running','unknown') LIMIT 1`)
              .get(grant.sessionId, target.id);
            if (occupied) continue;
            const preview = await refreshAndBuild({ handoffId: target.id, sessionId: grant.sessionId, allowRunningOwnedTask: true });
            input.assertCurrentActor();
            const row = store.db.prepare(`SELECT history_boundary_json,lineage_json,target_native_authorization_id AS nativeAuthorizationId,
              source_task_id AS sourceTaskId FROM workbench_managed_session_history_grants WHERE grant_id=?`).get(grant.grantId);
            if (row?.nativeAuthorizationId !== native.authorizationId
              || row.history_boundary_json !== JSON.stringify(preview.scope.historyBoundary)
              || row.lineage_json !== JSON.stringify(preview.scope.lineage)) continue;
            candidates.push({ mode: 'reuse', handoffId: target.id, sessionId: grant.sessionId, grantId: grant.grantId,
              sourceTaskId: row.sourceTaskId, lineage: preview.scope.lineage, expiresAt: grant.expiresAt,
              previewDigest: preview.previewDigest });
          } catch {}
        }
      }
      input.assertCurrentActor();
      store.assertManagedSessionAgentOwnTaskChoice(actor);
      return { handoffId: target.id, status: target.execution.status, choice: existingChoice?.mode ?? null,
        nativeAuthorizationId: native.authorizationId, choices: existingChoice ? [] : candidates };
    },
    async chooseReuseForOwnTask(input) {
      if (typeof input?.assertCurrentActor !== 'function') throw new Error('managed-session-agent-own-task-actor-check-required');
      const actor = { handoffId: input.handoffId, employeeId: input.employeeId, sessionId: input.parentSessionId,
        requestId: input.parentRequestId, authorizationId: input.parentAuthorizationId, route: input.parentRoute };
      const { target, native } = store.assertManagedSessionAgentOwnTaskChoice(actor);
      if (store.getManagedSessionExecutionChoice(target.id)) throw new Error('managed-session-agent-choice-already-selected');
      if (typeof input.sessionId !== 'string' || typeof input.grantId !== 'string') throw new Error('managed-session-agent-choice-invalid');
      const preview = await refreshAndBuild({ handoffId: target.id, sessionId: input.sessionId, allowRunningOwnedTask: true });
      input.assertCurrentActor();
      store.assertManagedSessionAgentOwnTaskChoice(actor);
      const grant = store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(input.grantId);
      if (!grant || grant.target_handoff_id !== target.id || grant.source_session_id !== input.sessionId
        || grant.revoked_at || grant.expires_at <= Date.now() || grant.target_native_authorization_id !== native.authorizationId
        || grant.history_boundary_json !== JSON.stringify(preview.scope.historyBoundary)
        || grant.lineage_json !== JSON.stringify(preview.scope.lineage)) throw new Error('managed-session-history-grant-invalid');
      input.assertCurrentActor();
      store.assertManagedSessionAgentOwnTaskChoice(actor);
      return store.reserveManagedSessionReuse({ handoffId: target.id, grantId: input.grantId,
        assignmentId: randomUUID(), nativeAuthorizationId: native.authorizationId, boundary: preview.scope.historyBoundary,
        choiceSource: 'agent', agentOwnTaskSwitch: { handoffId: target.id, employeeId: input.employeeId,
          sessionId: input.parentSessionId, requestId: input.parentRequestId, authorizationId: input.parentAuthorizationId,
          route: input.parentRoute } });
    },
    async chooseForAgent(input) {
      const { target } = assertAgentChoiceParent(input);
      const native = nativeGrant(target.id);
      if (store.getManagedSessionExecutionChoice(target.id)) throw new Error('managed-session-agent-choice-already-selected');
      if (input.mode === 'new') {
        if (Reflect.ownKeys(input).some((key) => !['parentHandoffId', 'targetHandoffId', 'employeeId', 'parentSessionId', 'parentRequestId',
          'parentAuthorizationId', 'parentRoute', 'mode'].includes(key))) {
          throw new Error('managed-session-agent-choice-invalid');
        }
        return store.chooseNewSessionForHandoffAsAgent({ parentHandoffId: input.parentHandoffId,
          handoffId: input.targetHandoffId, employeeId: input.employeeId, parentSessionId: input.parentSessionId,
          parentRequestId: input.parentRequestId, nativeAuthorizationId: native.authorizationId,
          parentAuthorizationId: input.parentAuthorizationId, parentRoute: input.parentRoute });
      }
      if (input.mode !== 'reuse' || typeof input.sessionId !== 'string' || typeof input.grantId !== 'string'
        || Reflect.ownKeys(input).some((key) => !['parentHandoffId', 'targetHandoffId', 'employeeId', 'parentSessionId', 'parentRequestId',
          'parentAuthorizationId', 'parentRoute', 'mode', 'sessionId', 'grantId'].includes(key))) {
        throw new Error('managed-session-agent-choice-invalid');
      }
      const preview = await refreshAndBuild({ handoffId: target.id, sessionId: input.sessionId });
      assertAgentChoiceParent(input);
      const grant = store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(input.grantId);
      if (!grant || grant.target_handoff_id !== target.id || grant.source_session_id !== input.sessionId
        || grant.revoked_at || grant.expires_at <= Date.now() || grant.target_native_authorization_id !== native.authorizationId
        || grant.history_boundary_json !== JSON.stringify(preview.scope.historyBoundary)
        || grant.lineage_json !== JSON.stringify(preview.scope.lineage)) throw new Error('managed-session-history-grant-invalid');
      return store.reserveManagedSessionReuse({ handoffId: target.id, grantId: input.grantId,
        assignmentId: randomUUID(), nativeAuthorizationId: native.authorizationId,
        boundary: preview.scope.historyBoundary, choiceSource: 'agent', agentChoiceParent: input });
    },
    get(handoffId) {
      owner();
      const selection = store.getManagedSessionReuseForHandoff(handoffId);
      const executionChoice = store.getManagedSessionExecutionChoice(handoffId);
      const row = store.db.prepare(`SELECT grant_id AS grantId,source_session_id AS sourceSessionId,lineage_json AS lineage,
        history_boundary_json AS historyBoundary,target_native_authorization_id AS nativeAuthorizationId,expires_at AS expiresAt,revoked_at AS revokedAt
        FROM workbench_managed_session_history_grants WHERE target_handoff_id=? ORDER BY created_at DESC,grant_id DESC LIMIT 1`)
        .get(handoffId);
      const historyGrant = row ? { ...row, lineage: JSON.parse(row.lineage), historyBoundary: JSON.parse(row.historyBoundary),
        status: row.revokedAt ? 'revoked' : row.expiresAt <= Date.now() ? 'expired' : 'active' } : null;
      const handoff = store.getHandoff(handoffId);
      const native = store.getNativeTextAuthorization(handoffId);
      const pending = handoff?.execution?.status === 'pending';
      const current = !pending
        || native?.status === 'active' && executionChoice?.nativeAuthorizationId === native.authorizationId
          && ((executionChoice?.mode === 'new' && executionChoice.choiceSource === 'owner') || !store.hasUndispatchedRetryReceipt(handoffId));
      const saved = executionChoice?.nativeSessionSettings;
      const ownerSettings = current && executionChoice?.mode === 'new' && executionChoice.choiceSource === 'owner'
        && !executionChoice.nativeSessionSettingsInvalid && saved?.nativeAuthorizationId === native?.authorizationId ? saved : null;
      const manualFileSession = pending ? inspectManualFileSession?.(handoffId, ownerSettings) : null;
      const nativeSessionSettingsPathMatches = saved ? nativeSessionSettings?.matches?.(saved) === true : null;
      const staleNativeSettings = pending && (executionChoice?.nativeSessionSettingsInvalid || nativeSessionSettingsPathMatches === false);
      let nativeSessionSettingsOptions = null;
      if (nativeSessionSettings) { try { nativeSessionSettingsOptions = nativeSessionSettings.options(); } catch {} }
      return { mode: current && !staleNativeSettings && !manualFileSession?.issue ? executionChoice?.mode ?? 'unselected' : 'unselected', selection, historyGrant, executionChoice,
        ...(manualFileSession ? { manualFileSession } : {}),
        nativeSessionSettingsOptions,
        nativeSessionSettingsPathMatches };
    },
    revoke({ grantId }) {
      owner();
      return store.transaction(() => {
        const changed = store.db.prepare(`UPDATE workbench_managed_session_history_grants SET revoked_at=?
          WHERE grant_id=? AND revoked_at IS NULL`).run(new Date().toISOString(), grantId);
        if (Number(changed.changes) !== 1) return { revoked: false };
        store.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status=CASE
          WHEN status='reserved' THEN 'revoked' WHEN status IN ('starting','running') THEN 'unknown' ELSE status END,updated_at=?
          WHERE grant_id=?`).run(new Date().toISOString(), grantId);
        const revoked = store.db.prepare(`SELECT target_employee_id AS employeeId,target_handoff_id AS handoffId,source_session_id AS sessionId
          FROM workbench_managed_session_reuse_assignments WHERE grant_id=?`).get(grantId);
        if (revoked) store.db.prepare(`DELETE FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=? AND session_id=?
          AND EXISTS (SELECT 1 FROM workbench_managed_session_reuse_assignments WHERE target_handoff_id=? AND status='revoked')`)
          .run(revoked.employeeId, revoked.handoffId, revoked.sessionId, revoked.handoffId);
        return { revoked: true };
      });
    },
    verifyAtExecution({ handoffId, sessionId, phase }) {
      let state;
      try { state = getHistoryState(sessionId); } catch {}
      if (!state) return false;
      return assertStoredReuse({ handoffId, sessionId, phase, historyState: state });
    },
    authorizeModelRequest({ handoffId, sessionId }) {
      let state;
      try { state = getHistoryState(sessionId); } catch {}
      if (!state) return false;
      return assertStoredReuse({ handoffId, sessionId, phase: 'model', historyState: state });
    },
  });
}
