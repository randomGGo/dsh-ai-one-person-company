import { createHash, randomUUID } from 'node:crypto';
import { goalWorkflowAgentContextDigest, goalWorkflowPlanDigest } from '../shared/goal-workflow-plan.mjs';
import { snapshotFailedReviewFiles } from './failed-review-files.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const fail = () => { throw new Error('failed-review-recovery-binding-stale'); };
const latest = (store, root) => store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE root_handoff_id=? ORDER BY rowid DESC LIMIT 1').get(root);
const taskFor = (store, id) => store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
const supportsTextReview = (policy) => !policy.fileTools && policy.archiveExcerpts === false && policy.osFiles === false
  && (policy.finalTextReview === true || policy.routineRework?.finalTextReview === true);
const participantRoute = ({ provider, model, modelSelection }) => ({ provider, model, modelSelection });
const supportsDefaultRouteChange = (policy, previous, next) => policy.finalTextReview === true
  && supportsTextReview(policy) && policy.terminal === false && policy.network === false && policy.externalSend === false
  && previous?.modelSelection?.source === 'dsh-default' && next?.modelSelection?.source === 'dsh-default';
function participantFor(store, id, route) {
  const agent = store.getEnabledAgentProfile(id);
  if (!agent) fail();
  const org = store.getOrganizationCatalog();
  return { agentId: id, projectName: agent.projectName, instructionsDigest: createHash('sha256').update(agent.instructions ?? '').digest('hex'),
    contextDigest: goalWorkflowAgentContextDigest({ id, name: agent.name, description: agent.description, projectName: agent.projectName,
      roleLabel: agent.roleLabel ?? null, position: org.positions.find((p) => p.id === agent.positionId) ?? null,
      skills: org.skills.filter((s) => (agent.skillIds ?? []).includes(s.id)) }),
    provider: route.provider, model: route.model, modelSelection: route.modelSelection, roles: ['reviewer'] };
}

// This is evidence, not a revival of the old grant. Old sessions, grants, and counters are never rewritten.
export function readFailedReviewRecoverySourceEvidence(store, binding, { allowTerminalAuthorizationRetirement = false } = {}) {
  const source = store.getHandoff(binding.sourceHandoffId);
  const failed = store.getHandoff(binding.sourceReviewHandoffId);
  const sourceTask = taskFor(store, source?.id);
  const failedTask = taskFor(store, failed?.id);
  const parent = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(binding.sourceGrantId);
  const executorGrantId = binding.sourceExecutorGrantId ?? binding.sourceGrantId;
  let executorParent = null;
  if (executorGrantId !== binding.sourceGrantId) {
    executorParent = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(executorGrantId);
    const policy = parent && JSON.parse(parent.policy_json);
    const prior = policy?.previousGrant;
    // An already submitted executor can belong to the grant replaced at the reviewer renewal.
    if (!executorParent || executorParent.status !== 'superseded' || executorParent.root_handoff_id !== binding.rootHandoffId
      || executorParent.plan_digest !== parent?.plan_digest || prior?.grantId !== executorGrantId
      || prior.policyJson !== executorParent.policy_json || prior.expiresAt !== executorParent.expires_at
      || prior.modelRequests !== executorParent.model_requests || prior.dispatches !== executorParent.dispatches
      || prior.maxModelRequests !== executorParent.max_model_requests || prior.maxDispatches !== executorParent.max_dispatches
      || policy.usedModelRequests !== prior.modelRequests || policy.usedDispatches !== prior.dispatches
      || parent.model_requests < prior.modelRequests || parent.dispatches < prior.dispatches
      || JSON.stringify(policy.fileTools) !== JSON.stringify(JSON.parse(executorParent.policy_json).fileTools)) fail();
  }
  const failedGrant = failed && store.getNativeTextAuthorization(failed.id);
  const sourceGrant = source && store.getNativeTextAuthorization(source.id);
  const queue = failed && store.db.prepare('SELECT state,scope_binding_sha256 FROM workbench_execution_queue WHERE handoff_id=?').get(failed.id);
  const unrecorded = binding.unrecordedTextReview === true;
  if (unrecorded && (!binding.textOnly || !failed?.execution.result || !failed.execution.completedAt
    || !failed.execution.promptIntentAt || !/^[a-f0-9]{64}$/.test(queue?.scope_binding_sha256 ?? ''))) fail();
  const fileRetirement = binding.retireTerminalFileAuthorizations === true;
  const canRetire = allowTerminalAuthorizationRetirement && (binding.textOnly || fileRetirement)
    && source?.execution.queue?.state === 'done';
  if (!source || source.execution.status !== 'completed' || !source.execution.result
    || source.execution.sessionId !== binding.sourceSessionId || source.execution.requestId !== binding.sourceRequestId
    || !failed || failed.execution.status !== (unrecorded ? 'completed' : 'failed') || !unrecorded && failed.execution.result !== null
    || !failed.execution.sessionId || !failed.execution.requestId || queue?.state !== 'done'
    || !parent || parent.root_handoff_id !== binding.rootHandoffId || parent.status !== 'paused'
    || parent.reason !== (unrecorded ? 'independent-review-did-not-accept' : 'stage-failed')
    || failed.agentId !== binding.reviewerAgentId || source.agentId === failed.agentId
    || sourceTask?.grant_id !== executorGrantId || failedTask?.grant_id !== parent.grant_id
    || sourceTask.root_handoff_id !== binding.rootHandoffId || failedTask.root_handoff_id !== binding.rootHandoffId
    || sourceTask.role !== 'executor' || sourceTask.status !== 'completed' || failedTask.role !== 'reviewer' || failedTask.status !== 'completed'
    || sourceTask.step_id !== binding.stepId || failedTask.step_id !== binding.stepId
    || sourceTask.attempt !== binding.attempt || failedTask.attempt !== binding.attempt
    || failedGrant?.authorizationId !== failedTask.authorization_id || !failedGrant?.revokedAt && !canRetire
    || sourceGrant?.authorizationId !== sourceTask.authorization_id || !sourceGrant?.revokedAt && !canRetire
    || sourceGrant.allowDshFileTools !== !binding.textOnly
    || source.execution.promptIntentAuthorizationId !== sourceGrant.authorizationId
    || source.execution.promptIntentSessionId !== binding.sourceSessionId || source.execution.promptIntentRequestId !== binding.sourceRequestId
    || sourceGrant.goalWorkflowStage?.grantId !== executorGrantId || sourceGrant.goalWorkflowStage?.role !== 'executor'
    || sourceGrant.goalWorkflowStage?.stepId !== binding.stepId || sourceGrant.goalWorkflowStage?.attempt !== binding.attempt) fail();
  let executorTerminal;
  if (executorParent || binding.textOnly || fileRetirement) {
    const stage = failedGrant.goalWorkflowStage;
    if (stage?.grantId !== parent.grant_id || stage.rootHandoffId !== binding.rootHandoffId
      || stage.role !== 'reviewer' || stage.stepId !== binding.stepId || stage.attempt !== binding.attempt
      || stage.requestId !== failedTask.request_id || stage.handoffId !== failed.id || stage.agentId !== failed.agentId
      || sourceGrant.goalWorkflowStage.requestId !== sourceTask.request_id
      || sourceTask.agent_id !== source.agentId || sourceTask.session_id !== binding.sourceSessionId
      || failedTask.review_round + 1 !== binding.reviewRound || failedTask.session_id !== failed.execution.sessionId
      || failed.execution.promptIntentAuthorizationId !== failedGrant.authorizationId
      || failed.execution.promptIntentSessionId !== failed.execution.sessionId
      || failed.execution.promptIntentRequestId !== failed.execution.requestId) fail();
    if (binding.textOnly && (!supportsTextReview(JSON.parse(parent.policy_json)) || !stage.finalTextReview
      || failedGrant.allowDshFileTools || sourceGrant.allowArchiveExcerpts || failedGrant.allowArchiveExcerpts
      || failedGrant.modelRequests < 1)) fail();
    if (fileRetirement && (source.execution.queue?.state !== 'done' || !failedGrant.allowDshFileTools
      || sourceGrant.grantHandoffId !== source.id || failedGrant.grantHandoffId !== failed.id)) fail();
    // The continuation task request and the DSH execution request have distinct IDs.
    executorTerminal = store.db.prepare(`SELECT event_json FROM workbench_goal_workflow_continuation_events
      WHERE grant_id=? AND task_handoff_id=? AND task_request_id=? AND session_id=? AND event_type='task-terminal-completed'`).all(
      executorGrantId, source.id, sourceTask.request_id, binding.sourceSessionId);
    if (!executorTerminal.some((row) => {
      const event = JSON.parse(row.event_json);
      return event.sourceExecutionRequestId === binding.sourceRequestId && event.resultDigest === hash(source.execution.result);
    })) fail();
  }
  const terminal = store.db.prepare(`SELECT event_json FROM workbench_goal_workflow_continuation_events
    WHERE grant_id=? AND task_handoff_id=? AND task_request_id=? AND session_id=? AND event_type=?`).all(
    parent.grant_id, failed.id, failedTask.request_id, failed.execution.sessionId,
    unrecorded ? 'task-terminal-completed' : 'task-terminal-failed');
  // Earlier builds only saved the exact completed turn and finished queue row for an unrecorded text review.
  if ((!unrecorded || terminal.length) && !terminal.some((row) => JSON.parse(row.event_json).sourceExecutionRequestId === failed.execution.requestId)) fail();
  return { sourceExecution: source.execution, sourceSnapshot: source.snapshot, failedExecution: failed.execution,
    failedSnapshot: failed.snapshot, sourceTask, failedTask, parent, sourceGrant, failedGrant, terminal,
    ...(unrecorded ? { completedReviewQueue: queue } : {}),
    ...(executorParent || binding.textOnly || fileRetirement ? { executorParent, executorTerminal } : {}),
    sourceChoice: store.getManagedSessionExecutionChoice(source.id), failedChoice: store.getManagedSessionExecutionChoice(failed.id) };
}

export function ownerReturnedRecoveredReview(step, recovery) {
  const owner = step?.review;
  const accepted = owner?.history?.at(-1);
  return recovery.textOnly && step?.id === recovery.stepId && step.status === 'rework'
    && owner?.ownerDeliveryReturn === true && owner.decision === 'rework' && owner.reviewedBy?.source === 'owner'
    && owner.attempt === recovery.attempt && owner.resultDigest === recovery.resultDigest
    && accepted?.decision === 'accept' && accepted.reviewedBy?.source === 'agent'
    && accepted.attempt === owner.attempt && accepted.resultDigest === owner.resultDigest
    && accepted.reviewTask?.handoffId === recovery.handoffId ? accepted : null;
}

// Used again by trusted model/tool gates and by file acceptance, not just by the Owner button.
export function verifyFailedReviewRecoveryBinding(store, policy, handoffId, { checkFiles = true, allowDecided = false, allowOwnerReturned = false } = {}) {
  const b = policy?.failedReviewRecovery;
  if (!b || b.version !== 1 || b.handoffId !== handoffId || b.additionalDispatches !== 1
    || !Number.isSafeInteger(b.additionalModelRequests) || b.additionalModelRequests < 1
    || b.additionalModelRequests > (b.textOnly ? 1 : 4)) fail();
  const row = store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(policy.rootHandoffId);
  const plan = row && JSON.parse(row.workflow_json);
  const step = plan?.steps?.find((s) => s.id === b.stepId);
  const assignment = store.db.prepare(`SELECT * FROM workbench_goal_workflow_reviews WHERE root_handoff_id=? AND step_id=?
    ORDER BY attempt DESC, review_round DESC LIMIT 1`).get(policy.rootHandoffId, b.stepId);
  const ownerReturned = allowOwnerReturned && ownerReturnedRecoveredReview(step, b);
  const review = ownerReturned || step?.review;
  const recorded = allowDecided && ['submitted', 'accepted', 'rework'].includes(step?.status)
    && ['accept', 'rework', 'pending_verification', 'check_failed'].includes(review?.decision) && review?.reviewTask?.handoffId === handoffId;
  if (!step || !(step.status === 'submitted' && !step.review || recorded) || step.attempt !== b.attempt || step.childHandoffId !== b.sourceHandoffId
    || hash(step.result) !== b.resultDigest || step.attempts?.at(-1)?.resultDigest !== b.resultDigest
    || assignment?.review_handoff_id !== handoffId || assignment.review_round !== b.reviewRound
    || assignment.reviewer_agent_id !== b.reviewerAgentId || assignment.result_digest !== b.resultDigest
    || hash(readFailedReviewRecoverySourceEvidence(store, b)) !== b.sourceEvidenceDigest) fail();
  const original = JSON.parse(store.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(b.sourceGrantId).policy_json);
  if (JSON.stringify(policy.fileTools) !== JSON.stringify(original.fileTools)
    || JSON.stringify(step.requiredFiles) !== JSON.stringify(original.plan.find((s) => s.id === b.stepId)?.requiredFiles)) fail();
  if (b.routeChange) {
    const originalReviewer = original.participants?.[b.reviewerAgentId];
    const reviewer = policy.participants?.[b.reviewerAgentId];
    if (!b.textOnly || !originalReviewer || !reviewer || !supportsDefaultRouteChange(original, originalReviewer, reviewer)
      || !supportsDefaultRouteChange(policy, originalReviewer, reviewer) || !b.routeChange.previous || !b.routeChange.next
      || hash(b.routeChange.previous) !== hash(participantRoute(originalReviewer))
      || hash(b.routeChange.next) !== hash(participantRoute(reviewer))
      || hash(policy.participants) !== hash({ ...original.participants,
        [b.reviewerAgentId]: { ...originalReviewer, ...participantRoute(reviewer) } })) fail();
  } else if (hash(policy.participants) !== hash(original.participants)) fail();
  if (b.textOnly) {
    if (!supportsTextReview(policy) || step.executionKind !== 'local_text' || step.requiredFiles?.length || b.files !== undefined
      || !supportsTextReview(original)) fail();
  } else if (checkFiles && hash(snapshotFailedReviewFiles({ root: policy.fileTools.selection.workspaceCanonicalPath, requiredFiles: step.requiredFiles })) !== hash(b.files)) fail();
  return true;
}

// Queue acceptance is not a launch. Derive live status without replaying the dispatch.
export function failedReviewRecoveryStatus(store, row) {
  const b = JSON.parse(row.policy_json).failedReviewRecovery;
  const task = taskFor(store, b.handoffId);
  const execution = store.getHandoff(b.handoffId)?.execution;
  if (row.status === 'cancelled' || execution?.status === 'cancelled') return 'cancelled';
  if (task?.activation_state === 'unknown' || execution?.status === 'interrupted') return 'blocked';
  if (task?.activation_state === 'queued') {
    if (execution?.sessionId && execution?.requestId && ['starting','running','completed','failed'].includes(execution.status)) return 'started';
    return row.status === 'active' && row.expires_at > Date.now() && execution?.status === 'queued' && execution.queue?.state === 'queued' ? 'queued' : 'blocked';
  }
  return task?.activation_state === 'started' ? 'started' : task?.activation_state === 'claimed' ? 'starting'
    : row.reason === 'failed-review-recovery-approved' ? 'approved' : 'blocked';
}

export function createFailedReviewRecovery({ store, workflow, resolveRoute, issueNativeAuthorization, startHandoff, isOwnerAction = () => false, workspaceMatches = () => false }) {
  // Recovery receipts share the existing append-only continuation event history.
  function readPreviewState({ handoffId, stepId }, route) {
    const root = store.getHandoff(handoffId);
    const plan = workflow.get(handoffId);
    const step = plan?.steps?.find((s) => s.id === stepId);
    const parent = latest(store, handoffId);
    const policy = parent && JSON.parse(parent.policy_json);
    const assignment = step?.reviewAssignment;
    if (!root || plan?.status !== 'active' || !step || step.status !== 'submitted' || step.review
      || !assignment || !parent || policy.failedReviewRecovery
      || goalWorkflowPlanDigest(plan) !== parent.plan_digest || hash(root.snapshot) !== policy.snapshotDigest
      || policy.deferDiscoveryUntilClaim
      || step.attempts?.at(-1)?.discoveryEvidence) fail();
    const textOnly = step.executionKind === 'local_text' && !step.requiredFiles?.length && supportsTextReview(policy);
    const unrecordedTextReview = textOnly && assignment.status === 'completed' && parent.reason === 'independent-review-did-not-accept';
    if (assignment.status !== 'failed' && !unrecordedTextReview) fail();
    if (!textOnly && (!step.requiredFiles?.length || policy.fileTools?.version !== 1)) fail();
    if (store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=?
      AND status IN ('launch_claimed','queued','running','unknown','failed','cancelled') LIMIT 1`).get(handoffId)) fail();
    const source = store.getHandoff(step.childHandoffId);
    const originalReviewer = policy.participants?.[assignment.reviewerAgentId];
    const participant = participantFor(store, assignment.reviewerAgentId, route);
    if (!originalReviewer) fail();
    const previousRoute = participantRoute(originalReviewer);
    const nextRoute = participantRoute(participant);
    const routeChange = hash(previousRoute) !== hash(nextRoute);
    if (routeChange && (!textOnly || !supportsDefaultRouteChange(policy, originalReviewer, participant))) fail();
    if (hash({ ...originalReviewer, ...nextRoute, roles: ['reviewer'] }) !== hash(participant)) fail();
    const binding = { version: 1, rootHandoffId: handoffId, stepId, attempt: step.attempt,
      reviewRound: (assignment.reviewRound ?? 1) + 1, sourceReviewHandoffId: assignment.handoffId,
      sourceGrantId: parent.grant_id, sourceHandoffId: source?.id, sourceSessionId: source?.execution.sessionId,
      sourceRequestId: source?.execution.requestId, reviewerAgentId: assignment.reviewerAgentId,
      resultDigest: assignment.resultDigest, usedModelRequests: parent.model_requests, usedDispatches: parent.dispatches,
      ...(textOnly ? { textOnly: true } : {}),
      ...(unrecordedTextReview ? { unrecordedTextReview: true } : {}),
      ...(routeChange ? { routeChange: { previous: previousRoute, next: nextRoute } } : {}) };
    if (hash(step.result) !== binding.resultDigest || step.attempts?.at(-1)?.resultDigest !== binding.resultDigest) fail();
    const submittedBy = step.result?.submittedBy;
    if (submittedBy?.source === 'workflow-continuation' && submittedBy.grantId !== parent.grant_id) {
      if (typeof submittedBy.grantId !== 'string' || !submittedBy.grantId) fail();
      binding.sourceExecutorGrantId = submittedBy.grantId;
    }
    if (!textOnly && source && [source.id, assignment.handoffId].some(id => {
      const authorization = store.getNativeTextAuthorization(id);
      return authorization && !authorization.revokedAt;
    })) binding.retireTerminalFileAuthorizations = true;
    const evidence = readFailedReviewRecoverySourceEvidence(store, binding, { allowTerminalAuthorizationRetirement: true });
    if (!textOnly) {
      const sourceChoice = store.getManagedSessionExecutionChoice(source.id);
      const selection = policy.fileTools.selection;
      if (workspaceMatches(selection) !== true) fail();
      if (!sourceChoice || sourceChoice.nativeSessionSettingsInvalid || sourceChoice.nativeAuthorizationId !== evidence.sourceGrant.authorizationId
        || sourceChoice.nativeSessionSettings?.nativeAuthorizationId !== evidence.sourceGrant.authorizationId
        || !['workspaceId','workspacePath','workspaceCanonicalPath','permissionPreset'].every((key) => sourceChoice.nativeSessionSettings?.[key] === selection[key])
        || JSON.stringify(sourceChoice.nativeSessionSettings?.presetSpec) !== JSON.stringify(selection.presetSpec)) fail();
      binding.files = snapshotFailedReviewFiles({ root: selection.workspaceCanonicalPath, requiredFiles: step.requiredFiles });
    }
    binding.sourceEvidenceDigest = hash(evidence);
    return { ...binding, participant, planDigest: parent.plan_digest, policy, parentStamp: hash(parent),
      maxAdditionalModelRequests: textOnly ? 1 : 4, maxAdditionalDispatches: 1 };
  }
  function owner() { if (isOwnerAction() !== true) throw new Error('failed-review-recovery-owner-required'); }
  async function preview(input) {
    owner();
    const assignment = workflow.get(input.handoffId)?.steps?.find((s) => s.id === input.stepId)?.reviewAssignment;
    if (!assignment) fail();
    const route = await resolveRoute(assignment.reviewerAgentId);
    if (!route?.provider || !route?.model || !route?.modelSelection) fail();
    const state = readPreviewState(input, route);
    return { ...state, previewDigest: hash(state) };
  }
  function publicRecovery(row) {
    const b = JSON.parse(row.policy_json).failedReviewRecovery;
    return { recoveryId: b.recoveryId, rootHandoffId: row.root_handoff_id, handoffId: b.handoffId,
      status: failedReviewRecoveryStatus(store, row),
      additionalModelRequests: b.additionalModelRequests, maxDispatches: 1, expiresAt: row.expires_at,
      ...(b.textOnly ? { textOnly: true } : {}),
      ...(b.routeChange ? { routeChange: b.routeChange } : {}) };
  }
  async function approve(input) {
    owner();
    const previous = latest(store, input.handoffId);
    const previousBinding = previous && JSON.parse(previous.policy_json).failedReviewRecovery;
    if (previousBinding?.previewDigest === input.expectedPreviewDigest) {
      if (previousBinding.additionalModelRequests !== input.maxModelRequests || previous.expires_at !== input.expiresAt) fail();
      return publicRecovery(previous);
    }
    let current;
    try { current = await preview(input); }
    catch (error) {
      const raced = latest(store, input.handoffId);
      const binding = raced && JSON.parse(raced.policy_json).failedReviewRecovery;
      if (binding?.previewDigest === input.expectedPreviewDigest && binding.additionalModelRequests === input.maxModelRequests
        && raced.expires_at === input.expiresAt) return publicRecovery(raced);
      throw error;
    }
    const raced = latest(store, input.handoffId);
    const racedBinding = raced && JSON.parse(raced.policy_json).failedReviewRecovery;
    if (racedBinding?.previewDigest === input.expectedPreviewDigest && racedBinding.additionalModelRequests === input.maxModelRequests
      && raced.expires_at === input.expiresAt) return publicRecovery(raced);
    if (current.previewDigest !== input.expectedPreviewDigest) fail();
    if (!Number.isSafeInteger(input.maxModelRequests) || input.maxModelRequests < 1 || input.maxModelRequests > current.maxAdditionalModelRequests
      || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= Date.now() || input.expiresAt > Date.now() + 86400000) {
      throw new Error('failed-review-recovery-bounds-invalid');
    }
    const recoveryId = randomUUID();
    const requestId = randomUUID();
    const grantId = randomUUID();
    const now = new Date().toISOString();
    const b = { ...current, recoveryId, requestId, previewDigest: current.previewDigest,
      additionalModelRequests: input.maxModelRequests, additionalDispatches: 1 };
    delete b.policy; delete b.parentStamp; delete b.participant; delete b.maxAdditionalModelRequests; delete b.maxAdditionalDispatches;
    const policy = { ...current.policy, failedReviewRecovery: b };
    if (b.routeChange) {
      policy.participants = { ...policy.participants,
        [b.reviewerAgentId]: { ...policy.participants[b.reviewerAgentId], ...b.routeChange.next } };
    }
    const reserve = () => workflow.reserveFailedReviewRound(input.handoffId, input.stepId, {
      sourceReviewHandoffId: current.sourceReviewHandoffId, expectedResultDigest: current.resultDigest,
      reviewRound: current.reviewRound, requestId, reviewerAgentId: current.reviewerAgentId, grantId,
      ...(current.unrecordedTextReview ? { unrecordedTextReview: true } : {}),
    }, ({ handoff }) => {
      if (hash(latest(store,input.handoffId)) !== current.parentStamp
        || hash(readFailedReviewRecoverySourceEvidence(store,b)) !== b.sourceEvidenceDigest
        || !b.textOnly && hash(snapshotFailedReviewFiles({root: policy.fileTools.selection.workspaceCanonicalPath,requiredFiles: current.policy.plan.find((s) => s.id === input.stepId).requiredFiles})) !== hash(b.files)) fail();
      b.handoffId = handoff.id;
      store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
        (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,reason,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,'paused','failed-review-recovery-approved',?,?)`).run(grantId, input.handoffId,
        current.planDigest, JSON.stringify(policy), input.expiresAt, current.usedDispatches + 1, current.usedDispatches,
        current.usedModelRequests + input.maxModelRequests, current.usedModelRequests, now, now);
      store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks
        (request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,review_round,role,agent_id,pending_only,status)
        VALUES (?,?,?,?,?,?,?,'reviewer',?,1,'queued')`).run(requestId,handoff.id,input.handoffId,grantId,input.stepId,current.attempt,current.reviewRound,current.reviewerAgentId);
      store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_events
        (event_key,root_handoff_id,grant_id,task_handoff_id,task_request_id,event_type,event_json,created_at)
        VALUES (?,?,?,?,?,'failed-review-recovery-approved',?,?)`).run(recoveryId,input.handoffId,grantId,handoff.id,requestId,JSON.stringify(b),now);
    });
    store.transaction(() => {
      const confirmed = readPreviewState(input, current.participant);
      if (hash(confirmed) !== current.previewDigest) fail();
      if (b.textOnly || b.retireTerminalFileAuthorizations) {
        const evidence = readFailedReviewRecoverySourceEvidence(store, b, { allowTerminalAuthorizationRetirement: true });
        if (hash(evidence) !== b.sourceEvidenceDigest) fail();
        for (const [handoffId, authorization] of [[b.sourceHandoffId, evidence.sourceGrant], [b.sourceReviewHandoffId, evidence.failedGrant]]) {
          if (!authorization.revokedAt && !store.revokeNativeTextAuthorization(handoffId, authorization.authorizationId).revoked) fail();
        }
        b.sourceEvidenceDigest = hash(readFailedReviewRecoverySourceEvidence(store, b));
      }
      reserve();
    });
    return publicRecovery(latest(store, input.handoffId));
  }
  function recordStartEvent(row, binding, type, details) {
    store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_events
      (event_key,root_handoff_id,grant_id,task_handoff_id,task_request_id,event_type,event_json,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(`${binding.recoveryId}:${type}`,row.root_handoff_id,row.grant_id,binding.handoffId,
      binding.requestId,`failed-review-recovery-${type}`,JSON.stringify(details),new Date().toISOString());
  }
  async function start({ recoveryId }) {
    owner();
    const event = store.db.prepare(`SELECT grant_id FROM workbench_goal_workflow_continuation_events
      WHERE event_key=? AND event_type='failed-review-recovery-approved'`).get(recoveryId);
    let row = event && store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(event.grant_id);
    if (!row) fail();
    const policy = JSON.parse(row.policy_json), b = policy.failedReviewRecovery;
    if (b.recoveryId !== recoveryId || latest(store,row.root_handoff_id)?.grant_id !== row.grant_id) fail();
    const task = taskFor(store,b.handoffId);
    if (task?.activation_state) return publicRecovery(row); // Never replay a consumed/uncertain start.
    if (!b.textOnly && workspaceMatches(policy.fileTools.selection) !== true) fail();
    const participant = policy.participants[b.reviewerAgentId];
    const route = await resolveRoute(b.reviewerAgentId);
    if (JSON.stringify(participantFor(store,b.reviewerAgentId,route)) !== JSON.stringify({ ...participant, roles: ['reviewer'] })) fail();
    if (taskFor(store,b.handoffId)?.activation_state) return publicRecovery(row);
    store.transaction(() => {
      verifyFailedReviewRecoveryBinding(store,policy,b.handoffId);
      row = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(row.grant_id);
      const child = store.getHandoff(b.handoffId);
      if (row.status !== 'paused' || row.reason !== 'failed-review-recovery-approved' || row.expires_at <= Date.now()
        || child?.execution.status !== 'pending' || child.execution.sessionId || child.execution.requestId || child.execution.promptIntentAt || child.execution.queue) fail();
      const claimed = store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET activation_state='claimed',activation_claim_id=?
        WHERE handoff_id=? AND pending_only=1 AND status='queued' AND activation_state IS NULL`).run(recoveryId,b.handoffId);
      if (Number(claimed.changes) !== 1) fail();
      recordStartEvent(row,b,'start-claimed',{recoveryId,additionalModelRequests:b.additionalModelRequests,additionalDispatches:1});
      store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='active',reason='failed-review-recovery-starting',dispatches=dispatches+1,updated_at=? WHERE grant_id=?`).run(new Date().toISOString(),row.grant_id);
    });
    let authorizationId = null;
    try {
      row = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(row.grant_id);
      const handoff = store.getHandoff(b.handoffId);
      const grant = { grantId: row.grant_id, expiresAt: row.expires_at, maxModelRequests: b.additionalModelRequests, policy };
      const issued = await issueNativeAuthorization({ handoff, grant, participant, goalWorkflowStage: {
        grantId: row.grant_id, rootHandoffId: row.root_handoff_id, parentStatus: row.status, parentExpiresAt: row.expires_at,
        parentMaxDispatches: row.max_dispatches, parentDispatches: row.dispatches, parentMaxModelRequests: row.max_model_requests,
        parentModelRequests: row.model_requests, parentPolicyJson: row.policy_json, parentUpdatedAt: row.updated_at,
        requestId: task.request_id, handoffId: handoff.id, stepId: task.step_id, attempt: task.attempt, role: 'reviewer', agentId: task.agent_id,
        taskStatus: 'queued', priorAuthorizationId: null, participant } });
      authorizationId = issued?.authorizationId;
      if (!authorizationId) fail();
      verifyFailedReviewRecoveryBinding(store,policy,handoff.id);
      if (store.db.prepare('SELECT status FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(row.grant_id)?.status !== 'active') fail();
      store.db.prepare('UPDATE workbench_goal_workflow_continuation_tasks SET authorization_id=? WHERE handoff_id=? AND activation_claim_id=?').run(authorizationId,handoff.id,recoveryId);
      if (!b.textOnly) store.chooseNewSessionForHandoff(handoff.id, { ...policy.fileTools.selection,
        permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' } });
      await startHandoff(handoff.id);
      const launched = store.getHandoff(handoff.id);
      const settledParent = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(row.grant_id);
      if (settledParent.status === 'cancelled') {
        store.revokeNativeTextAuthorization(handoff.id,authorizationId);
        return publicRecovery(settledParent);
      }
      if (launched?.execution.status === 'queued' && launched.execution.queue?.state === 'queued'
        && !launched.execution.sessionId && !launched.execution.requestId && !launched.execution.promptIntentAt) {
        store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET activation_state='queued',pending_only=0,status='queued'
          WHERE handoff_id=? AND activation_claim_id=? AND activation_state='claimed'`).run(handoff.id,recoveryId);
        recordStartEvent(row,b,'queued',{authorizationId,queueState:'queued'});
        return publicRecovery(store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(row.grant_id));
      }
      if (!['starting','running','completed','failed'].includes(launched?.execution.status) || !launched.execution.sessionId || !launched.execution.requestId) fail();
      store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET activation_state='started',pending_only=0,
        status=CASE WHEN status='completed' THEN status ELSE 'running' END,session_id=? WHERE handoff_id=? AND activation_claim_id=?`).run(launched.execution.sessionId,handoff.id,recoveryId);
      recordStartEvent(row,b,'started',{authorizationId,sessionId:launched.execution.sessionId,requestId:launched.execution.requestId});
    } catch (error) {
      if (authorizationId) store.revokeNativeTextAuthorization(b.handoffId,authorizationId);
      store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET activation_state='unknown',status='unknown' WHERE handoff_id=? AND activation_claim_id=? AND status!='cancelled'`).run(b.handoffId,recoveryId);
      store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='paused',reason='failed-review-recovery-start-unknown',updated_at=? WHERE grant_id=? AND status='active'`).run(new Date().toISOString(),row.grant_id);
      recordStartEvent(row,b,'start-unknown',{authorizationId,reason:error?.message ?? 'failed-review-recovery-start-unknown'});
      const settled = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(row.grant_id);
      if (settled.status === 'cancelled') return publicRecovery(settled);
      return { ...publicRecovery(settled), status: 'blocked', blockedReason: error?.message ?? 'failed-review-recovery-start-unknown' };
    }
    return publicRecovery(row);
  }
  return { preview, approve, start };
}
