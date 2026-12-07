import { createHash, randomUUID } from 'node:crypto';
import { goalWorkflowAgentContextDigest, goalWorkflowPlanDigest } from '../shared/goal-workflow-plan.mjs';
import { goalWorkflowTaskGoal } from '../shared/goal-workflow-acceptance.mjs';
import { verifyFailedReviewRecoveryBinding, readFailedReviewRecoverySourceEvidence } from './failed-review-recovery.mjs';
import { snapshotFailedReviewFiles } from './failed-review-files.mjs';
import { goalWorkflowRequestIdFor } from './goal-workflow.mjs';
import { HandoffScheduler } from './scheduler.mjs';
import { handoffSignature } from '../shared/contracts.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = () => { throw new Error('recovered-review-rework-evidence-invalid'); };
function freezeExecutionEvidence(value) {
  if(value && typeof value==='object') {for(const child of Object.values(value)) freezeExecutionEvidence(child);Object.freeze(value);}
  return value;
}
function participant(store, id, route, role) {
  const agent = store.getEnabledAgentProfile(id), org = store.getOrganizationCatalog();
  if (!agent || !route?.provider || !route?.model || !route?.modelSelection) fail();
  return { agentId: id, projectName: agent.projectName,
    instructionsDigest: createHash('sha256').update(agent.instructions ?? '').digest('hex'),
    contextDigest: goalWorkflowAgentContextDigest({ id, name: agent.name, description: agent.description, projectName: agent.projectName,
      roleLabel: agent.roleLabel ?? null, position: org.positions.find((p) => p.id === agent.positionId) ?? null,
      skills: org.skills.filter((s) => (agent.skillIds ?? []).includes(s.id)) }),
    provider: route.provider, model: route.model, modelSelection: route.modelSelection, roles: [role] };
}

// The preview entrypoints are evidence only; write operations are exposed through separate factories.
// Historical review evidence and the approval-time file baseline have distinct purposes:
// a future writer must not use the baseline as an invariant after authorized edits begin.
function createService({ store, workflow, resolveRoute, isOwnerAction = () => false, workspaceMatches = () => false, runClaimed = null, updateMaintenance = null }) {
  function read({ handoffId, stepId }, routes) {
    const root = store.getHandoff(handoffId), plan = workflow.get(handoffId);
    const step = plan?.steps?.find((s) => s.id === stepId);
    const parent = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE root_handoff_id=? ORDER BY rowid DESC LIMIT 1').get(handoffId);
    const policy = parent && JSON.parse(parent.policy_json), b = policy?.failedReviewRecovery;
    if (!root || !b || b.stepId !== stepId || policy.rootHandoffId !== handoffId || b.rootHandoffId !== handoffId
      || parent.status !== 'paused' || parent.reason !== 'independent-review-did-not-accept'
      || plan.status !== 'active' || step?.status !== 'rework' || step.review?.decision !== 'rework'
      || goalWorkflowPlanDigest(plan) !== parent.plan_digest || hash(root.snapshot) !== policy.snapshotDigest) fail();
    verifyFailedReviewRecoveryBinding(store, policy, b.handoffId, { allowDecided: true });
    const review = store.getHandoff(b.handoffId), source = store.getHandoff(b.sourceHandoffId);
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(b.handoffId);
    const native = store.getNativeTextAuthorization(b.handoffId);
    const queue = store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(b.handoffId);
    const proof = step.review.reviewTask, execution = review?.execution;
    if (!execution || execution.status !== 'completed' || !execution.result || !execution.sessionId || !execution.requestId
      || task?.status !== 'completed' || task.root_handoff_id !== handoffId || task.pending_only !== 0 || task.grant_id !== parent.grant_id || task.role !== 'reviewer'
      || task.agent_id !== b.reviewerAgentId || task.step_id !== stepId || task.attempt !== b.attempt || task.review_round !== b.reviewRound
      || task.activation_state !== 'started' || task.activation_claim_id !== b.recoveryId || task.session_id !== execution.sessionId
      || queue?.state !== 'done' || !native?.revokedAt || native.authorizationId !== task.authorization_id
      || native.employeeId !== review.agentId || native.handoffId !== review.id || !native.allowDshFileTools
      || native.goalWorkflowStage?.rootHandoffId !== handoffId || native.goalWorkflowStage?.handoffId !== review.id
      || native.goalWorkflowStage?.requestId !== task.request_id || native.goalWorkflowStage?.agentId !== review.agentId
      || native.goalWorkflowStage?.grantId !== parent.grant_id || native.goalWorkflowStage?.role !== 'reviewer'
      || native.goalWorkflowStage?.stepId !== stepId || native.goalWorkflowStage?.attempt !== b.attempt
      || execution.promptIntentAuthorizationId !== native.authorizationId || execution.promptIntentSessionId !== execution.sessionId
      || execution.promptIntentRequestId !== execution.requestId || proof?.handoffId !== b.handoffId
      || proof.sessionId !== execution.sessionId || proof.requestId !== execution.requestId || proof.reviewerAgentId !== b.reviewerAgentId
      || review.agentId !== b.reviewerAgentId || source.agentId === review.agentId) fail();
    if (store.db.prepare("SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=? AND status NOT IN ('completed') LIMIT 1").get(handoffId)) fail();
    const selection = policy.fileTools?.selection;
    if (!selection || workspaceMatches(selection) !== true) fail();
    const participants = { executor: participant(store, source.agentId, routes.executor, 'executor'), reviewer: participant(store, review.agentId, routes.reviewer, 'reviewer') };
    for (const [role, current] of Object.entries(participants)) {
      const prior = policy.participants?.[current.agentId];
      if (!prior || JSON.stringify({ ...prior, roles: [role] }) !== JSON.stringify(current)) fail();
    }
    const historicalReviewEvidence = { rootHandoffId: handoffId, parentGrantId: parent.grant_id, recoveryId: b.recoveryId,
      sourceHandoffId: source.id, reviewHandoffId: review.id, stepId, attempt: b.attempt, reviewRound: b.reviewRound,
      resultDigest: b.resultDigest, review: step.review, execution, task, native, sourceEvidenceDigest: b.sourceEvidenceDigest };
    return { version: 1, allowed: true, historicalReviewEvidence, historicalReviewDigest: hash(historicalReviewEvidence),
      parentDigest: hash(parent), planDigest: parent.plan_digest, participants, workspaceSelection: selection,
      approvalFileBaseline: snapshotFailedReviewFiles({ root: selection.workspaceCanonicalPath, requiredFiles: step.requiredFiles }),
      usedModelRequests: parent.model_requests, usedDispatches: parent.dispatches,
      executorMaxAdditionalModelRequests: 4, reviewerMaxAdditionalModelRequests: 4, maxAdditionalDispatches: 2,
      requiresFreshOwnerApproval: true };
  }
  function owner() { if (isOwnerAction() !== true) throw new Error('recovered-review-rework-owner-required'); }
  async function resolve(input) {
    const plan = workflow.get(input.handoffId), step = plan?.steps?.find((s) => s.id === input.stepId);
    const worker = step && store.getHandoff(step.childHandoffId)?.agentId, reviewer = step?.review?.reviewTask?.reviewerAgentId;
    if (!worker || !reviewer || worker === reviewer) fail();
    // Detach returned routes: a caller must not mutate a previously resolved route during another await.
    return { executor: structuredClone(await resolveRoute(worker)), reviewer: structuredClone(await resolveRoute(reviewer)) };
  }
  async function preview(input) {
    owner();
    const scope = { handoffId: input.handoffId, stepId: input.stepId };
    const routes = await resolve(scope);
    owner();
    const state = read(scope, routes);
    return { ...state, previewDigest: hash(state) };
  }
  const table = 'workbench_recovered_review_rework_approvals';
  const receiptRoot = "json_extract(receipt_json, '$.binding.historicalReviewEvidence.rootHandoffId')";
  const receiptStep = "json_extract(receipt_json, '$.binding.historicalReviewEvidence.stepId')";
  const validStateId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  const revocations = 'workbench_recovered_review_rework_revocations';
  const scopes = 'workbench_recovered_review_rework_scopes';
  function ensureReceipts() {
    store.db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
      receipt_id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
      source_parent_grant_id TEXT NOT NULL UNIQUE REFERENCES workbench_goal_workflow_continuations(grant_id),
      request_digest TEXT NOT NULL, receipt_json TEXT NOT NULL, receipt_digest TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM ${table} WHERE receipt_id=NEW.receipt_id OR request_id=NEW.request_id OR source_parent_grant_id=NEW.source_parent_grant_id)
      BEGIN SELECT RAISE(ABORT,'rework-approval-append-only'); END;
    CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT,'rework-approval-append-only'); END;
    CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT,'rework-approval-append-only'); END;`);
  }
  function exists() { return Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)); }
  function publicReceipt(row) {
    const receipt = JSON.parse(row.receipt_json);
    if (hash(receipt) !== row.receipt_digest || receipt.receiptId !== row.receipt_id || receipt.requestId !== row.request_id
      || receipt.sourceParentGrantId !== row.source_parent_grant_id) fail();
    const revoked = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(revocations)
      ? store.db.prepare(`SELECT * FROM ${revocations} WHERE receipt_id=?`).get(receipt.receiptId) : null;
    if (revoked && revoked.receipt_digest !== row.receipt_digest) fail();
    const expired = receipt.expiresAt <= Date.now();
    return { ...receipt, expired, revoked: Boolean(revoked), revokedAt: revoked?.revoked_at ?? null,
      revocationReason: revoked?.reason ?? null, historicalStatus: receipt.status,
      notExecutable: true, executable: false, status: revoked ? 'revoked' : expired ? 'expired' : 'approval-only' };
  }
  function getState({ handoffId, stepId }) {
    owner();
    if (![handoffId, stepId].every(validStateId))
      throw new Error('rework-owner-action-input-invalid');
    const row = exists() ? store.db.prepare(`SELECT * FROM ${table}
      WHERE ${receiptRoot}=? AND ${receiptStep}=? ORDER BY rowid DESC LIMIT 1`).get(handoffId, stepId) : null;
    return { receipt: readStateReceipt(row) };
  }
  function getStates({ handoffId, stepIds }) {
    owner();
    if (!validStateId(handoffId) || !Array.isArray(stepIds) || stepIds.length < 1 || stepIds.length > 12
      || ![...stepIds].every(validStateId) || new Set(stepIds).size !== stepIds.length) {
      throw new Error('rework-owner-action-input-invalid');
    }
    const rows = exists() ? store.db.prepare(`SELECT *, ${receiptStep} AS stepId FROM ${table}
      WHERE rowid IN (SELECT MAX(rowid) FROM ${table}
        WHERE ${receiptRoot}=? AND ${receiptStep} IN (SELECT value FROM json_each(?))
        GROUP BY ${receiptStep})`).all(handoffId, JSON.stringify(stepIds)) : [];
    const byStep = new Map(rows.map(row => [row.stepId, row]));
    return { states: stepIds.map(stepId => ({ stepId, receipt: readStateReceipt(byStep.get(stepId)) })) };
  }
  function readStateReceipt(row) {
    if (!row) return null;
    const receipt = publicReceipt(row);
    const has = name => Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const scopeRow = has(scopes) && store.db.prepare(`SELECT * FROM ${scopes} WHERE receipt_id=?`).get(receipt.receiptId);
    if (scopeRow) {
      const scope = JSON.parse(scopeRow.scope_json);
      if (hash(scope) !== scopeRow.scope_digest || scope.receiptDigest !== row.receipt_digest || scope.receiptId !== receipt.receiptId) fail();
    }
    const activation = has('workbench_recovered_rework_activations') && store.db.prepare(
      'SELECT * FROM workbench_recovered_rework_activations WHERE receipt_id=?').get(receipt.receiptId);
    if (activation) {
      const binding = JSON.parse(activation.binding_json);
      if (hash(binding) !== activation.binding_digest || binding.receiptDigest !== row.receipt_digest
        || binding.receiptId !== receipt.receiptId || !scopeRow || binding.scopeDigest !== scopeRow.scope_digest) fail();
    }
    const tasks = activation ? store.db.prepare(`SELECT role,handoff_id,status,decision FROM workbench_recovered_rework_role_tasks
      WHERE activation_id=? ORDER BY role`).all(activation.activation_id).map(task => ({ role: task.role,
        handoffId: task.handoff_id, status: task.status, decision: task.decision })) : [];
    const status = receipt.revoked ? 'revoked' : activation?.status === 'finished' ? 'finished'
      : activation?.status === 'blocked' ? 'blocked' : receipt.expired ? 'expired'
        : activation ? activation.status : scopeRow ? 'reserved_not_activated' : 'approval-only';
    // Observation only: never reserve, revalidate/start, issue grants, or resume queues.
    return { receiptId: receipt.receiptId, status, expiresAt: receipt.expiresAt,
      revokedAt: receipt.revokedAt, revocationReason: receipt.revocationReason,
      additionalBudgets: receipt.additionalBudgets, binding: {
        participants: receipt.binding.participants, workspaceSelection: receipt.binding.workspaceSelection,
        approvalFileBaseline: receipt.binding.approvalFileBaseline,
        usedModelRequests: receipt.binding.usedModelRequests, usedDispatches: receipt.binding.usedDispatches,
      }, tasks, executorUsed: activation?.executor_used ?? 0, reviewerUsed: activation?.reviewer_used ?? 0 };
  }
  function replay(request) {
    if (!exists()) return null;
    const row = store.db.prepare(`SELECT * FROM ${table} WHERE request_id=?`).get(request.requestId);
    if (!row) return null;
    if (row.request_digest !== hash(request)) throw new Error('recovered-review-rework-approval-conflict');
    return publicReceipt(row); // Historical acknowledgment only, even when expired or evidence has since changed.
  }
  function bounds(request, requireFuture) {
    if (![request.handoffId,request.stepId,request.requestId].every((value) => typeof value === 'string' && value.length > 0 && value.length <= 128)
      || typeof request.expectedPreviewDigest !== 'string' || !/^[a-f0-9]{64}$/.test(request.expectedPreviewDigest ?? '')
      || ![request.executorModelRequests,request.reviewerModelRequests].every((value) => Number.isSafeInteger(value) && value >= 1 && value <= 4)
      || !Number.isSafeInteger(request.expiresAt) || request.expiresAt <= 0
      || requireFuture && (request.expiresAt <= Date.now() || request.expiresAt > Date.now() + 86_400_000)) {
      throw new Error('recovered-review-rework-approval-bounds-invalid');
    }
  }
  async function approve(input) {
    owner();
    // Capture only explicit public approval fields; no injected binding/route/skip-check option is accepted.
    const request = { handoffId: input.handoffId, stepId: input.stepId, requestId: input.requestId,
      expectedPreviewDigest: input.expectedPreviewDigest, executorModelRequests: input.executorModelRequests,
      reviewerModelRequests: input.reviewerModelRequests, expiresAt: input.expiresAt };
    bounds(request, false);
    const previous = replay(request); if (previous) return previous;
    bounds(request, true);
    const firstRoutes = await resolve(request);
    owner();
    const first = read(request, firstRoutes);
    if (hash(first) !== request.expectedPreviewDigest) fail();
    // Two observations detect route drift, but do not lock external DSH configuration.
    // A future start must resolve current routes and revalidate the full receipt again.
    const finalRoutes = await resolve(request);
    if (hash(firstRoutes) !== hash(finalRoutes)) fail();
    return store.transaction(() => {
      owner();
      const raced = replay(request); if (raced) return raced;
      bounds(request, true);
      // BEGIN IMMEDIATE locks the DB evidence; synchronous read also rechecks the file baseline.
      const confirmed = read(request, finalRoutes);
      if (hash(confirmed) !== request.expectedPreviewDigest) fail();
      ensureReceipts();
      const parent = confirmed.historicalReviewEvidence.parentGrantId;
      if (store.db.prepare(`SELECT 1 FROM ${table} WHERE source_parent_grant_id=?`).get(parent)) {
        throw new Error('recovered-review-rework-approval-conflict');
      }
      const receipt = { version: 1, receiptId: randomUUID(), requestId: request.requestId,
        sourceParentGrantId: parent, sourceParentDigest: confirmed.parentDigest,
        expectedPreviewDigest: request.expectedPreviewDigest, binding: confirmed,
        additionalBudgets: { executorModelRequests: request.executorModelRequests, reviewerModelRequests: request.reviewerModelRequests,
          maxAdditionalDispatches: 2, totalAdditionalModelRequests: request.executorModelRequests + request.reviewerModelRequests },
        expiresAt: request.expiresAt, createdAt: new Date().toISOString(),
        status: 'approval-only', notExecutable: true, executable: false, requiresSeparateStartValidation: true };
      store.db.prepare(`INSERT INTO ${table}
        (receipt_id,request_id,source_parent_grant_id,request_digest,receipt_json,receipt_digest,created_at) VALUES (?,?,?,?,?,?,?)`)
        .run(receipt.receiptId,request.requestId,parent,hash(request),JSON.stringify(receipt),hash(receipt),receipt.createdAt);
      return publicReceipt(store.db.prepare(`SELECT * FROM ${table} WHERE receipt_id=?`).get(receipt.receiptId));
    });
  }
  async function revoke(input) {
    owner();
    const receiptId = input?.receiptId;
    const reason = input?.reason === undefined ? 'Owner revoked approval receipt' : input.reason;
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason)) {
      throw new Error('recovered-review-rework-revocation-reason-invalid');
    }
    if (typeof receiptId !== 'string' || !receiptId.length || receiptId.length > 128) {
      throw new Error('recovered-review-rework-receipt-invalid');
    }
    return store.transaction(() => {
      owner();
      const receipt = exists() && store.db.prepare(`SELECT * FROM ${table} WHERE receipt_id=?`).get(receiptId);
      if (!receipt) throw new Error('recovered-review-rework-receipt-not-found');
      const current = publicReceipt(receipt); // Verify the immutable receipt before creating any schema or event.
      if (current.revoked) return current;
      store.db.exec(`CREATE TABLE IF NOT EXISTS ${revocations} (
        receipt_id TEXT PRIMARY KEY REFERENCES ${table}(receipt_id),
        revocation_id TEXT NOT NULL UNIQUE, receipt_digest TEXT NOT NULL, revoked_at TEXT NOT NULL, reason TEXT NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS ${revocations}_no_replace BEFORE INSERT ON ${revocations}
        WHEN EXISTS (SELECT 1 FROM ${revocations} WHERE receipt_id=NEW.receipt_id OR revocation_id=NEW.revocation_id)
        BEGIN SELECT RAISE(ABORT,'rework-revocation-append-only'); END;
      CREATE TRIGGER IF NOT EXISTS ${revocations}_no_update BEFORE UPDATE ON ${revocations}
        BEGIN SELECT RAISE(ABORT,'rework-revocation-append-only'); END;
      CREATE TRIGGER IF NOT EXISTS ${revocations}_no_delete BEFORE DELETE ON ${revocations}
        BEGIN SELECT RAISE(ABORT,'rework-revocation-append-only'); END;`);
      store.db.prepare(`INSERT INTO ${revocations} (receipt_id,revocation_id,receipt_digest,revoked_at,reason) VALUES (?,?,?,?,?)`)
        .run(receiptId,randomUUID(),receipt.receipt_digest,new Date().toISOString(),reason.trim());
      const stopped=store.stopRecoveredReworkActivation?.(receiptId,'revoked');
      if (!stopped && store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(scopes)) {
        const scope = store.db.prepare(`SELECT handoff_id FROM ${scopes} WHERE receipt_id=?`).get(receiptId);
        if (scope) {
          const stored = store.db.prepare(`SELECT * FROM ${scopes} WHERE receipt_id=?`).get(receiptId);
          const binding = JSON.parse(stored.scope_json);
          if (hash(binding) !== stored.scope_digest || binding.receiptId !== receiptId
            || binding.receiptDigest !== receipt.receipt_digest || binding.handoffId !== scope.handoff_id) fail();
          const child = store.getHandoff(scope.handoff_id);
          if (!child || !['pending','cancelled'].includes(child.execution.status) || child.execution.sessionId || child.execution.requestId || child.execution.promptIntentAt
            || child.execution.queue && child.execution.queue.state !== 'cancelled') throw new Error('rework-reservation-cancel-state-unsafe');
          store.db.prepare(`INSERT INTO workbench_execution_queue (handoff_id,state,requested_at)
            SELECT id,'cancelled',? FROM workbench_handoffs WHERE id=? AND execution_status='pending'
              AND execution_session_id IS NULL AND execution_request_id IS NULL AND execution_prompt_intent_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM workbench_execution_queue WHERE handoff_id=?)`).run(new Date().toISOString(),scope.handoff_id,scope.handoff_id);
        }
      }
      return publicReceipt(receipt);
    });
  }
  function startReceipt(receiptId) {
    if (typeof receiptId !== 'string' || !receiptId.length || receiptId.length > 128) {
      throw new Error('recovered-review-rework-receipt-invalid');
    }
    const row = exists() && store.db.prepare(`SELECT * FROM ${table} WHERE receipt_id=?`).get(receiptId);
    if (!row) throw new Error('recovered-review-rework-receipt-not-found');
    const receipt = publicReceipt(row);
    if (receipt.revoked || receipt.expired) throw new Error('recovered-review-rework-approval-inactive');
    const evidence = receipt.binding?.historicalReviewEvidence, budgets = receipt.additionalBudgets;
    if (receipt.version !== 1 || !evidence || evidence.parentGrantId !== receipt.sourceParentGrantId
      || receipt.sourceParentDigest !== receipt.binding.parentDigest || hash(receipt.binding) !== receipt.expectedPreviewDigest
      || !Number.isSafeInteger(evidence.attempt) || evidence.attempt < 1 || !Number.isSafeInteger(evidence.attempt + 1)
      || ![budgets?.executorModelRequests,budgets?.reviewerModelRequests].every((n) => Number.isSafeInteger(n) && n >= 1 && n <= 4)
      || budgets.maxAdditionalDispatches !== 2 || budgets.totalAdditionalModelRequests !== budgets.executorModelRequests + budgets.reviewerModelRequests) fail();
    return { row, receipt, scope: { handoffId: evidence.rootHandoffId, stepId: evidence.stepId } };
  }
  async function validateApprovedReworkForStart(input) {
    owner();
    const receiptId = input?.receiptId; // No caller-supplied attempt, route, budget, or evidence can override the stored approval.
    const initial = startReceipt(receiptId);
    const firstRoutes = await resolve(initial.scope);
    owner();
    if (hash(read(initial.scope, firstRoutes)) !== initial.receipt.expectedPreviewDigest) fail();
    const finalRoutes = await resolve(initial.scope);
    if (hash(firstRoutes) !== hash(finalRoutes)) fail();
    return store.transaction(() => {
      owner();
      const current = startReceipt(receiptId); // Includes revocation/expiry after both asynchronous route reads.
      if (current.row.receipt_digest !== initial.row.receipt_digest) fail();
      const state = read(current.scope, finalRoutes);
      if (hash(state) !== current.receipt.expectedPreviewDigest) fail();
      owner();
      if (current.receipt.expiresAt <= Date.now()) throw new Error('recovered-review-rework-approval-inactive');
      const evidence = state.historicalReviewEvidence;
      const validation = { version: 1, sourceReceiptId: receiptId, sourceReceiptDigest: current.row.receipt_digest,
        sourceParentGrantId: current.receipt.sourceParentGrantId, expectedPreviewDigest: current.receipt.expectedPreviewDigest,
        target: { rootHandoffId: evidence.rootHandoffId, stepId: evidence.stepId, sourceAttempt: evidence.attempt, targetAttempt: evidence.attempt + 1 },
        additionalBudgets: current.receipt.additionalBudgets, expiresAt: current.receipt.expiresAt,
        validatedAt: new Date().toISOString(), status: 'validated_not_started', executable: false, notExecutable: true,
        requiresAtomicStartClaim: true };
      return { ...validation, validationDigest: hash(validation) };
    });
  }
  function reserved(receiptId) {
    if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(scopes)) return null;
    const row = store.db.prepare(`SELECT * FROM ${scopes} WHERE receipt_id=?`).get(receiptId);
    if (!row) return null;
    const approval = store.db.prepare(`SELECT * FROM ${table} WHERE receipt_id=?`).get(receiptId);
    if (!approval) fail();
    const receipt = publicReceipt(approval), scope = JSON.parse(row.scope_json);
    if (hash(scope) !== row.scope_digest || scope.receiptId !== receiptId || scope.handoffId !== row.handoff_id || scope.receiptDigest !== approval.receipt_digest) fail();
    const handoff = store.getHandoff(row.handoff_id), plan = workflow.get(scope.target.rootHandoffId);
    const step = plan?.steps?.find((s) => s.id === scope.target.stepId), prior = step?.attempts?.find((a) => a.attempt === scope.target.sourceAttempt);
    if (!handoff || !['pending','cancelled'].includes(handoff.execution.status) || handoff.execution.sessionId || handoff.execution.requestId
      || handoff.execution.promptIntentAt || handoff.agentId !== scope.workerAgentId
      || step?.attempt !== scope.target.targetAttempt || step.childHandoffId !== row.handoff_id
      || prior?.resultDigest !== receipt.binding.historicalReviewEvidence.resultDigest
      || hash(prior.review) !== hash(receipt.binding.historicalReviewEvidence.review)) fail();
    return { ...scope, status: receipt.revoked || handoff.execution.status === 'cancelled' ? 'cancelled'
      : receipt.expired ? 'expired' : 'reserved_not_activated', executable: false, notExecutable: true, requiresSeparateActivation: true };
  }
  async function reserveApprovedRework(input) {
    owner(); const receiptId = input?.receiptId;
    if (typeof receiptId !== 'string' || !receiptId.length || receiptId.length > 128) throw new Error('recovered-review-rework-receipt-invalid');
    const previous = reserved(receiptId); if (previous) return previous;
    const initial = startReceipt(receiptId);
    const firstRoutes = await resolve(initial.scope); owner();
    const raced = reserved(receiptId); if (raced) return raced;
    if (hash(read(initial.scope, firstRoutes)) !== initial.receipt.expectedPreviewDigest) fail();
    const finalRoutes = await resolve(initial.scope);
    if (hash(firstRoutes) !== hash(finalRoutes)) fail();
    owner(); const settled = reserved(receiptId); if (settled) return settled;
    const target = initial.receipt.binding.historicalReviewEvidence;
    try {
      workflow.reserveApprovedReworkHandoff({ handoffId: target.rootHandoffId, stepId: target.stepId, sourceAttempt: target.attempt,
        assigneeId: initial.receipt.binding.participants.executor.agentId, receiptId }, ({ handoff, requestId, attempt }) => {
        owner(); const current = startReceipt(receiptId);
        if (current.row.receipt_digest !== initial.row.receipt_digest || hash(read(current.scope, finalRoutes)) !== current.receipt.expectedPreviewDigest) fail();
        owner();
        if (current.receipt.expiresAt <= Date.now()) throw new Error('recovered-review-rework-approval-inactive');
        store.db.exec(`CREATE TABLE IF NOT EXISTS ${scopes} (
          receipt_id TEXT PRIMARY KEY REFERENCES ${table}(receipt_id), handoff_id TEXT UNIQUE NOT NULL REFERENCES workbench_handoffs(id),
          scope_json TEXT NOT NULL, scope_digest TEXT NOT NULL, created_at TEXT NOT NULL
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS ${scopes}_no_replace BEFORE INSERT ON ${scopes}
          WHEN EXISTS (SELECT 1 FROM ${scopes} WHERE receipt_id=NEW.receipt_id OR handoff_id=NEW.handoff_id)
          BEGIN SELECT RAISE(ABORT,'rework-scope-append-only'); END;
        CREATE TRIGGER IF NOT EXISTS ${scopes}_no_update BEFORE UPDATE ON ${scopes}
          BEGIN SELECT RAISE(ABORT,'rework-scope-append-only'); END;
        CREATE TRIGGER IF NOT EXISTS ${scopes}_no_delete BEFORE DELETE ON ${scopes}
          BEGIN SELECT RAISE(ABORT,'rework-scope-append-only'); END;`);
        const scope = { version: 1, receiptId, receiptDigest: current.row.receipt_digest, handoffId: handoff.id, requestId,
          sourceParentGrantId: current.receipt.sourceParentGrantId, expectedPreviewDigest: current.receipt.expectedPreviewDigest,
          target: { rootHandoffId: target.rootHandoffId, stepId: target.stepId, sourceAttempt: target.attempt, targetAttempt: attempt },
          workerAgentId: current.receipt.binding.participants.executor.agentId, reviewerAgentId: current.receipt.binding.participants.reviewer.agentId,
          additionalBudgets: current.receipt.additionalBudgets, expiresAt: current.receipt.expiresAt, createdAt: new Date().toISOString(),
          status: 'reserved_not_activated', executable: false, notExecutable: true, requiresSeparateActivation: true };
        store.db.prepare(`INSERT INTO ${scopes} (receipt_id,handoff_id,scope_json,scope_digest,created_at) VALUES (?,?,?,?,?)`)
          .run(receiptId,handoff.id,JSON.stringify(scope),hash(scope),scope.createdAt);
        return { receiptId };
      });
    } catch (error) {
      owner();
      const winner = reserved(receiptId); if (winner) return winner;
      throw error;
    }
    return reserved(receiptId);
  }
  function readReservedActivation(receiptId, routes, live = null) {
    const approved = startReceipt(receiptId), receipt = approved.receipt;
    const stored = store.db.prepare(`SELECT * FROM ${scopes} WHERE receipt_id=?`).get(receiptId);
    const scope = stored && JSON.parse(stored.scope_json), historic = receipt.binding.historicalReviewEvidence;
    if (!scope || scope.version !== 1 || scope.status !== 'reserved_not_activated' || scope.executable !== false
      || hash(scope) !== stored.scope_digest || scope.receiptDigest !== approved.row.receipt_digest || scope.receiptId !== receiptId
      || scope.handoffId !== stored.handoff_id || scope.sourceParentGrantId !== receipt.sourceParentGrantId
      || scope.expectedPreviewDigest !== receipt.expectedPreviewDigest || scope.expiresAt !== receipt.expiresAt
      || hash(scope.additionalBudgets) !== hash(receipt.additionalBudgets) || scope.workerAgentId !== receipt.binding.participants.executor.agentId
      || scope.reviewerAgentId !== receipt.binding.participants.reviewer.agentId || scope.workerAgentId === scope.reviewerAgentId
      || scope.target.rootHandoffId !== historic.rootHandoffId || scope.target.stepId !== historic.stepId
      || scope.target.sourceAttempt !== historic.attempt || scope.target.targetAttempt !== historic.attempt + 1) fail();
    const parent = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE root_handoff_id=? ORDER BY rowid DESC LIMIT 1').get(historic.rootHandoffId);
    const policy = parent && JSON.parse(parent.policy_json), recovery = policy?.failedReviewRecovery;
    const root = store.getHandoff(historic.rootHandoffId), plan = workflow.get(historic.rootHandoffId);
    const step = plan?.steps?.find((item) => item.id === historic.stepId);
    const prior = step?.attempts?.find((attempt) => attempt.attempt === historic.attempt), current = step?.attempts?.at(-1);
    if (!parent || parent.grant_id !== receipt.sourceParentGrantId || hash(parent) !== receipt.sourceParentDigest
      || parent.status !== 'paused' || parent.reason !== 'independent-review-did-not-accept' || !recovery
      || recovery.recoveryId !== historic.recoveryId || recovery.sourceEvidenceDigest !== historic.sourceEvidenceDigest
      || !(live ? ['active','complete'] : ['active']).includes(plan?.status) || goalWorkflowPlanDigest(plan) !== receipt.binding.planDigest
      || hash(root?.snapshot) !== policy.snapshotDigest || (!live && (step?.status !== 'dispatched' || step.result || step.review))
      || step.attempt !== scope.target.targetAttempt || step.childHandoffId !== scope.handoffId || step.assigneeId !== scope.workerAgentId
      || current?.attempt !== scope.target.targetAttempt || current.childHandoffId !== scope.handoffId || current.assigneeId !== scope.workerAgentId
      || (!live && current.status !== 'dispatched') || current.dispatchedBy?.source !== 'approved-rework-reservation' || current.dispatchedBy.receiptId !== receiptId
      || prior?.status !== 'rework' || prior.childHandoffId !== historic.sourceHandoffId || prior.assigneeId !== scope.workerAgentId
      || prior.resultDigest !== historic.resultDigest || hash(prior.result) !== historic.resultDigest || hash(prior.review) !== hash(historic.review)) fail();
    if (plan.status==='complete' && (!live || live.task.role!=='reviewer' || step.status!=='accepted'
      || step.review?.decision!=='accept' || !plan.steps.every(item=>item.status==='accepted'))) fail();
    if (hash(readFailedReviewRecoverySourceEvidence(store,recovery)) !== historic.sourceEvidenceDigest) fail();
    const review = store.getHandoff(historic.reviewHandoffId);
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(historic.reviewHandoffId);
    const native = store.getNativeTextAuthorization(historic.reviewHandoffId);
    const observedHistory = { ...historic, review: prior.review, execution: review?.execution, task, native };
    const assignment = live
      ? store.db.prepare('SELECT * FROM workbench_goal_workflow_reviews WHERE root_handoff_id=? AND step_id=? AND attempt=? ORDER BY review_round DESC LIMIT 1').get(historic.rootHandoffId,historic.stepId,historic.attempt)
      : store.db.prepare('SELECT * FROM workbench_goal_workflow_reviews WHERE root_handoff_id=? AND step_id=? ORDER BY attempt DESC,review_round DESC LIMIT 1').get(historic.rootHandoffId,historic.stepId);
    if (hash(observedHistory) !== receipt.binding.historicalReviewDigest || hash(historic) !== receipt.binding.historicalReviewDigest
      || review?.execution.status !== 'completed' || review.execution.queue?.state !== 'done' || !native?.revokedAt || task?.status !== 'completed'
      || hash(review.snapshot) !== native.snapshotDigest
      || store.db.prepare('SELECT request_id FROM workbench_handoffs WHERE id=?').get(historic.reviewHandoffId)?.request_id !== task.request_id
      || assignment?.review_handoff_id !== historic.reviewHandoffId || assignment.attempt !== historic.attempt
      || assignment.review_round !== historic.reviewRound || assignment.result_digest !== historic.resultDigest || assignment.reviewer_agent_id !== scope.reviewerAgentId) fail();
    if (store.db.prepare("SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=? AND status!='completed' LIMIT 1").get(historic.rootHandoffId)) fail();
    const raw = store.db.prepare('SELECT * FROM workbench_handoffs WHERE id=?').get(scope.handoffId), pending = store.getHandoff(scope.handoffId);
    const expectedGoal = goalWorkflowTaskGoal(step);
    const expectedRequest = goalWorkflowRequestIdFor(historic.rootHandoffId,historic.stepId,scope.target.targetAttempt);
    const snapshot = pending?.snapshot, liveCard = root && store.getCard(root.cardId);
    if (!raw || raw.request_id !== expectedRequest || scope.requestId !== expectedRequest || pending.goal !== expectedGoal
      || pending.cardId !== root.cardId || pending.agentId !== scope.workerAgentId
      || raw.request_signature !== handoffSignature({goal:expectedGoal,cardId:root.cardId,agentId:scope.workerAgentId})
      || (!live && (Object.entries(raw).some(([key,value]) => key.startsWith('execution_') && key !== 'execution_status' && value !== null)
      || pending.execution.status !== 'pending' || pending.execution.queue || pending.execution.sessionId || pending.execution.requestId
      || raw.execution_prompt_intent_at || raw.execution_prompt_intent_authorization_id || raw.execution_prompt_intent_session_id || raw.execution_prompt_intent_request_id
      || pending.execution.result || store.getNativeTextAuthorization(scope.handoffId)
      || store.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(scope.handoffId)
      || store.db.prepare('SELECT 1 FROM workbench_agent_session_records WHERE handoff_id=? OR task_id=?').get(scope.handoffId,scope.handoffId)))
      || !snapshot || snapshot.version !== 1 || snapshot.goal !== expectedGoal
      || Object.keys(snapshot).some((key) => !['version','capturedAt','goal','card','agent'].includes(key))
      || !Number.isFinite(Date.parse(snapshot.capturedAt)) || hash(snapshot.card) !== hash(root.snapshot.card) || hash(liveCard) !== hash(snapshot.card)
      || Object.keys(snapshot.agent ?? {}).some((key) => !['id','name','description','projectName','roleLabel','position','skills'].includes(key))
      || goalWorkflowAgentContextDigest(snapshot.agent) !== receipt.binding.participants.executor.contextDigest) fail();
    const participants = { executor:participant(store,scope.workerAgentId,routes.executor,'executor'), reviewer:participant(store,scope.reviewerAgentId,routes.reviewer,'reviewer') };
    if (hash(participants) !== hash(receipt.binding.participants)) fail();
    const workspaceSelection = receipt.binding.workspaceSelection;
    if (workspaceMatches(workspaceSelection) !== true || hash(workspaceSelection) !== hash(policy.fileTools?.selection)
      || hash(step.requiredFiles) !== hash(policy.plan.find((item) => item.id === historic.stepId)?.requiredFiles)) fail();
    if (live) {
      const {activation,task,phase}=live, frozen=activation.binding;
      if (frozen.receiptDigest!==approved.row.receipt_digest || frozen.scopeDigest!==stored.scope_digest
        || frozen.pendingSnapshotDigest!==hash(snapshot) || hash(frozen.target)!==hash(scope.target)
        || hash(frozen.participants)!==hash(participants) || hash(frozen.additionalBudgets)!==hash(receipt.additionalBudgets)) fail();
      if (!['dispatched','submitted','accepted','rework','pending_verification','check_failed'].includes(step.status)) fail();
      const actual=store.getHandoff(task.handoffId);
      if (!actual || actual.agentId!==participants[task.role]?.agentId || actual.cardId!==root.cardId) fail();
      if (task.role==='executor' && (task.handoffId!==scope.handoffId
        || step.status!=='dispatched' && !(phase==='complete' && actual.execution.status==='completed' && step.status==='submitted'))) fail();
      if(step.status!=='dispatched') {
        const expectedResult={...pending.execution.result,source:'workbench_execution',submittedBy:{source:'recovered-rework-activation',activationId:activation.activationId}};
        if(pending.execution.status!=='completed' || pending.execution.queue?.state!=='done' || !pending.execution.result
          || hash(current.result)!==hash(expectedResult) || hash(step.result)!==hash(expectedResult)
          || current.resultDigest!==hash(expectedResult)) fail();
      }
      if (task.role==='reviewer') {
        const assignment=workflow.getReviewAssignment(task.handoffId);
        if (step.reviewAssignment?.handoffId!==task.handoffId || !assignment
          || step.attempt!==scope.target.targetAttempt || !current.result || hash(current.result)!==current.resultDigest
          || hash(step.result)!==current.resultDigest || task.resultDigest!==current.resultDigest) fail();
      }
      // Only first execution gates retain the approval baseline. Authorized executor writes are allowed thereafter.
      const needsFiles=task.role==='reviewer' || ['prepare','queue','claim','create','prompt'].includes(phase);
      if (needsFiles) {
        const actualFiles=snapshotFailedReviewFiles({root:workspaceSelection.workspaceCanonicalPath,requiredFiles:step.requiredFiles});
        const baseline=task.role==='reviewer'?task.fileBaseline:receipt.binding.approvalFileBaseline;
        if(hash(actualFiles)!==hash(baseline)) fail();
      }
      return true;
    }
    const files = snapshotFailedReviewFiles({root:workspaceSelection.workspaceCanonicalPath,requiredFiles:step.requiredFiles});
    if (hash(files) !== hash(receipt.binding.approvalFileBaseline)) fail();
    return { version:1, receiptId, receiptDigest:approved.row.receipt_digest, scopeDigest:stored.scope_digest,
      handoffId:scope.handoffId, requestId:expectedRequest, target:scope.target, sourceParentGrantId:scope.sourceParentGrantId,
      historicalReviewDigest:receipt.binding.historicalReviewDigest, sourceEvidenceDigest:historic.sourceEvidenceDigest,
      pendingSnapshotDigest:hash(snapshot), pendingRowDigest:hash(raw), participants, workspaceSelection,
      requiredDeliverables:step.requiredFiles, approvalFileBaseline:files, additionalBudgets:receipt.additionalBudgets, expiresAt:receipt.expiresAt,
      status:'activation_preview_only', pendingStatus:'pending', executable:false, notExecutable:true, requiresOwnerActivation:true,
      requiresAtomicActivation:true };
  }
  async function previewReservedReworkActivation(input) {
    owner(); const receiptId=input?.receiptId;
    const approved=startReceipt(receiptId);
    if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(scopes)) fail();
    const row=store.db.prepare(`SELECT * FROM ${scopes} WHERE receipt_id=?`).get(receiptId), scope=row&&JSON.parse(row.scope_json);
    if (!scope || hash(scope)!==row.scope_digest || scope.receiptDigest!==approved.row.receipt_digest) fail();
    const routesForScope=async()=>({executor:structuredClone(await resolveRoute(scope.workerAgentId)),reviewer:structuredClone(await resolveRoute(scope.reviewerAgentId))});
    const firstRoutes=await routesForScope(); owner();
    const first=readReservedActivation(receiptId,firstRoutes);
    const finalRoutes=await routesForScope();
    if(hash(firstRoutes)!==hash(finalRoutes)) fail();
    return store.transaction(()=>{
      owner(); const final=readReservedActivation(receiptId,finalRoutes);
      if(hash(final)!==hash(first)) fail();
      owner(); if(final.expiresAt<=Date.now()) throw new Error('recovered-review-rework-approval-inactive');
      return {...final,activationPreviewDigest:hash(final)};
    });
  }
  let runtime;
  const schedulers=new Map(), settlements=new Set(), terminalErrors=[];
  function executionRuntime() {
    return runtime ??= store.createRecoveredReworkRuntime({validateActivation:({activation,task,phase})=>{
      const routes={executor:activation.binding.participants.executor,reviewer:activation.binding.participants.reviewer};
      return readReservedActivation(activation.receiptId,routes,{activation,task,phase});
    }});
  }
  function schedulerFor(activation) {
    if(schedulers.has(activation.activationId)) return schedulers.get(activation.activationId);
    if(typeof runClaimed!=='function') throw new Error('rework-activation-runner-required');
    const runtime=executionRuntime(), facade=runtime.schedulerStore(activation.activationId);
    const scheduler=new HandoffScheduler({store:facade,canAdmit:()=>!updateMaintenance?.isActive(),canStart:(handoffId)=>{
      try {runtime.validateTask({handoffId,phase:'claim'});return true;}
      catch {runtime.stopActivation(activation.receiptId,'blocked');return false;}
    },runClaimed:(handoff)=>runClaimed(Object.freeze({handoff,store:facade,
      activation:freezeExecutionEvidence(runtime.getActivation(activation.activationId))})),onTerminal:(id)=>{
      const operation=onActivatedTerminal(activation.activationId,id).catch((error)=>{
        terminalErrors.push(error);
        runtime.stopActivation(activation.receiptId,'blocked');
      });
      settlements.add(operation);void operation.finally(()=>settlements.delete(operation));
      return operation;
    }});
    schedulers.set(activation.activationId,scheduler);return scheduler;
  }
  async function activationRoutes(binding) {
    return {executor:structuredClone(await resolveRoute(binding.participants.executor.agentId)),
      reviewer:structuredClone(await resolveRoute(binding.participants.reviewer.agentId))};
  }
  async function activateReservedRework(input) {
    owner();if(input?.confirmed!==true || typeof input.expectedActivationPreviewDigest!=='string') throw new Error('rework-activation-confirmation-required');
    const runtime=executionRuntime();
    // A duplicate confirmation is historical/idempotent, never another dispatch.
    const existing=runtime.getActivation(input.receiptId);
    if(existing) {
      if(existing.binding.activationPreviewDigest!==input.expectedActivationPreviewDigest) fail();
      return existing;
    }
    let createdActivation=null;
    try {
    const preview=await previewReservedReworkActivation({receiptId:input.receiptId});
    if(preview.activationPreviewDigest!==input.expectedActivationPreviewDigest) fail();
    const routes=await activationRoutes(preview);owner();
    const activation=runtime.activate({preview,expectedDigest:input.expectedActivationPreviewDigest,confirmed:true,validateCurrent:()=>{
      owner();const current=readReservedActivation(input.receiptId,routes);
      return {...current,activationPreviewDigest:hash(current)};
    }});
    createdActivation=activation;
    await schedulerFor(activation).pump();
    return runtime.getActivation(activation.activationId);
    } catch(error) {
      if(createdActivation) {runtime.stopActivation(input.receiptId,'blocked');throw error;}
      owner();const winner=runtime.getActivation(input.receiptId);
      if(winner?.binding.activationPreviewDigest===input.expectedActivationPreviewDigest)return winner;
      throw error;
    }
  }
  async function onActivatedTerminal(activationId,handoffId) {
    const runtime=executionRuntime();let activation=runtime.getActivation(activationId);
    if(!activation || activation.status!=='active') return;
    const task=activation.tasks.find((t)=>t.handoffId===handoffId), handoff=store.getHandoff(handoffId);
    if(!task || task.status==='completed') return;
    if(handoff?.execution.status!=='completed' || handoff.execution.queue?.state!=='done') {
      runtime.stopActivation(activation.receiptId,'blocked');return;
    }
    if(task.role==='reviewer') {
      const step=workflow.get(activation.binding.target.rootHandoffId)?.steps?.find((s)=>s.id===activation.binding.target.stepId);
      const decision=step?.review?.decision;
      if(!['accept','rework','pending_verification','check_failed'].includes(decision)
        || step.review.reviewTask?.handoffId!==handoffId) throw new Error('rework-activation-review-not-decided');
      runtime.finishRole(handoffId,{decision});return;
    }
    const first=await activationRoutes(activation.binding), second=await activationRoutes(activation.binding);
    if(hash(first)!==hash(second)) fail();
    activation=runtime.getActivation(activationId);
    if(activation?.status!=='active') return;
    readReservedActivation(activation.receiptId,second,{activation,task,phase:'complete'});
    const files=snapshotFailedReviewFiles({root:activation.binding.workspaceSelection.workspaceCanonicalPath,
      requiredFiles:activation.binding.requiredDeliverables});
    workflow.reserveActivatedReworkReview(activation,({handoff:review,resultDigest})=>{
      // Recheck after the createHandoff transaction began and after capture, without the old file baseline.
      readReservedActivation(activation.receiptId,second,{activation,task,phase:'complete'});
      const currentFiles=snapshotFailedReviewFiles({root:activation.binding.workspaceSelection.workspaceCanonicalPath,
        requiredFiles:activation.binding.requiredDeliverables});
      if(hash(currentFiles)!==hash(files)) fail();
      runtime.finishRole(handoffId,{resultDigest,fileBaseline:files});
      runtime.attachReviewer({activationId,handoffId:review.id,resultDigest,fileBaseline:files});
    });
    await schedulerFor(activation).pump();
  }
  async function idleActivatedRework() {
    for(let i=0;i<20;i++) {
      await Promise.all([...schedulers.values()].map((scheduler)=>scheduler.idle()));
      await Promise.all([...settlements]);await new Promise((resolve)=>setImmediate(resolve));
      if(!settlements.size && [...schedulers.values()].every((s)=>!s.pumping&&!s.launches.size)) {
        if(terminalErrors.length) throw terminalErrors.shift();return;
      }
    }
    throw new Error('rework-activation-not-idle');
  }
  async function pumpActivatedRework() {await Promise.all([...schedulers.values()].map((scheduler)=>scheduler.pump()));}
  function pendingOperations() {
    let count = settlements.size;
    for (const scheduler of schedulers.values()) count += scheduler.launchSettlements.size;
    return count;
  }
  async function closeActivatedRework() {
    for(const scheduler of schedulers.values()) scheduler.close();
    await idleActivatedRework();
  }
  return { getState, getStates, preview, approve, revoke, validateApprovedReworkForStart, reserveApprovedRework, previewReservedReworkActivation, activateReservedRework, idleActivatedRework, closeActivatedRework, pumpActivatedRework, pendingOperations };
}

// Deliberately separate factories: existing read-only consumers gain no write operation.
export function createRecoveredReviewRework(dependencies) {
  const service = createService(dependencies);
  return Object.freeze({ preview: service.preview });
}
export function createRecoveredReviewReworkApproval(dependencies) {
  const service = createService(dependencies);
  return Object.freeze({ approve: service.approve });
}

// Future execution must check this revocation table inside its own consuming transaction, not trust a returned status object.
// Revocation also closes exact activated role grants/queues when present. It never resumes a task.
export function createRecoveredReviewReworkRevocation(dependencies) {
  const service = createService(dependencies);
  return Object.freeze({ revoke: service.revoke });
}

// Read-only diagnostic/preflight, NOT a capability or a reusable authorization token.
// No reservation/consumption is persisted. A future start must revalidate and claim the exact
// receipt while creating its pending task/grant in the SAME transaction, then launch once.
// Neither this transaction nor the two route reads atomically locks external DSH configuration.
export function createRecoveredReviewReworkStartValidation(dependencies) {
  const service = createService(dependencies);
  return Object.freeze({ validateApprovedReworkForStart: service.validateApprovedReworkForStart });
}

// Private host-only milestone: a real pending child is reserved atomically but every execution
// ordinary gate denies its scope. Reservation itself issues no Native grant, session, or dispatch.
export function createRecoveredReviewReworkReservation(dependencies) {
  const service = createService(dependencies);
  return Object.freeze({ reserveApprovedRework: service.reserveApprovedRework });
}

// Read-only scope-specific validation after reservation. This digest is NOT an execution capability.
// Owner activation binds it and revalidates within the real atomic activation transaction.
export function createRecoveredReviewReworkActivationPreview(dependencies) {
  const service=createService(dependencies);
  return Object.freeze({previewReservedReworkActivation:service.previewReservedReworkActivation});
}

// Internal vertical execution slice. No RPC/UI/production registration is supplied here.
export function createRecoveredReviewReworkActivation(dependencies) {
  const service=createService(dependencies);
  return Object.freeze({activate:service.activateReservedRework,idle:service.idleActivatedRework,close:service.closeActivatedRework,pump:service.pumpActivatedRework,pendingOperations:service.pendingOperations});
}

export function createRecoveredReviewReworkState(dependencies) {
  const { getState, getStates } = createService(dependencies);
  return { getState, getStates };
}
