import { createHash, randomUUID } from 'node:crypto';
import { goalWorkflowAgentContextDigest, goalWorkflowPlanDigest } from '../shared/goal-workflow-plan.mjs';
import { goalWorkflowRequestIdFor } from './goal-workflow.mjs';
import { createFailedReviewRecovery, failedReviewRecoveryStatus, ownerReturnedRecoveredReview, verifyFailedReviewRecoveryBinding } from './failed-review-recovery.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { execAtomicSchema } from './sqlite-schema-batch.mjs';
import { ceoGoalRequestsToolFreeOutput } from './ceo-goal-routing.mjs';
import { getGitHubTaskEvidence } from './operations-workspace.mjs';

const minimumReviewRequests = (fileTools, finalTextReview = false) => fileTools ? 3 : finalTextReview ? 1 : 2;
const minimumExecutorRequests = fileTools => fileTools ? 2 : 1;

export function minimumRoutineStepRequests(fileTools, finalTextReview = false) {
  return minimumExecutorRequests(fileTools) + minimumReviewRequests(fileTools, finalTextReview);
}

const DDL = `
CREATE TABLE IF NOT EXISTS workbench_goal_workflow_continuations (
  grant_id TEXT PRIMARY KEY,
  root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  plan_digest TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  max_dispatches INTEGER NOT NULL,
  dispatches INTEGER NOT NULL DEFAULT 0,
  max_model_requests INTEGER NOT NULL,
  model_requests INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','complete','cancelled','revoked','superseded')),
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_goal_workflow_continuation_tasks (
  request_id TEXT PRIMARY KEY,
  handoff_id TEXT UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES workbench_goal_workflow_continuations(grant_id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  review_round INTEGER NOT NULL DEFAULT 1 CHECK(review_round>=1),
  role TEXT NOT NULL CHECK(role IN ('executor','reviewer')),
  agent_id TEXT NOT NULL,
  pending_only INTEGER NOT NULL DEFAULT 0 CHECK(pending_only IN (0,1)),
  activation_claim_id TEXT,
  activation_state TEXT,
  authorization_id TEXT,
  session_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('launch_claimed','queued','running','completed','failed','unknown','cancelled')),
  UNIQUE(root_handoff_id,step_id,attempt,role,review_round)
) STRICT;
CREATE INDEX IF NOT EXISTS workbench_goal_workflow_continuation_tasks_root ON workbench_goal_workflow_continuation_tasks(root_handoff_id,status);
CREATE TABLE IF NOT EXISTS workbench_goal_workflow_decisions (
  decision_id TEXT PRIMARY KEY,
  root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES workbench_goal_workflow_continuations(grant_id) ON DELETE CASCADE,
  source_grant_id TEXT NOT NULL REFERENCES workbench_goal_workflow_continuations(grant_id),
  plan_digest TEXT NOT NULL,
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  task_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  task_request_id TEXT NOT NULL,
  source_execution_request_id TEXT NOT NULL,
  source_authorization_id TEXT NOT NULL,
  source_model_request_baseline INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  recommended_option_id TEXT NOT NULL,
  wait_kind TEXT NOT NULL DEFAULT 'user' CHECK(wait_kind IN ('user','external')),
  result_digest TEXT,
  controlled_wait_json TEXT,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending_user','answered','stale')),
  answer_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(root_handoff_id,step_id,attempt)
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_goal_workflow_continuation_events (
  event_key TEXT PRIMARY KEY,
  root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES workbench_goal_workflow_continuations(grant_id) ON DELETE CASCADE,
  task_handoff_id TEXT,
  task_request_id TEXT,
  session_id TEXT,
  authorization_id TEXT,
  event_type TEXT NOT NULL,
  event_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
`;

const digest = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
function validFileToolsBinding(fileTools) {
  const selection = fileTools?.selection;
  return Boolean(fileTools?.version === 1 && Object.keys(fileTools).sort().join(',') === 'digest,selection,version'
    && selection && Object.keys(selection).sort().join(',')
      === 'permissionPreset,presetSpec,workspaceCanonicalPath,workspaceId,workspacePath'
    && typeof selection.workspaceId === 'string' && selection.workspaceId
    && typeof selection.workspacePath === 'string' && selection.workspacePath
    && typeof selection.workspaceCanonicalPath === 'string' && selection.workspaceCanonicalPath
    && typeof selection.permissionPreset === 'string' && selection.permissionPreset
    && selection.presetSpec?.sandbox === 'workspace-write'
    && ['ask','never'].includes(selection.presetSpec?.approval)
    && Object.keys(selection.presetSpec ?? {}).sort().join(',') === 'approval,sandbox'
    && fileTools.digest === digest(selection));
}
const decisionBindingDigest = (row, version = row.version) => digest({ decisionId: row.decision_id,
  rootHandoffId: row.root_handoff_id, sourceGrantId: row.source_grant_id ?? row.grant_id, planDigest: row.plan_digest,
  stepId: row.step_id, attempt: row.attempt, taskHandoffId: row.task_handoff_id, taskRequestId: row.task_request_id,
  sourceExecutionRequestId: row.source_execution_request_id, sessionId: row.session_id, question: row.question,
  optionsJson: row.options_json, recommendedOptionId: row.recommended_option_id, waitKind: row.wait_kind ?? 'user',
  resultDigest: row.result_digest ?? null, version, status: row.status,
  answerJson: version === row.version ? row.answer_json : null });
const profileDigest = (employee) => createHash('sha256').update(employee?.instructions ?? '', 'utf8').digest('hex');
const RULE_VERSION = 'goal-workflow-continuation-v1';

export function createGoalWorkflowContinuation({ store, workflow, resolveRoute, issueNativeAuthorization, startHandoff, resumeControlledWait = null, isOwnerAction = () => false, workspaceMatches = () => false, getRememberedWorkspace = () => null }) {
  if (!store?.db || !workflow || typeof resolveRoute !== 'function' || typeof issueNativeAuthorization !== 'function'
    || typeof startHandoff !== 'function') throw new Error('goal-workflow-continuation-dependencies-invalid');
  execAtomicSchema(store.db, DDL);
  const decisionColumns = new Set(store.db.prepare('PRAGMA table_info(workbench_goal_workflow_decisions)').all().map((column) => column.name));
  if (!decisionColumns.has('wait_kind')) store.db.exec("ALTER TABLE workbench_goal_workflow_decisions ADD COLUMN wait_kind TEXT NOT NULL DEFAULT 'user'");
  if (!decisionColumns.has('source_grant_id')) {
    store.db.exec('ALTER TABLE workbench_goal_workflow_decisions ADD COLUMN source_grant_id TEXT');
    store.db.prepare('UPDATE workbench_goal_workflow_decisions SET source_grant_id=grant_id WHERE source_grant_id IS NULL').run();
  }
  if (!decisionColumns.has('result_digest')) store.db.exec('ALTER TABLE workbench_goal_workflow_decisions ADD COLUMN result_digest TEXT');
  if (!decisionColumns.has('controlled_wait_json')) store.db.exec('ALTER TABLE workbench_goal_workflow_decisions ADD COLUMN controlled_wait_json TEXT');
  if (!decisionColumns.has('source_authorization_id')) store.db.exec("ALTER TABLE workbench_goal_workflow_decisions ADD COLUMN source_authorization_id TEXT NOT NULL DEFAULT ''");
  if (!decisionColumns.has('source_model_request_baseline')) store.db.exec('ALTER TABLE workbench_goal_workflow_decisions ADD COLUMN source_model_request_baseline INTEGER NOT NULL DEFAULT 0');
  if (!decisionColumns.has('source_execution_request_id')) {
    store.db.exec('ALTER TABLE workbench_goal_workflow_decisions ADD COLUMN source_execution_request_id TEXT');
    store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET source_execution_request_id=task_request_id,
      task_request_id=COALESCE((SELECT request_id FROM workbench_goal_workflow_continuation_tasks t
        WHERE t.handoff_id=workbench_goal_workflow_decisions.task_handoff_id),task_request_id)
      WHERE source_execution_request_id IS NULL`).run();
  }
  const taskColumns = new Set(store.db.prepare('PRAGMA table_info(workbench_goal_workflow_continuation_tasks)').all().map((column) => column.name));
  const taskStatusSql = store.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()?.sql ?? '';
  if (!taskColumns.has('session_id') || !taskColumns.has('pending_only') || !taskColumns.has('activation_claim_id')
    || !taskColumns.has('activation_state') || !taskStatusSql.includes("'failed'") || !taskColumns.has('review_round')) {
    store.transaction(() => {
      store.db.exec(`DROP INDEX IF EXISTS workbench_goal_workflow_continuation_tasks_root;
        ALTER TABLE workbench_goal_workflow_continuation_tasks RENAME TO workbench_goal_workflow_continuation_tasks_old;
        CREATE TABLE workbench_goal_workflow_continuation_tasks (
          request_id TEXT PRIMARY KEY, handoff_id TEXT UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
          root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
          grant_id TEXT NOT NULL REFERENCES workbench_goal_workflow_continuations(grant_id) ON DELETE CASCADE,
          step_id TEXT NOT NULL, attempt INTEGER NOT NULL, review_round INTEGER NOT NULL DEFAULT 1 CHECK(review_round>=1), role TEXT NOT NULL CHECK(role IN ('executor','reviewer')),
          agent_id TEXT NOT NULL, pending_only INTEGER NOT NULL DEFAULT 0 CHECK(pending_only IN (0,1)), activation_claim_id TEXT,
          activation_state TEXT, authorization_id TEXT, session_id TEXT,
          status TEXT NOT NULL CHECK(status IN ('launch_claimed','queued','running','completed','failed','unknown','cancelled')),
          UNIQUE(root_handoff_id,step_id,attempt,role,review_round)) STRICT;`);
      const source = (column, fallback = 'NULL') => taskColumns.has(column) ? column : fallback;
      store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks
        (request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,review_round,role,agent_id,pending_only,activation_claim_id,activation_state,authorization_id,session_id,status)
        SELECT request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,${source('review_round', '1')},role,agent_id,${source('pending_only', '0')},
          ${source('activation_claim_id')},${source('activation_state')},authorization_id,${source('session_id')},status
        FROM workbench_goal_workflow_continuation_tasks_old`).run();
      store.db.exec(`DROP TABLE workbench_goal_workflow_continuation_tasks_old;
        CREATE INDEX workbench_goal_workflow_continuation_tasks_root ON workbench_goal_workflow_continuation_tasks(root_handoff_id,status);`);
    });
  }
  store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='paused',reason='host-restarted',updated_at=?
    WHERE status='active'`).run(new Date().toISOString());
  // Keep the interrupted request and claim. The Owner can review them before starting a new request.
  store.transaction(() => {
    const interruptedFileWriteTasks = store.db.prepare(`SELECT t.*, w.policy_json, w.plan_digest
    FROM workbench_goal_workflow_continuation_tasks t
    JOIN workbench_goal_workflow_continuations w ON w.grant_id=t.grant_id AND w.root_handoff_id=t.root_handoff_id
    JOIN workbench_handoffs h ON h.id=t.handoff_id
    JOIN workbench_execution_queue q ON q.handoff_id=h.id
    WHERE t.status='running' AND t.role='executor' AND t.pending_only=0 AND t.activation_state IS NULL
      AND h.execution_status='interrupted' AND h.execution_source_id IS NULL
      AND (h.execution_result_json IS NULL OR h.execution_result_json='null')
      AND h.execution_prompt_intent_at IS NOT NULL AND h.execution_prompt_intent_request_id=h.execution_request_id
      AND h.execution_prompt_intent_session_id=h.execution_session_id AND h.execution_prompt_intent_authorization_id=t.authorization_id
      AND h.execution_session_id=t.session_id AND q.state='claimed'
      AND w.status='paused' AND w.reason='host-restarted'
      AND json_extract(w.policy_json,'$.failedReviewRecovery') IS NULL
      AND json_extract(w.policy_json,'$.deferDiscoveryUntilClaim') IS NOT 1`).all();
    const markUnknown = store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status='unknown' WHERE request_id=?`);
    for (const task of interruptedFileWriteTasks) {
      const policy = JSON.parse(task.policy_json);
      const policyStep = policy.plan?.find((step) => step.id === task.step_id);
      const plan = workflow.get(task.root_handoff_id);
      const step = plan?.steps?.find((item) => item.id === task.step_id);
      const handoff = store.getHandoff(task.handoff_id);
      const native = store.getNativeTextAuthorization(task.handoff_id);
      if (policyStep?.executionKind !== 'file_write' || policyStep.assigneeId !== task.agent_id
        || !validFileToolsBinding(policy.fileTools) || !plan || goalWorkflowPlanDigest(plan) !== task.plan_digest
        || step?.status !== 'dispatched' || step.childHandoffId !== task.handoff_id || step.attempt !== task.attempt
        || handoff?.agentId !== task.agent_id || native?.authorizationId !== task.authorization_id
        || native.employeeId !== task.agent_id || !native.allowDshFileTools) continue;
      markUnknown.run(task.request_id);
    }
  });
  for (const task of store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks
    WHERE activation_state='claimed' AND pending_only=1`).all()) {
    const child = task.handoff_id && store.getHandoff(task.handoff_id);
    const queue = child && store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(child.id);
    const native = child && store.getNativeTextAuthorization(child.id);
    const parent = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(task.grant_id);
    const recovery = parent && JSON.parse(parent.policy_json).failedReviewRecovery;
    // A recovery claim consumes an explicit, one-shot start. Discovery's reset-to-pending
    // rule cannot erase it, even when the crash happened before native issuance.
    if (recovery) {
      store.transaction(() => {
        if (native && !native.revokedAt) store.revokeNativeTextAuthorization(child.id,native.authorizationId);
        store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks
          SET activation_state='unknown',status=CASE WHEN status='cancelled' THEN 'cancelled' ELSE 'unknown' END
          WHERE request_id=? AND activation_state='claimed' AND pending_only=1`).run(task.request_id);
        store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='paused',reason='host-restarted-review-recovery-unknown',updated_at=?
          WHERE grant_id=? AND status IN ('active','paused')`).run(new Date().toISOString(),task.grant_id);
        store.db.prepare(`INSERT OR IGNORE INTO workbench_goal_workflow_continuation_events
          (event_key,root_handoff_id,grant_id,task_handoff_id,task_request_id,event_type,event_json,created_at)
          VALUES (?,?,?,?,?,'failed-review-recovery-restart-unknown',?,?)`).run(`${recovery.recoveryId}:restart-unknown`,task.root_handoff_id,
          task.grant_id,task.handoff_id,task.request_id,JSON.stringify({recoveryId:recovery.recoveryId,activationClaimId:task.activation_claim_id,
            authorizationId:native?.authorizationId ?? null,previousActivationState:task.activation_state}),new Date().toISOString());
      });
      continue;
    }
    const definitelyNotStarted = child?.execution.status === 'pending' && !child.execution.promptIntentAt
      && !child.execution.queue && queue?.state !== 'claimed' && (!native || native.modelRequests === 0);
    if (definitelyNotStarted) {
      store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks
        SET activation_claim_id=NULL,activation_state=NULL,status='queued'
        WHERE request_id=? AND activation_state='claimed' AND pending_only=1`).run(task.request_id);
    } else {
      store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status='unknown',activation_state='unknown'
        WHERE request_id=? AND activation_state='claimed' AND pending_only=1`).run(task.request_id);
      store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='paused',reason='host-restarted-discovery-activation-unknown',updated_at=?
        WHERE grant_id=? AND status IN ('active','paused')`).run(new Date().toISOString(), task.grant_id);
    }
  }

  const getRow = (rootHandoffId) => store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE root_handoff_id=? ORDER BY rowid DESC LIMIT 1').get(rootHandoffId) ?? null;
  const previousGrantStamp = (row) => row ? ({ grantId: row.grant_id, status: row.status, expiresAt: row.expires_at,
    maxDispatches: row.max_dispatches, dispatches: row.dispatches, maxModelRequests: row.max_model_requests,
    modelRequests: row.model_requests, policyJson: row.policy_json, updatedAt: row.updated_at }) : null;
  function hasPendingDiscoveryForRoot(rootHandoffId) {
    if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_agent_discovery_review_subjects'").get()) return false;
    if (store.db.prepare(`SELECT 1 FROM workbench_agent_discovery_ceo_inbox i
      JOIN workbench_agent_discovery_review_subjects s ON s.subject_id=i.subject_id
      WHERE i.handoff_id=? AND s.status='accepted' LIMIT 1`).get(rootHandoffId)) return true;
    const rows = store.db.prepare(`SELECT source_handoff_id AS sourceHandoffId FROM workbench_agent_discovery_review_subjects
      WHERE status IN ('awaiting_supervisor','review_assigned')`).all();
    return rows.some(({ sourceHandoffId }) => {
      try { return workflow.getCompletedSourceOrigin(sourceHandoffId)?.rootHandoffId === rootHandoffId; }
      catch { return false; }
    });
  }
  const matchesPreviousGrant = (row, stamp) => JSON.stringify(previousGrantStamp(row)) === JSON.stringify(stamp);
  const publicGrant = (row) => row ? ({ grantId: row.grant_id, handoffId: row.root_handoff_id,
    status: row.status === 'active' && row.expires_at <= Date.now() ? 'expired'
      : row.status === 'active' && row.model_requests >= row.max_model_requests ? 'budget-exhausted'
        : row.status === 'active' && row.dispatches >= row.max_dispatches ? 'dispatch-limit-reached' : row.status,
    expiresAt: row.expires_at, maxDispatches: row.max_dispatches, dispatches: row.dispatches,
    maxModelRequests: row.max_model_requests, modelRequests: row.model_requests, reason: row.reason ?? null,
    policy: JSON.parse(row.policy_json) }) : null;

  function verifyOwnerRecoveryEvidence(rootHandoffId, evidence) {
    if (!evidence) return null;
    const candidates = store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks
      WHERE root_handoff_id=? AND status IN ('unknown','failed')`).all(rootHandoffId);
    if (candidates.length !== 1) throw new Error('goal-workflow-continuation-recovery-unknown-task-ambiguous');
    const task = candidates[0];
    const handoff = task.handoff_id && store.getHandoff(task.handoff_id);
    const queue = handoff && store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(handoff.id);
    const decision = task.status === 'failed' && evidence.controlledWait === true
      ? store.db.prepare(`SELECT * FROM workbench_goal_workflow_decisions WHERE task_handoff_id=? AND task_request_id=?
          AND source_execution_request_id=? AND session_id=? AND status IN ('pending_user','answered')
          ORDER BY version DESC LIMIT 1`).get(task.handoff_id, task.request_id, handoff?.execution?.requestId, handoff?.execution?.sessionId) : null;
    let receipt = null;
    try { receipt = decision?.controlled_wait_json ? JSON.parse(decision.controlled_wait_json) : null; } catch {}
    const terminalMatches = Boolean(task.status === 'failed' && decision && receipt?.hostReceipt
      && receipt.handoffId === handoff?.id && receipt.taskRequestId === task.request_id
      && receipt.sourceExecutionRequestId === handoff?.execution?.requestId && receipt.sessionId === handoff?.execution?.sessionId
      && receipt.terminalReason === 'error' && evidence.terminalReason === 'error'
      && receipt.sourceEvidenceDigest === evidence.sourceEvidenceDigest && receipt.terminalSeq === evidence.terminalSeq
      && evidence.controlledWaitReceipt?.kind === 'native-finalizer-limit-v1'
      && JSON.stringify(evidence.controlledWaitReceipt) === JSON.stringify(receipt.hostReceipt));
    if (!handoff || evidence.handoffId !== handoff.id || evidence.employeeId !== handoff.agentId
      || evidence.sessionId !== handoff.execution.sessionId || evidence.requestId !== handoff.execution.requestId
      || !(handoff.execution.status === 'interrupted' && task.status === 'unknown'
        || handoff.execution.status === 'failed' && terminalMatches) || handoff.execution.result !== null
      || thisExecutionSource(task.handoff_id, handoff.execution.requestId, handoff.execution.sessionId) !== null
      || !(task.status === 'unknown' && queue?.state === 'claimed' || task.status === 'failed' && queue?.state === 'done') || !Number.isSafeInteger(evidence.terminalSeq)
      || !Number.isSafeInteger(evidence.snapshotCursor) || !/^[a-f0-9]{64}$/.test(evidence.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(evidence.originalTurnDigest ?? '')
      || !Number.isSafeInteger(evidence.checkpointVersion) || !Number.isSafeInteger(evidence.packetVersion)
      || !/^[a-f0-9]{64}$/.test(evidence.summaryDigest ?? '')) {
      throw new Error('goal-workflow-continuation-recovery-evidence-stale');
    }
    return task;
  }

  function thisExecutionSource(handoffId, requestId, sessionId) {
    return store.getExecutionSourceId(handoffId, requestId, sessionId);
  }

  function verifyRecoveredTextRenewal(previous, policy, plan) {
    const recovered = policy.failedReviewRecovery;
    const reviewTask = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(recovered.handoffId);
    const stage = plan?.steps?.find(step => step.id === recovered.stepId);
    const native = store.getNativeTextAuthorization(recovered.handoffId);
    const handoff = store.getHandoff(recovered.handoffId);
    const execution = handoff?.execution;
    const ownerReturned = previous.reason === 'owner-delivery-returned' && ownerReturnedRecoveredReview(stage, recovered);
    const review = (ownerReturned || stage?.review)?.reviewTask;
    const rework = previous.status === 'paused' && (previous.reason === 'independent-review-did-not-accept' || ownerReturned)
      && stage?.status === 'rework' && stage.review?.decision === 'rework'
      && plan.steps.every(step => step.id === stage.id || step.status === 'accepted');
    const accepted = previous.reason === 'failed-review-recovery-finished'
      && stage?.status === 'accepted' && stage.review?.decision === 'accept';
    if (!recovered.textOnly || !(accepted || rework) || review?.handoffId !== recovered.handoffId
      || review.reviewerAgentId !== recovered.reviewerAgentId || handoff?.agentId !== recovered.reviewerAgentId
      || reviewTask?.status !== 'completed' || reviewTask.activation_state !== 'started' || reviewTask.grant_id !== previous.grant_id
      || reviewTask.step_id !== stage.id || reviewTask.attempt !== stage.attempt || reviewTask.role !== 'reviewer'
      || native?.authorizationId !== reviewTask.authorization_id || !native?.goalWorkflowStage?.finalTextReview
      || (!native.revokedAt && !(rework && native.maxModelRequests === 1 && native.modelRequests === 1))
      || execution?.status !== 'completed' || execution.queue?.state !== 'done' || !execution.promptIntentAt
      || execution.sessionId !== reviewTask.session_id || execution.sessionId !== review.sessionId
      || execution.requestId !== review.requestId || execution.promptIntentSessionId !== execution.sessionId
      || execution.promptIntentRequestId !== execution.requestId || execution.promptIntentAuthorizationId !== native.authorizationId) {
      throw new Error('failed-review-recovery-explicit-scope-required');
    }
    verifyFailedReviewRecoveryBinding(store, policy, recovered.handoffId, { allowDecided: true, allowOwnerReturned: Boolean(ownerReturned) });
    return rework ? { stepId: stage.id, handoffId: recovered.handoffId, authorizationId: native.authorizationId,
      evidenceDigest: digest({ task: reviewTask, execution, review: stage.review }) } : null;
  }

  async function preview(handoffId, { assigneeAgentIds = {}, reviewerAgentIds = {}, ownerRecoveryEvidence = null, fileTools = null,
    deferDiscoveryUntilClaim = false, rememberedWorkspaceScopeId = null } = {}) {
    const root = store.getHandoff(handoffId);
    const plan = workflow.get(handoffId);
    const previous = getRow(handoffId);
    const previousPolicy = previous ? JSON.parse(previous.policy_json) : null;
    const recovered = previousPolicy?.failedReviewRecovery;
    if (recovered && fileTools) throw new Error('failed-review-recovery-explicit-scope-required');
    const recoveredTextRework = recovered ? verifyRecoveredTextRenewal(previous, previousPolicy, plan) : null;
    const reworkStage = recoveredTextRework && previousPolicy.plan.find(step => step.id === recoveredTextRework.stepId);
    const reworkAgents = reworkStage ? [reworkStage.assigneeId, reworkStage.reviewerAgentId] : [];
    if (reworkStage && (ownerRecoveryEvidence || deferDiscoveryUntilClaim || rememberedWorkspaceScopeId
      || (assigneeAgentIds[reworkStage.id] ?? reworkStage.assigneeId) !== reworkStage.assigneeId
      || (reviewerAgentIds[reworkStage.id] ?? reworkStage.reviewerAgentId) !== reworkStage.reviewerAgentId)) {
      throw new Error('failed-review-recovery-explicit-scope-required');
    }
    const recoveryTask = verifyOwnerRecoveryEvidence(handoffId, ownerRecoveryEvidence);
    const unopenedRoot = root?.execution?.status === 'pending' && !root.execution.sessionId && !root.execution.requestId
      && !root.execution.promptIntentAt && !root.execution.queue;
    if (!root || !plan || plan.status !== 'active' || !(root.execution.status === 'completed' || unopenedRoot)
      || root.snapshot?.temporaryAssignment || root.snapshot?.purpose === 'query') throw new Error('goal-workflow-continuation-root-unavailable');
    const discoveryInboxAvailable = root.agentId === DEFAULT_CEO_AGENT_ID
      && Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_agent_discovery_ceo_inbox'").get());
    const discoverySubjects = discoveryInboxAvailable ? store.db.prepare(`SELECT s.subject_id AS subjectId,s.status,
      s.packet_digest AS packetDigest,s.reviewer_result_digest AS reviewerResultDigest FROM workbench_agent_discovery_ceo_inbox i
      JOIN workbench_agent_discovery_review_subjects s ON s.subject_id=i.subject_id
      WHERE i.handoff_id=? ORDER BY s.subject_id`).all(handoffId) : [];
    const deferDiscovery = deferDiscoveryUntilClaim === true || discoverySubjects.length > 0;
    if (reworkStage && deferDiscovery) throw new Error('failed-review-recovery-explicit-scope-required');
    if (deferDiscovery && !discoverySubjects.length) throw new Error('goal-workflow-discovery-inbox-required');
    if (plan.steps.some((step) => !['planned','accepted','dispatched','submitted','rework'].includes(step.status)
      || !['local_text', 'file_write'].includes(step.executionKind))) {
      throw new Error('goal-workflow-continuation-plan-unsupported');
    }
    if (plan.steps.some((step) => step.executionKind === 'file_write')
      && fileTools?.presetSpec?.sandbox !== 'workspace-write') {
      throw new Error('goal-workflow-required-files-workspace-required');
    }
    const unresolved = plan.steps.filter((step) => ['dispatched','submitted'].includes(step.status));
    if (unresolved.length > 1) throw new Error('goal-workflow-continuation-renewal-not-safe');
    if (previous) {
      const safePrior = ['paused','revoked'].includes(previous.status) || previous.expires_at <= Date.now()
        || previous.model_requests >= previous.max_model_requests || previous.dispatches >= previous.max_dispatches;
      const unsafeTask = store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks
        WHERE root_handoff_id=? AND (status IN ('running','cancelled') OR status='unknown' AND request_id!=?) LIMIT 1`)
        .get(handoffId, recoveryTask?.request_id ?? '');
      if (!safePrior || unsafeTask || previous.status === 'cancelled' || previous.status === 'complete') {
        throw new Error('goal-workflow-continuation-renewal-not-safe');
      }
      if (hasUnknown(handoffId) && !recoveryTask) throw new Error('goal-workflow-continuation-unknown-result-review-required');
    } else if (hasUnknown(handoffId) && !recoveryTask) {
      throw new Error('goal-workflow-continuation-unknown-result-review-required');
    }
    const participants = {};
    const boundPlan = [];
    const namedFileOnly = plan.steps.length === 1 && !deferDiscovery && root.goal.split(/[，。；！？\n]/u).some(clause =>
      /^(?:只|仅)(?:可|能|允许)?(?:在[^，。；！？]{1,32})?(?:写(?:入)?|新建|新增|修改)(?:这|该)?(?:一|1)个文件$/u.test(clause.trim()));
    for (const step of plan.steps) {
      if (['accepted','dispatched','submitted'].includes(step.status)) {
        const priorStep = previousPolicy?.plan?.find((item) => item.id === step.id);
        if (!priorStep) throw new Error('goal-workflow-continuation-accepted-stage-binding-missing');
        if (step.status === 'dispatched') {
          const child = step.childHandoffId ? store.getHandoff(step.childHandoffId) : null;
          const task = child && store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(child.id);
          const unopened = child?.execution?.status === 'pending' && !child.execution.sessionId && !child.execution.requestId
            && !child.execution.promptIntentAt && !child.execution.queue;
          const reviewedRecoveryTask = task?.request_id === recoveryTask?.request_id && ['unknown','failed'].includes(task?.status)
            && ['interrupted','failed'].includes(child?.execution?.status) && child.execution.sessionId === ownerRecoveryEvidence.sessionId
            && child.execution.requestId === ownerRecoveryEvidence.requestId;
          if (!(child?.execution?.status === 'completed' && task?.status === 'completed')
            && !reviewedRecoveryTask
            && !(unopened && ['launch_claimed','queued'].includes(task?.status))) throw new Error('goal-workflow-continuation-renewal-not-safe');
        }
        if (step.status === 'submitted') {
          const assignment = step.reviewAssignment;
          if (!assignment) {
            const reviewTask = store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks
              WHERE root_handoff_id=? AND step_id=? AND role='reviewer' LIMIT 1`).get(handoffId, step.id);
            if (reviewTask) throw new Error('goal-workflow-continuation-renewal-not-safe');
          } else {
            const review = assignment.handoffId ? store.getHandoff(assignment.handoffId) : null;
            const task = review && store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(review.id);
            const unopened = review?.execution?.status === 'pending' && !review.execution.sessionId && !review.execution.requestId
              && !review.execution.promptIntentAt && !review.execution.queue;
            const reviewedRecoveryTask = task?.request_id === recoveryTask?.request_id && ['unknown','failed'].includes(task?.status)
              && ['interrupted','failed'].includes(review?.execution?.status) && review.execution.sessionId === ownerRecoveryEvidence.sessionId
              && review.execution.requestId === ownerRecoveryEvidence.requestId;
            if (!reviewedRecoveryTask && !(unopened && ['launch_claimed','queued'].includes(task?.status))) {
              throw new Error('goal-workflow-continuation-renewal-not-safe');
            }
          }
        }
        boundPlan.push(priorStep);
        for (const agentId of [priorStep.assigneeId, priorStep.reviewerAgentId]) {
          const participant = previousPolicy.participants?.[agentId];
          if (!participant) throw new Error('goal-workflow-continuation-accepted-stage-binding-missing');
          if (!reworkAgents.includes(agentId)) participants[agentId] = participant;
        }
        continue;
      }
      const assigneeId = reworkStage?.assigneeId ?? assigneeAgentIds[step.id] ?? step.assigneeId ?? root.agentId;
      const reviewerId = reworkStage?.reviewerAgentId ?? reviewerAgentIds[step.id] ?? step.reviewerAgentId;
      if (!reviewerId || reviewerId === assigneeId) throw new Error('goal-workflow-continuation-reviewer-required');
      const onlyWriteFile = namedFileOnly && fileTools && step.requiredFiles?.length === 1
        && root.goal.replaceAll('\\', '/').includes(step.requiredFiles[0]) ? step.requiredFiles[0] : null;
      boundPlan.push({ id: step.id, title: step.title, acceptance: step.acceptance, executionKind: step.executionKind,
        assigneeId, reviewerAgentId: reviewerId, ...(step.requiredFiles ? { requiredFiles: step.requiredFiles } : {}),
        ...(onlyWriteFile ? { onlyWriteFile } : {}) });
      for (const [agentId, role] of [[assigneeId, 'executor'], [reviewerId, 'reviewer']]) {
        const employee = store.getEnabledAgentProfile(agentId);
        if (!employee || (employee.projectName !== null && employee.projectName !== root.snapshot.card?.projectName)) {
          throw new Error('goal-workflow-continuation-participant-unavailable');
        }
        const route = await resolveRoute(agentId);
        if (!route?.provider || !route?.model || !route?.modelSelection) throw new Error('goal-workflow-continuation-route-unavailable');
        const org = store.getOrganizationCatalog();
        const agentContext = { id: employee.id, name: employee.name, description: employee.description,
          projectName: employee.projectName, roleLabel: employee.roleLabel ?? null,
          position: org.positions.find((item) => item.id === employee.positionId) ?? null,
          skills: org.skills.filter((item) => (employee.skillIds ?? []).includes(item.id)) };
        const binding = { agentId, projectName: employee.projectName, instructionsDigest: profileDigest(employee),
          contextDigest: goalWorkflowAgentContextDigest(agentContext),
          provider: route.provider, model: route.model, modelSelection: route.modelSelection };
        if (reworkStage) {
          const prior = previousPolicy.participants[agentId];
          const reviewer = previousPolicy.participants[reworkStage.reviewerAgentId];
          if (!prior || prior.projectName !== binding.projectName || prior.instructionsDigest !== binding.instructionsDigest
            || prior.contextDigest !== binding.contextDigest
            || !(prior.provider === route.provider && prior.model === route.model
                && digest(prior.modelSelection) === digest(route.modelSelection)
              || role === 'executor' && recovered.routeChange && prior.modelSelection?.source === 'dsh-default'
                && route.provider === reviewer?.provider && route.model === reviewer?.model
                && digest(route.modelSelection) === digest(reviewer.modelSelection))) {
            throw new Error('goal-workflow-continuation-participant-route-conflict');
          }
        }
        if (participants[agentId] && JSON.stringify({ ...participants[agentId], roles: undefined }) !== JSON.stringify(binding)) {
          throw new Error('goal-workflow-continuation-participant-route-conflict');
        }
        participants[agentId] = { ...binding, roles: [...new Set([...(participants[agentId]?.roles ?? []), role])] };
      }
    }
    const carriedDecisions = [];
    if (previous && previous.plan_digest === goalWorkflowPlanDigest(plan)
      && JSON.parse(previous.policy_json).snapshotDigest === digest(root.snapshot)) {
      for (const decision of decisionRows(handoffId).filter((item) => item.grant_id === previous.grant_id
        && item.plan_digest === previous.plan_digest && ['pending_user','answered'].includes(item.status))) {
        const sourceTask = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(decision.task_handoff_id);
        const source = store.getHandoff(decision.task_handoff_id);
        const step = plan.steps.find((item) => item.id === decision.step_id);
        const terminal = store.db.prepare(`SELECT event_json FROM workbench_goal_workflow_continuation_events
          WHERE task_handoff_id=? AND task_request_id=? AND session_id=?
            AND event_type='task-terminal-completed' ORDER BY created_at DESC LIMIT 1`)
          .get(decision.task_handoff_id, decision.task_request_id, decision.session_id);
        let terminalResult = null;
        try { terminalResult = JSON.parse(terminal?.event_json ?? 'null'); } catch {}
        const sourceCompleted = sourceTask?.status === 'completed' && source?.execution?.status === 'completed'
          && decision.result_digest && digest(source.execution.result) === decision.result_digest
          && terminalResult?.resultDigest === decision.result_digest;
        let controlledReceipt = null;
        try { controlledReceipt = decision.controlled_wait_json ? JSON.parse(decision.controlled_wait_json) : null; } catch {}
        const controlledWait = Boolean(controlledReceipt?.hostReceipt?.kind === 'native-finalizer-limit-v1'
          && sourceTask?.status === 'failed' && source?.execution?.status === 'failed'
          && controlledReceipt.sourceEvidenceDigest && controlledReceipt.terminalReason === 'error'
          && controlledReceipt.taskRequestId === decision.task_request_id
          && controlledReceipt.sourceExecutionRequestId === decision.source_execution_request_id
          && controlledReceipt.sessionId === decision.session_id);
        if (!sourceTask || sourceTask.request_id !== decision.task_request_id || !controlledWait && sourceTask.grant_id !== decision.source_grant_id
          || !(sourceCompleted || controlledWait)
          || !source || source.execution.sessionId !== decision.session_id || source.execution.requestId !== decision.source_execution_request_id
          || step?.attempt !== decision.attempt || step.childHandoffId !== source.id) {
          throw new Error('goal-workflow-decision-renewal-binding-stale');
        }
        const answer = decision.answer_json ? JSON.parse(decision.answer_json) : null;
        if (step.status === 'rework' && decision.status === 'answered' && answer?.effect === 'continue'
          && sourceCompleted && source.execution.result && !decision.controlled_wait_json
          && (terminalResult.sourceExecutionRequestId ?? terminalResult.requestId) === decision.source_execution_request_id
          && sourceTask.role === 'executor' && sourceTask.root_handoff_id === handoffId && sourceTask.step_id === step.id
          && sourceTask.attempt === step.attempt && sourceTask.session_id === decision.session_id
          && sourceTask.authorization_id === decision.source_authorization_id) {
          const attempt = step.attempts?.at(-1);
          const review = attempt?.review?.decision === 'rework' ? attempt.review.reviewTask : null;
          const assignment = review?.handoffId ? workflow.getReviewAssignment(review.handoffId) : null;
          const reviewer = assignment && store.getHandoff(review.handoffId);
          const answerEvent = store.db.prepare(`SELECT event_json FROM workbench_goal_workflow_continuation_events
            WHERE event_key=? AND event_type='decision-answered' AND root_handoff_id=?
              AND task_handoff_id=? AND task_request_id=? AND session_id=?`)
            .get(`${decision.decision_id}:answered:${decision.version}`, handoffId, source.id, sourceTask.request_id, decision.session_id);
          let recordedAnswer;
          try { recordedAnswer = JSON.parse(answerEvent?.event_json ?? 'null'); } catch {}
          const reviewedResult = { ...source.execution.result, source: 'workbench_execution',
            submittedBy: { source: 'workflow-continuation', grantId: sourceTask.grant_id } };
          if (recordedAnswer?.optionId === answer.optionId && recordedAnswer.effect === answer.effect
            && assignment?.rootHandoffId === handoffId && assignment.stepId === step.id && assignment.attempt === step.attempt
            && assignment.sourceHandoffId === source.id && assignment.resultDigest === attempt.resultDigest
            && attempt.resultDigest === digest(reviewedResult)
            && reviewer?.agentId === assignment.reviewerAgentId && reviewer.agentId === review.reviewerAgentId
            && reviewer.agentId !== source.agentId && reviewer.execution.status === 'completed' && reviewer.execution.result
            && reviewer.execution.sessionId === review.sessionId && reviewer.execution.requestId === review.requestId) {
            // The new grant uses the rework binding below. The old answer stays with the returned result.
            continue;
          }
        }
        const validStepStatus = decision.status === 'answered' ? ['submitted','accepted','dispatched'] : ['submitted','dispatched'];
        if (!validStepStatus.includes(step.status)) throw new Error('goal-workflow-decision-renewal-binding-stale');
        const version = decision.version + (decision.status === 'pending_user' ? 1 : 0);
        carriedDecisions.push({ decisionId: decision.decision_id, sourceGrantId: decision.source_grant_id,
          stepId: decision.step_id, attempt: decision.attempt, status: decision.status, waitKind: decision.wait_kind ?? 'user',
          ...(controlledWait ? { controlledWait: true } : {}),
          version, question: decision.question, answer, resultDigest: decision.result_digest,
          bindingDigest: decisionBindingDigest(decision, version) });
      }
    }
    if (fileTools !== null && (!fileTools || typeof fileTools !== 'object'
      || Object.keys(fileTools).sort().join(',') !== 'permissionPreset,presetSpec,workspaceCanonicalPath,workspaceId,workspacePath'
      || typeof fileTools.workspaceId !== 'string' || !fileTools.workspaceId
      || typeof fileTools.workspacePath !== 'string' || !fileTools.workspacePath
      || typeof fileTools.workspaceCanonicalPath !== 'string' || !fileTools.workspaceCanonicalPath
      || typeof fileTools.permissionPreset !== 'string' || !fileTools.permissionPreset
      || !['read-only','workspace-write'].includes(fileTools.presetSpec?.sandbox)
      || !['ask','never'].includes(fileTools.presetSpec?.approval)
      || Object.keys(fileTools.presetSpec ?? {}).sort().join(',') !== 'approval,sandbox')) {
      throw new Error('goal-workflow-continuation-file-tools-selection-invalid');
    }
    const fileToolsBinding = fileTools ? { version: 1, selection: fileTools, digest: digest(fileTools) } : null;
    if (!fileToolsBinding && plan.steps.some((step) => step.requiredFiles?.length || step.executionKind === 'file_write')) {
      throw new Error('goal-workflow-required-files-workspace-required');
    }
    const reworkBindings = plan.steps.filter((step) => step.status === 'rework').map((step) => {
      const sourceAttempt = step.attempts?.at(-1);
      if (!sourceAttempt || sourceAttempt.attempt !== step.attempt || sourceAttempt.status !== 'rework'
        || sourceAttempt.review?.decision !== 'rework' || !/^[a-f0-9]{64}$/.test(sourceAttempt.resultDigest ?? '')
        || digest(sourceAttempt.review) !== digest(step.review)) throw new Error('goal-workflow-continuation-rework-binding-invalid');
      return { stepId: step.id, sourceAttempt: sourceAttempt.attempt, sourceChildHandoffId: sourceAttempt.childHandoffId,
        sourceResultDigest: sourceAttempt.resultDigest, sourceReviewDigest: digest(sourceAttempt.review) };
    });
    const finalTextPlan = !fileToolsBinding && plan.steps.every(step => step.executionKind === 'local_text' && !step.requiredFiles?.length);
    const routineRework = !previous && !deferDiscovery && !ownerRecoveryEvidence
      && plan.steps.every(step => step.status === 'planned' && step.attempt === 0)
      && store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_goal_automation'").get()
      && store.db.prepare(`SELECT 1 FROM workbench_ceo_goal_plans p
        JOIN workbench_ceo_goal_automation a ON a.target_id=p.target_id AND a.plan_handoff_id=p.handoff_id
        WHERE json_extract(p.receipt_json,'$.handoffId')=? AND (a.pause_reason IS NULL OR a.pause_reason='needs-file-workspace')`).get(root.id)
      ? { ...(!fileToolsBinding ? { finalTextReview: true } : {}),
          ...(finalTextPlan && ceoGoalRequestsToolFreeOutput(root.goal) ? { toolFreeExecutor: true } : {}),
          ...(rememberedWorkspaceScopeId ? { rememberedWorkspaceScopeId } : {}) } : null;
    const remainingSteps = plan.steps.filter(step => step.status !== 'accepted');
    const independentTextRenewal = finalTextPlan && previous?.status === 'paused' && !ownerRecoveryEvidence && !deferDiscovery
      && ['dispatch-budget-exhausted','model-request-budget-exhausted'].includes(previous.reason)
      && (previousPolicy?.finalTextReview === true || previousPolicy?.routineRework?.finalTextReview === true)
      && remainingSteps.length === 1 && reworkBindings.length === 1
      && remainingSteps[0].review?.reviewedBy?.source === 'agent' && Boolean(remainingSteps[0].review?.reviewTask?.handoffId);
    const ownerReview = remainingSteps[0]?.review;
    const ownerToolFreeRework = finalTextPlan && previous?.status === 'paused' && previous.reason === 'independent-review-did-not-accept'
      && !ownerRecoveryEvidence && !deferDiscovery && !previousPolicy?.fileTools
      && (previousPolicy?.finalTextReview === true || previousPolicy?.routineRework?.finalTextReview === true)
      && remainingSteps.length === 1 && reworkBindings.length === 1 && ownerReview?.reviewedBy?.source === 'owner'
      && ceoGoalRequestsToolFreeOutput((ownerReview.note ?? '').replaceAll('、', '，'));
    const finalTextReview = !routineRework && finalTextPlan
      && (ownerToolFreeRework || independentTextRenewal || recovered?.textOnly || previousPolicy?.finalTextReview === true
        || previous?.reason === 'owner-delivery-returned' && previousPolicy?.routineRework?.finalTextReview === true);
    const toolFreeExecutor = finalTextReview && (ownerToolFreeRework || ceoGoalRequestsToolFreeOutput(root.goal)
      && (previousPolicy?.toolFreeExecutor === true || previousPolicy?.routineRework?.toolFreeExecutor === true));
    const ownerReturnedTextSteps = finalTextReview && previous?.reason === 'owner-delivery-returned'
      && !ownerRecoveryEvidence && !deferDiscovery
      ? plan.steps.filter(step => step.status === 'rework' && step.review?.ownerDeliveryReturn === true
        && step.review.reviewedBy?.source === 'owner').map(step => step.id) : [];
    const policy = { version: 1, rootHandoffId: root.id, goal: root.goal, cardId: root.cardId,
      projectName: root.snapshot.card?.projectName ?? null, agentId: root.agentId,
      snapshotDigest: digest(root.snapshot), plan: boundPlan, participants,
      carriedDecisions,
      acceptedResultDigests: plan.steps.filter((step) => step.status === 'accepted').map((step) => ({ stepId: step.id,
        resultDigest: step.attempts?.at(-1)?.resultDigest ?? null, reviewDigest: digest(step.review ?? null) })),
      ...(reworkBindings.length ? { reworkBindings } : {}),
      ...(recoveredTextRework ? { recoveredTextRework } : {}),
      ...(ownerReturnedTextSteps.length ? { ownerReturnedTextSteps } : {}),
      ...(finalTextReview ? { finalTextReview: true } : {}),
      ...(toolFreeExecutor ? { toolFreeExecutor: true } : {}),
      ...(routineRework ? { routineRework } : {}),
      ...(fileToolsBinding ? { fileTools: fileToolsBinding } : {}),
      operations: ['native_text', 'independent_review'], archiveExcerpts: false, metrics: false,
      osFiles: false, terminal: false, network: false, externalSend: false,
      ...(deferDiscovery ? { deferDiscoveryUntilClaim: true, discoverySubjects } : {}) };
    const planDigest = goalWorkflowPlanDigest(plan);
    const usedDispatches = previous?.dispatches ?? 0;
    const usedModelRequests = previous?.model_requests ?? 0;
    const remainingDispatches = plan.steps.filter((step) => ['planned','rework'].includes(step.status)).length * 2
      + plan.steps.filter((step) => step.status === 'dispatched' || step.status === 'submitted').length;
    const previousStamp = previousGrantStamp(previous);
    const additionalTextRequests = minimumRoutineStepRequests(false, true);
    const recommendedModelRequests = ownerToolFreeRework && previous.max_model_requests >= usedModelRequests + additionalTextRequests
      ? previous.max_model_requests
      : independentTextRenewal && usedModelRequests + additionalTextRequests <= 100
        ? usedModelRequests + additionalTextRequests
        : !previous && plan.steps.every(step => step.status === 'planned')
          ? Math.min(100, Math.max(8, plan.steps.length * (fileToolsBinding ? 8 : minimumRoutineStepRequests(false)))) : null;
    return { ...policy, planDigest, usedDispatches, usedModelRequests, maxDispatches: usedDispatches + remainingDispatches + (routineRework ? 2 : 0),
      previousGrant: previousStamp, ...(ownerRecoveryEvidence ? { ownerRecoveryEvidence } : {}),
      ...(recommendedModelRequests ? { recommendedModelRequests } : {}),
      previewDigest: digest({ policy, planDigest, previousGrant: previousStamp, ownerRecoveryEvidence,
        ...(rememberedWorkspaceScopeId ? { rememberedWorkspaceScopeId } : {}) }) };
  }

  function get(handoffId) {
    const grant = publicGrant(getRow(handoffId));
    if (!grant) return null;
    const tasks = store.db.prepare(`SELECT request_id AS requestId,handoff_id AS handoffId,step_id AS stepId,attempt,role,agent_id AS agentId,
        pending_only AS pendingOnly,activation_state AS activationState,status
      FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=? ORDER BY rowid`).all(handoffId)
      .map((task) => ({ ...task, executionStatus: task.handoffId ? store.getHandoff(task.handoffId)?.execution?.status ?? 'missing' : null }));
    if (grant.policy?.failedReviewRecovery) {
      const b = grant.policy.failedReviewRecovery;
      b.status = failedReviewRecoveryStatus(store, getRow(handoffId));
    }
    const activeTasks = grant.policy?.failedReviewRecovery
      ? tasks.filter((task) => task.handoffId === grant.policy.failedReviewRecovery.handoffId) : tasks;
    const unknown = activeTasks.some((task) => task.status === 'unknown' || task.executionStatus === 'interrupted'
      || task.executionStatus === 'failed' && task.status !== 'completed');
    const failed = activeTasks.some((task) => task.executionStatus === 'failed' && task.status === 'completed');
    const cancelled = activeTasks.some((task) => task.executionStatus === 'cancelled' || task.status === 'cancelled');
    const controlledWait = decisionRows(handoffId).some((item) => item.controlled_wait_json
      && tasks.some((task) => task.handoffId === item.task_handoff_id && task.status === 'failed'));
    if (['cancelled','revoked','complete'].includes(grant.status)) {
      return { ...grant, tasks, decisions: decisionRows(handoffId).map((item) => decisionPublic(item)) };
    }
    return { ...grant, status: controlledWait ? 'controlled-wait' : failed ? 'failed-result' : cancelled ? 'cancelled-result'
      : unknown && ['active','paused'].includes(grant.status) ? 'unknown-result' : grant.status, tasks,
      decisions: decisionRows(handoffId).map((item) => decisionPublic(item)) };
  }

  function ownerRecoveryBinding(handoffId, { authorizationId, sourceEvidence, expectedRecovery = null, allowInactiveNative = false } = {}) {
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
    if (!task) return null;
    const row = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(task.grant_id);
    const handoff = store.getHandoff(handoffId);
    const root = row && store.getHandoff(row.root_handoff_id);
    const plan = root && workflow.get(root.id);
    let policy = null;
    try { policy = row && JSON.parse(row.policy_json); } catch {}
    const step = policy?.plan?.find((item) => item.id === task.step_id);
    const participant = policy?.participants?.[task.agent_id];
    const native = store.getNativeTextAuthorization(handoffId);
    const queue = store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(handoffId);
    const decision = store.db.prepare(`SELECT * FROM workbench_goal_workflow_decisions WHERE task_handoff_id=?
      AND task_request_id=? AND source_execution_request_id=? AND session_id=?
      ORDER BY version DESC LIMIT 1`).get(handoffId, task.request_id, handoff?.execution?.requestId,
      handoff?.execution?.sessionId);
    let controlledWait = null;
    try { controlledWait = decision?.controlled_wait_json ? JSON.parse(decision.controlled_wait_json) : null; } catch {}
    const expectedAgentId = task.role === 'executor' ? step?.assigneeId : step?.reviewerAgentId;
    const fileTools = policy?.fileTools;
    const fileWriteRecovery = step?.executionKind === 'file_write' && task.role === 'executor'
      && Array.isArray(step.requiredFiles) && step.requiredFiles.length > 0
      && validFileToolsBinding(fileTools) && native?.allowDshFileTools === true;
    const employee = store.getEnabledAgentProfile(task.agent_id);
    const org = store.getOrganizationCatalog();
    const context = employee && { id: employee.id, name: employee.name, description: employee.description,
      projectName: employee.projectName, roleLabel: employee.roleLabel ?? null,
      position: org.positions.find((item) => item.id === employee.positionId) ?? null,
      skills: org.skills.filter((item) => (employee.skillIds ?? []).includes(item.id)) };
    const currentContextDigest = context && goalWorkflowAgentContextDigest(context);
    const controlledWaitRecovery = Boolean(controlledWait && decision?.status === 'answered'
      && JSON.parse(decision.answer_json ?? 'null')?.effect === 'continue' && handoff?.execution?.status === 'failed'
      && ['failed','queued'].includes(task?.status) && ['done','claimed'].includes(queue?.state) && sourceEvidence?.controlledWait === true
      && sourceEvidence.controlledWaitReceipt?.kind === 'native-finalizer-limit-v1'
      && controlledWait.decisionId === decision.decision_id && controlledWait.decisionVersion === decision.version
      && controlledWait.taskRequestId === task.request_id && controlledWait.sourceExecutionRequestId === handoff.execution.requestId
      && (controlledWait.hostReceipt ?? controlledWait).authorizationId === decision.source_authorization_id
      && controlledWait.sessionId === handoff.execution.sessionId
      && controlledWait.sourceEvidenceDigest === sourceEvidence.sourceEvidenceDigest
      && controlledWait.terminalSeq === sourceEvidence.terminalSeq
      && (controlledWait.summaryDigest == null || controlledWait.summaryDigest === sourceEvidence.summaryDigest));
    if (!row || !handoff || !root || !plan || !policy || !step || !participant || !employee
      || !['paused','active'].includes(row.status) || row.expires_at <= Date.now()
      || row.model_requests >= row.max_model_requests
      || !(['unknown','queued'].includes(task.status) || controlledWaitRecovery) || task.root_handoff_id !== root.id || task.handoff_id !== handoffId
      || task.agent_id !== handoff.agentId || expectedAgentId !== task.agent_id
      || !(handoff.execution.status === 'interrupted' || controlledWaitRecovery) || !handoff.execution.sessionId || !handoff.execution.requestId
      || handoff.execution.result !== null || thisStoreExecutionSource(handoffId, handoff.execution.requestId, handoff.execution.sessionId) !== null
      || !(queue?.state === 'claimed' || controlledWaitRecovery) || !native || native.authorizationId !== authorizationId
      || (!allowInactiveNative && (native.revokedAt || native.expiresAt <= Date.now() || native.modelRequests >= native.maxModelRequests))
      || (!allowInactiveNative && !controlledWaitRecovery && native.maxModelRequests > row.max_model_requests - row.model_requests)
      || (!allowInactiveNative && native.expiresAt > row.expires_at)
      || native.provider !== participant.provider || native.model !== participant.model
      || JSON.stringify(native.modelSelection) !== JSON.stringify(participant.modelSelection)
      || native.allowArchiveExcerpts !== false || native.archiveScopeDigest !== null
      || (decision && !controlledWaitRecovery && decision.source_authorization_id !== task.authorization_id)
      || employee.status !== 'enabled' || profileDigest(employee) !== participant.instructionsDigest
      || currentContextDigest !== participant.contextDigest
      || goalWorkflowPlanDigest(plan) !== row.plan_digest || !(step.executionKind === 'local_text' || fileWriteRecovery)
      || step.status === 'accepted' || !sourceEvidence || sourceEvidence.handoffId !== handoffId
      || sourceEvidence.sessionId !== handoff.execution.sessionId || sourceEvidence.requestId !== handoff.execution.requestId
      || !Number.isSafeInteger(sourceEvidence.terminalSeq)
      || !Number.isSafeInteger(sourceEvidence.snapshotCursor) || !/^[a-f0-9]{64}$/.test(sourceEvidence.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(sourceEvidence.originalTurnDigest ?? '')) {
      throw new Error('goal-workflow-continuation-owner-recovery-binding-invalid');
    }
    const binding = { version: 1, rootHandoffId: root.id, grantId: row.grant_id, handoffId,
      taskRequestId: task.request_id, stepId: task.step_id, attempt: task.attempt, role: task.role, agentId: task.agent_id,
      sessionId: handoff.execution.sessionId, sourceRequestId: handoff.execution.requestId,
      terminalSeq: sourceEvidence.terminalSeq, terminalReason: sourceEvidence.terminalReason,
      ...(controlledWaitRecovery ? { controlledWait: { decisionId: decision.decision_id, decisionVersion: decision.version,
        receiptDigest: createHash('sha256').update(JSON.stringify(controlledWait), 'utf8').digest('hex') } } : {}),
      terminalTurn: sourceEvidence.terminalTurn, snapshotCursor: sourceEvidence.snapshotCursor,
      sourceEvidenceDigest: sourceEvidence.sourceEvidenceDigest, originalTurnDigest: sourceEvidence.originalTurnDigest,
      checkpointVersion: sourceEvidence.checkpointVersion, packetVersion: sourceEvidence.packetVersion,
      summaryDigest: sourceEvidence.summaryDigest, planDigest: row.plan_digest,
      rootSnapshotDigest: digest(root.snapshot), policyDigest: digest(policy),
      parentExpiresAt: row.expires_at, parentMaxDispatches: row.max_dispatches, parentDispatches: row.dispatches,
      parentMaxModelRequests: row.max_model_requests, parentModelRequests: row.model_requests,
      previousAuthorizationId: task.authorization_id ?? null, authorizationId,
      participantDigest: digest(participant), provider: native.provider, model: native.model, modelSelection: native.modelSelection };
    if (fileWriteRecovery) binding.fileTools = fileTools;
    if (expectedRecovery) {
      if (task.authorization_id !== expectedRecovery.previousAuthorizationId && task.authorization_id !== authorizationId) {
        throw new Error('goal-workflow-continuation-owner-recovery-authorization-raced');
      }
      const comparable = { ...binding, previousAuthorizationId: expectedRecovery.previousAuthorizationId };
      if (JSON.stringify(comparable) !== JSON.stringify(expectedRecovery)) {
        throw new Error('goal-workflow-continuation-owner-recovery-binding-changed');
      }
      return expectedRecovery;
    }
    return binding;
  }

  function thisStoreExecutionSource(handoffId, requestId, sessionId) {
    return store.getExecutionSourceId(handoffId, requestId, sessionId);
  }

  function hasUnknown(handoffId) {
    return Boolean(store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks t
      LEFT JOIN workbench_handoffs h ON h.id=t.handoff_id WHERE t.root_handoff_id=?
      AND (t.status='unknown' OR h.execution_status='interrupted' OR h.execution_status='failed' AND t.status!='completed') LIMIT 1`).get(handoffId));
  }

  function hasFailed(handoffId) {
    return Boolean(store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks t
      JOIN workbench_handoffs h ON h.id=t.handoff_id WHERE t.root_handoff_id=?
      AND (h.execution_status='failed' AND t.status='completed' OR h.execution_status='cancelled') LIMIT 1`).get(handoffId));
  }

  const decisionRows = (handoffId = null) => store.db.prepare(`SELECT * FROM workbench_goal_workflow_decisions
    ${handoffId ? 'WHERE root_handoff_id=?' : ''} ORDER BY updated_at DESC,decision_id`).all(...(handoffId ? [handoffId] : []));
  function hasCurrentDecisionGate(handoffId, row = getRow(handoffId)) {
    return Boolean(row && store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_decisions
      WHERE root_handoff_id=? AND grant_id=? AND plan_digest=? AND (status IN ('pending_user','stale')
        OR status='answered' AND controlled_wait_json IS NOT NULL AND EXISTS (
          SELECT 1 FROM workbench_goal_workflow_continuation_tasks t WHERE t.handoff_id=task_handoff_id AND t.status='failed')) LIMIT 1`)
      .get(handoffId, row.grant_id, row.plan_digest));
  }
  const externalConditionEventKey = (row) => `${row.decision_id}:external-check:${row.version}:waiting`;

  function externalConditionReceipt(row) {
    if (row.wait_kind !== 'external') return null;
    const event = store.db.prepare(`SELECT event_json FROM workbench_goal_workflow_continuation_events
      WHERE event_key=? AND event_type='external-condition-checked'`).get(externalConditionEventKey(row));
    try { return event ? JSON.parse(event.event_json) : null; }
    catch { return null; }
  }

  function ordinaryDecisionBindingCurrent(found, row, task, handoff, plan, step, root, policy) {
    if (!row || task?.status !== 'completed' || handoff?.execution.status !== 'completed' || !found.result_digest) return false;
    const authorization = store.getNativeTextAuthorization(handoff.id);
    const carriedBinding = policy?.carriedDecisions?.find((item) => item.decisionId === found.decision_id);
    const carriedDecision = Boolean(carriedBinding && carriedBinding.version === found.version
      && carriedBinding.bindingDigest === decisionBindingDigest(found));
    const terminalEvent = store.db.prepare(`SELECT event_json FROM workbench_goal_workflow_continuation_events
      WHERE task_handoff_id=? AND task_request_id=? AND session_id=? AND event_type='task-terminal-completed'
      ORDER BY created_at DESC LIMIT 1`)
      .get(found.task_handoff_id, found.task_request_id, found.session_id);
    let terminalDigest = null;
    let terminalRequestId = null;
    try {
      const terminalData = JSON.parse(terminalEvent?.event_json ?? 'null');
      terminalDigest = terminalData?.resultDigest ?? null;
      terminalRequestId = terminalData?.sourceExecutionRequestId ?? terminalData?.requestId ?? null;
    } catch {}
    return Boolean(row && row.grant_id === found.grant_id && row.plan_digest === found.plan_digest
      && ['active','paused'].includes(row.status) && row.expires_at > Date.now()
      && row.model_requests <= row.max_model_requests && row.dispatches <= row.max_dispatches
      && task?.request_id === found.task_request_id && task?.grant_id === (found.source_grant_id ?? found.grant_id)
      && task?.session_id === found.session_id && task?.status === 'completed'
      && handoff?.execution.status === 'completed' && handoff.execution.sessionId === found.session_id
      && handoff.execution.requestId === found.source_execution_request_id && handoff.execution.result !== null
      && found.result_digest && found.result_digest === digest(handoff.execution.result) && terminalDigest === found.result_digest
      && terminalRequestId === found.source_execution_request_id
      && authorization?.authorizationId === task.authorization_id && !authorization.revokedAt
      && (authorization.expiresAt > Date.now() || carriedDecision)
      && ['active','exhausted','expired'].includes(authorization.status)
      && ((found.source_grant_id ?? found.grant_id) === row.grant_id || carriedDecision)
      && plan?.status === 'active' && goalWorkflowPlanDigest(plan) === found.plan_digest
      && root && digest(root.snapshot) === policy.snapshotDigest && root.cardId === policy.cardId
      && (root.snapshot.card?.projectName ?? null) === policy.projectName
      && step?.status === 'submitted' && step.attempt === found.attempt && step.childHandoffId === found.task_handoff_id);
  }

  function decisionPublic(row) {
    if (!row) return null;
    const parentRow = getRow(row.root_handoff_id);
    const currentGrant = parentRow?.grant_id === row.grant_id && parentRow.plan_digest === row.plan_digest
      && ['active','paused'].includes(parentRow.status);
    let options; let answer; let controlledWait;
    try {
      options = JSON.parse(row.options_json);
      if (!Array.isArray(options)) throw new Error("decision-data-invalid");
      answer = row.answer_json ? JSON.parse(row.answer_json) : null;
      controlledWait = row.controlled_wait_json ? JSON.parse(row.controlled_wait_json) : null;
    } catch {
      const needsBindingReview = currentGrant && row.status !== 'answered';
      return { decisionId: row.decision_id, rootHandoffId: row.root_handoff_id, handoffId: row.task_handoff_id,
        attempt: row.attempt, version: row.version, question: row.question, status: 'stale', reason: 'decision-data-invalid',
        ...(needsBindingReview ? { needsBindingReview: true, waitState: 'binding-review', answerReady: false } : {}) };
    }
    const plan = workflow.get(row.root_handoff_id);
    const rootHandoff = store.getHandoff(row.root_handoff_id);
    const rootGrant = publicGrant(parentRow);
    const currentStep = plan?.steps?.find((item) => item.id === row.step_id);
    const source = store.getHandoff(row.task_handoff_id);
    const sourceTask = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(row.task_handoff_id);
    const sourceQueue = store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(row.task_handoff_id);
    const checkpoint = store.db.prepare('SELECT checkpoint_json FROM workbench_context_governance WHERE handoff_id=?').get(row.task_handoff_id);
    let checkpointData = null;
    try { checkpointData = checkpoint ? JSON.parse(checkpoint.checkpoint_json) : null; } catch {}
    const pendingUser = row.status === 'pending_user';
    const hostReceipt = controlledWait?.hostReceipt ?? controlledWait;
    const controlledWaitSourceValid = Boolean(['pending_user','answered'].includes(row.status)
      && source?.execution?.status === 'failed' && source.execution.result == null && sourceTask?.status === 'failed'
      && sourceQueue?.state === 'done' && sourceTask.request_id === row.task_request_id
      && sourceTask.root_handoff_id === row.root_handoff_id && sourceTask.grant_id === row.grant_id
      && source.execution.requestId === row.source_execution_request_id && source.execution.sessionId === row.session_id
      && parentRow?.grant_id === row.grant_id && parentRow.plan_digest === row.plan_digest
      && !['cancelled','complete'].includes(parentRow.status) && plan?.status === 'active'
      && goalWorkflowPlanDigest(plan) === row.plan_digest && rootGrant?.policy?.snapshotDigest === digest(rootHandoff?.snapshot)
      && hostReceipt?.kind === 'native-finalizer-limit-v1' && hostReceipt.handoffId === row.task_handoff_id
      && hostReceipt.rootHandoffId === row.root_handoff_id && hostReceipt.decisionId === row.decision_id
      && hostReceipt.decisionVersion === row.version && hostReceipt.taskRequestId === row.task_request_id
      && hostReceipt.sourceExecutionRequestId === row.source_execution_request_id && hostReceipt.sessionId === row.session_id
      && hostReceipt.authorizationId === row.source_authorization_id && hostReceipt.planDigest === row.plan_digest
      && controlledWait?.decisionVersion === row.version
      && hostReceipt.decisionVersion === (controlledWait?.sourceDecisionVersion ?? row.version)
      && (() => { const { receiptDigest, ...base } = hostReceipt; return receiptDigest === digest(base); })());
    const workflowState = rootGrant?.status === 'complete' ? 'business_complete'
      : pendingUser && controlledWait ? 'controlled_wait'
      : pendingUser && source?.execution?.status === 'completed' ? (row.wait_kind === 'external' ? 'waiting_external' : 'waiting_user')
      : pendingUser && ['running','starting'].includes(source?.execution?.status) ? 'waiting_finalization'
        : !['active','child'].includes(plan?.status) ? 'unknown'
          : ['failed','cancelled'].includes(source?.execution?.status) ? 'failed'
            : source?.execution?.status === 'interrupted' || source?.execution?.status === 'unknown' ? 'unknown'
              : source?.execution?.status === 'completed' ? 'round_ended'
                  : ['running','starting'].includes(source?.execution?.status) ? 'running' : 'pending';
    const status = pendingUser && (!currentGrant || parentRow.expires_at <= Date.now()) ? 'stale' : row.status;
    const finishedSource = source?.execution?.status === 'completed' && sourceTask?.status === 'completed' && Boolean(row.result_digest);
    const answerReady = status === 'pending_user' && (controlledWait
      ? controlledWaitSourceValid
      : ordinaryDecisionBindingCurrent(row, parentRow, sourceTask, source, plan, currentStep, rootHandoff, rootGrant?.policy));
    const needsBindingReview = currentGrant && (status === 'stale'
      || pendingUser && (finishedSource || controlledWait) && !answerReady);
    const sourceAttempt = currentStep?.attempts?.find((item) => item.attempt === row.attempt && item.childHandoffId === row.task_handoff_id);
    const resultSummary = sourceAttempt?.result?.summary ?? (currentStep?.attempt === row.attempt
      && currentStep.childHandoffId === row.task_handoff_id ? currentStep.result?.summary ?? null : null);
    return { decisionId: row.decision_id, rootHandoffId: row.root_handoff_id, grantId: row.grant_id, sourceGrantId: row.source_grant_id ?? row.grant_id,
      planDigest: row.plan_digest, stepId: row.step_id, attempt: row.attempt, handoffId: row.task_handoff_id,
      taskRequestId: row.task_request_id, requestId: row.source_execution_request_id, sessionId: row.session_id, question: row.question, options,
      recommendedOptionId: row.recommended_option_id, waitKind: row.wait_kind ?? 'user', version: row.version, status, answer,
      conditionReceipt: externalConditionReceipt(row),
      resultDigest: row.result_digest ?? null, resultSummary,
      controlledWait, controlledWaitSourceValid,
      sourceExecutionStatus: source?.execution?.status ?? 'missing',
      workflowState, checkpointBlockers: checkpointData?.blockers ?? [],
      checkpointNextStep: checkpointData?.nextStep ?? null,
      answerReady, ...(needsBindingReview ? { needsBindingReview: true } : {}),
      waitState: needsBindingReview ? 'binding-review' : finishedSource
        ? (row.wait_kind === 'external' ? 'waiting-external' : 'waiting-user')
        : ['running','starting'].includes(source?.execution?.status) || source?.execution?.status === 'completed' ? 'waiting-finalization'
          : ['interrupted','unknown'].includes(source?.execution?.status) || sourceTask?.status === 'unknown' ? 'result-unknown'
              : source?.execution?.status === 'failed' && controlledWait ? 'controlled-wait'
                : source?.execution?.status === 'failed' ? 'failed'
              : source?.execution?.status === 'cancelled' || sourceTask?.status === 'cancelled' ? 'cancelled' : 'result-unknown',
      completedSteps: (plan?.steps ?? []).filter((item) => item.status === 'accepted').map((item) => ({ stepId: item.id, title: item.title, resultSummary: item.result?.summary ?? null })),
      remainingSteps: (plan?.steps ?? []).filter((item) => item.status !== 'accepted').map((item) => ({ stepId: item.id, title: item.title, status: item.status })),
      blockedReason: rootGrant?.reason ?? null,
      createdAt: row.created_at, updatedAt: row.updated_at };
  }
  function logEvent(row, task, eventType, event, eventKey) {
    store.db.prepare(`INSERT OR IGNORE INTO workbench_goal_workflow_continuation_events
      (event_key,root_handoff_id,grant_id,task_handoff_id,task_request_id,session_id,authorization_id,event_type,event_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(eventKey, row.root_handoff_id, row.grant_id, task?.handoff_id ?? null,
      task?.request_id ?? null, task?.session_id ?? null, task?.authorization_id ?? null,
      eventType, JSON.stringify({ ruleVersion: RULE_VERSION, ...event }), new Date().toISOString());
  }

  function askDecision({ handoffId, sessionId, requestId, question, options, recommendedOptionId, waitKind = 'user' } = {}) {
    if (typeof question !== 'string' || !question.trim() || question.trim().length > 1000
      || !Array.isArray(options) || options.length < 2 || options.length > 6
      || options.some((item) => !item || (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
        || Reflect.ownKeys(item).length !== 4 || typeof item.id !== 'string' || !/^[a-zA-Z0-9._-]{1,40}$/.test(item.id)
        || typeof item.label !== 'string' || !item.label.trim() || item.label.trim().length > 120
        || typeof item.impact !== 'string' || !item.impact.trim() || item.impact.trim().length > 300
        || !['continue','stay_paused'].includes(item.effect))
      || !['user','external'].includes(waitKind)
      || new Set(options.map((item) => item.id)).size !== options.length
      || !options.some((item) => item.id === recommendedOptionId)) throw new Error('goal-workflow-decision-invalid');
    const task = store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks
      WHERE handoff_id=? AND role='executor'`).get(handoffId);
    const handoff = store.getHandoff(handoffId);
    const row = task && getRow(task.root_handoff_id);
    const plan = row && workflow.get(row.root_handoff_id);
    const step = plan?.steps.find((item) => item.id === task.step_id);
    const native = handoff && store.getNativeTextAuthorization(handoffId);
    const policy = row && JSON.parse(row.policy_json);
    const root = row && store.getHandoff(row.root_handoff_id);
    if (!task || !row || !handoff || !['active','paused'].includes(row.status)
      || (row.status === 'paused' && row.reason !== 'awaiting-user-decision') || row.expires_at <= Date.now()
      || row.model_requests >= row.max_model_requests || row.dispatches >= row.max_dispatches
      || task.root_handoff_id !== row.root_handoff_id || task.grant_id !== row.grant_id
      || !store.isGoalWorkflowContinuationTaskValid(task, handoff, native)
      || task.agent_id !== handoff.agentId || task.agent_id !== step?.assigneeId || task.session_id !== sessionId
      || goalWorkflowPlanDigest(plan) !== row.plan_digest
      || policy?.snapshotDigest !== digest(root?.snapshot) || root?.cardId !== policy.cardId
      || (root?.snapshot?.card?.projectName ?? null) !== policy.projectName
      || task.status !== 'running' || handoff.execution.status !== 'running'
      || handoff.execution.sessionId !== sessionId || handoff.execution.requestId !== requestId
      || !step || step.status !== 'dispatched' || step.attempt !== task.attempt || step.childHandoffId !== handoffId
      || !native?.authorizationId || native.authorizationId !== task.authorization_id
      || !['active','exhausted'].includes(native.status) || native.revokedAt || native.expiresAt <= Date.now()) {
      throw new Error('goal-workflow-decision-task-binding-stale');
    }
    const existing = store.db.prepare(`SELECT * FROM workbench_goal_workflow_decisions
      WHERE root_handoff_id=? AND step_id=? AND attempt=?`).get(row.root_handoff_id, step.id, step.attempt);
    if (existing?.status === 'answered') throw new Error('goal-workflow-decision-already-answered');
    const at = new Date().toISOString();
    const values = { question: question.trim(), options: options.map((item) => ({ id: item.id, label: item.label.trim(), impact: item.impact.trim(), effect: item.effect })), recommendedOptionId };
    const decisionId = existing?.decision_id ?? randomUUID();
    if (existing?.status === 'pending_user' && existing.task_handoff_id === handoff.id
      && existing.task_request_id === task.request_id && existing.source_execution_request_id === requestId && existing.session_id === sessionId
      && existing.question === values.question && existing.options_json === JSON.stringify(values.options)
      && existing.recommended_option_id === recommendedOptionId && (existing.wait_kind ?? 'user') === waitKind) return decisionPublic(existing);
    const version = (existing?.version ?? 0) + 1;
    const sameSource = existing?.task_handoff_id === handoff.id && existing?.source_execution_request_id === requestId
      && existing?.session_id === sessionId && existing?.source_authorization_id === native.authorizationId;
    const sourceModelRequestBaseline = sameSource ? existing.source_model_request_baseline : native.modelRequests;
    store.transaction(() => {
      if (existing) {
        const changed = store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET grant_id=?,source_grant_id=?,plan_digest=?,task_handoff_id=?,task_request_id=?,source_execution_request_id=?,source_authorization_id=?,source_model_request_baseline=?,session_id=?,
          question=?,options_json=?,recommended_option_id=?,wait_kind=?,result_digest=NULL,version=?,status='pending_user',answer_json=NULL,updated_at=? WHERE decision_id=? AND version=? AND status IN ('pending_user','stale')`)
        .run(row.grant_id, row.grant_id, row.plan_digest, handoff.id, task.request_id, requestId, native.authorizationId, sourceModelRequestBaseline, sessionId, values.question, JSON.stringify(values.options),
          recommendedOptionId, waitKind, version, at, decisionId, existing.version);
        if (Number(changed.changes) !== 1) throw new Error('goal-workflow-decision-version-conflict');
      } else store.db.prepare(`INSERT INTO workbench_goal_workflow_decisions
        (decision_id,root_handoff_id,grant_id,source_grant_id,plan_digest,step_id,attempt,task_handoff_id,task_request_id,source_execution_request_id,source_authorization_id,source_model_request_baseline,session_id,question,options_json,
         recommended_option_id,wait_kind,version,status,answer_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending_user',NULL,?,?)`).run(decisionId, row.root_handoff_id, row.grant_id, row.grant_id, row.plan_digest,
        step.id, step.attempt, handoff.id, task.request_id, requestId, native.authorizationId, sourceModelRequestBaseline, sessionId, values.question, JSON.stringify(values.options), recommendedOptionId, waitKind, version, at, at);
      const answer = { decisionId, version, ...values };
      logEvent(row, task, 'decision-asked', answer, `${decisionId}:asked:${version}`);
    });
    return decisionPublic(store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(decisionId));
  }

  async function answerDecision({ decisionId, expectedVersion, optionId } = {}) {
    let found = store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(decisionId);
    if (found?.status === 'pending_user') {
      const source = store.getHandoff(found.task_handoff_id);
      const currentGrant = getRow(found.root_handoff_id);
      const task = store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(found.task_handoff_id);
      if (source?.execution.status === 'completed' && currentGrant && (task?.status !== 'completed' || !found.result_digest)) {
        await onTerminal(source.id);
        found = store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(decisionId);
      }
    }
    if (!found || found.version !== expectedVersion) throw new Error('goal-workflow-decision-stale');
    if (found.status === 'answered') {
      const prior = JSON.parse(found.answer_json ?? 'null');
      if (prior?.optionId !== optionId) throw new Error('goal-workflow-decision-answer-conflict');
      if (prior.effect === 'continue' && found.controlled_wait_json && typeof resumeControlledWait === 'function') {
        const continued = await resumeControlledWait({ handoffId: found.task_handoff_id, decisionId, decisionVersion: expectedVersion });
        return { decision: decisionPublic(found), continuation: get(found.root_handoff_id),
          ...(continued?.status === 'started' ? { controlledWaitResumed: true } : { continuationError: continued?.blockedReason ?? 'goal-workflow-controlled-wait-resume-blocked' }),
          alreadyAnswered: true };
      }
      return { decision: decisionPublic(found), continuation: get(found.root_handoff_id), alreadyAnswered: true };
    }
    if (found.status !== 'pending_user') throw new Error('goal-workflow-decision-stale');
    const sourceNow = store.getHandoff(found.task_handoff_id);
    const taskNow = store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(found.task_handoff_id);
    if (sourceNow?.execution?.status === 'cancelled' || taskNow?.status === 'cancelled') {
      store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET status='stale',updated_at=? WHERE decision_id=? AND version=? AND status='pending_user'`)
        .run(new Date().toISOString(), decisionId, expectedVersion);
      throw new Error('goal-workflow-decision-source-cancelled');
    }
    let existingControlledWait = null;
    try { existingControlledWait = found.controlled_wait_json ? JSON.parse(found.controlled_wait_json) : null; } catch {}
    if (existingControlledWait && decisionPublic(found).controlledWaitSourceValid !== true) {
      throw new Error('goal-workflow-decision-controlled-wait-source-invalid');
    }
    const controlledFailedSource = Boolean(existingControlledWait && sourceNow?.execution?.status === 'failed' && taskNow?.status === 'failed');
    if (['starting','running','interrupted'].includes(sourceNow?.execution?.status)
      || ['queued','running','unknown'].includes(taskNow?.status)
      || sourceNow?.execution?.status !== 'completed' && !controlledFailedSource) {
      throw new Error(sourceNow?.execution?.status === 'interrupted' || sourceNow?.execution?.status === 'failed'
        || taskNow?.status === 'unknown' ? 'goal-workflow-decision-source-result-unknown' : 'goal-workflow-decision-not-ready');
    }
    const row = getRow(found.root_handoff_id);
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(found.task_handoff_id);
    const handoff = store.getHandoff(found.task_handoff_id);
    const plan = workflow.get(found.root_handoff_id);
    const step = plan?.steps.find((item) => item.id === found.step_id);
    const options = JSON.parse(found.options_json);
    const selected = options.find((item) => item.id === optionId);
    if (!selected) throw new Error('goal-workflow-decision-option-invalid');
    const policy = row && JSON.parse(row.policy_json);
    const root = row && store.getHandoff(found.root_handoff_id);
    const controlledWaitCurrent = Boolean(existingControlledWait && row && task && handoff && plan && root
      && row.grant_id === found.grant_id && row.plan_digest === found.plan_digest && ['active','paused'].includes(row.status)
      && task.request_id === found.task_request_id && task.grant_id === row.grant_id
      && task.session_id === found.session_id && task.status === 'failed'
      && handoff.execution.status === 'failed' && handoff.execution.result == null
      && handoff.execution.sessionId === found.session_id && handoff.execution.requestId === found.source_execution_request_id
      && existingControlledWait.decisionId === found.decision_id && existingControlledWait.decisionVersion === found.version
      && existingControlledWait.taskRequestId === found.task_request_id && existingControlledWait.sourceExecutionRequestId === found.source_execution_request_id
      && existingControlledWait.sessionId === found.session_id && existingControlledWait.planDigest === found.plan_digest
      && existingControlledWait.rootSnapshotDigest === createHash('sha256').update(JSON.stringify(root.snapshot), 'utf8').digest('hex')
      && existingControlledWait.sourceEvidenceDigest && existingControlledWait.hostReceipt?.kind === 'native-finalizer-limit-v1'
      && plan.status === 'active' && goalWorkflowPlanDigest(plan) === found.plan_digest
      && root.cardId === policy.cardId && digest(root.snapshot) === policy.snapshotDigest
      && (root.snapshot.card?.projectName ?? null) === policy.projectName
      && step?.status === 'dispatched' && step.attempt === found.attempt && step.childHandoffId === found.task_handoff_id);
    const ordinaryBindingCurrent = ordinaryDecisionBindingCurrent(found, row, task, handoff, plan, step, root, policy);
    const bindingCurrent = Boolean(controlledWaitCurrent || ordinaryBindingCurrent);
    if (!bindingCurrent) {
      store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET status='stale',updated_at=? WHERE decision_id=? AND version=? AND status='pending_user'`)
        .run(new Date().toISOString(), decisionId, expectedVersion);
      throw new Error('goal-workflow-decision-binding-stale');
    }
    const answer = { optionId: selected.id, label: selected.label, impact: selected.impact, effect: selected.effect };
    if (found.wait_kind === 'external' && selected.id === 'waiting') {
      const receipt = { decisionId, version: expectedVersion, optionId: selected.id, label: selected.label,
        impact: selected.impact, outcome: 'condition-not-satisfied', checkedAt: new Date().toISOString() };
      const savedReceipt = store.transaction(() => {
        logEvent(row, task, 'external-condition-checked', receipt, externalConditionEventKey(found));
        const stored = externalConditionReceipt(found);
        if (!stored) throw new Error('goal-workflow-external-condition-receipt-unavailable');
        return stored;
      });
      return { decision: decisionPublic(found), continuation: get(found.root_handoff_id),
        awaitingExternal: true, conditionReceipt: savedReceipt };
    }
    const changed = store.transaction(() => {
      const updated = store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET status='answered',answer_json=?,updated_at=?
        WHERE decision_id=? AND version=? AND status='pending_user'`).run(JSON.stringify(answer), new Date().toISOString(), decisionId, expectedVersion);
      if (Number(updated.changes) !== 1) throw new Error('goal-workflow-decision-stale');
      logEvent(row, task, 'decision-answered', answer, `${decisionId}:answered:${expectedVersion}`);
      return store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(decisionId);
    });
    if (selected.effect === 'stay_paused') {
      setStatus(found.root_handoff_id, 'paused', 'owner-selected-pause');
      return { decision: decisionPublic(changed), continuation: get(found.root_handoff_id) };
    }
    if (controlledWaitCurrent) {
      const continued = typeof resumeControlledWait === 'function'
        ? await resumeControlledWait({ handoffId: found.task_handoff_id, decisionId, decisionVersion: expectedVersion })
        : { status: 'blocked', blockedReason: 'goal-workflow-controlled-wait-resume-unavailable' };
      return { decision: decisionPublic(changed), continuation: get(found.root_handoff_id),
        ...(continued?.status === 'started' ? { controlledWaitResumed: true } : { continuationError: continued?.blockedReason ?? 'goal-workflow-controlled-wait-resume-blocked' }) };
    }
    try {
      const continued = await resume(found.root_handoff_id);
      return { decision: decisionPublic(changed), continuation: continued };
    } catch (error) {
      return { decision: decisionPublic(changed), continuation: get(found.root_handoff_id), continuationError: error?.message ?? 'continuation-resume-failed' };
    }
  }

  function listPendingDecisions() {
    return decisionRows().map((item) => decisionPublic(item)).filter((item) => item.status === 'pending_user');
  }

  function listWorkspaceDecisions(unreadableHandoffIds = null) {
    return store.db.prepare(`SELECT d.* FROM workbench_goal_workflow_decisions d
      WHERE d.status='pending_user' OR (d.status='answered' AND d.controlled_wait_json IS NOT NULL)
        OR (d.status='stale' AND EXISTS (
          SELECT 1 FROM workbench_goal_workflow_continuations g
          WHERE g.grant_id=d.grant_id AND g.root_handoff_id=d.root_handoff_id AND g.plan_digest=d.plan_digest
            AND g.status IN ('active','paused') AND g.rowid=(
              SELECT rowid FROM workbench_goal_workflow_continuations
              WHERE root_handoff_id=d.root_handoff_id ORDER BY rowid DESC LIMIT 1)))
      ORDER BY d.updated_at DESC,d.decision_id`).all()
      .filter((row) => !unreadableHandoffIds?.has(row.root_handoff_id) && !unreadableHandoffIds?.has(row.task_handoff_id))
      .map((item) => decisionPublic(item))
      .filter((item) => item.status === 'pending_user' || item.needsBindingReview === true
        || item.status === 'answered' && item.controlledWaitSourceValid === true);
  }

  function getDecisionContextForTask({ handoff, sessionId, requestId } = {}) {
    if (!handoff?.id || typeof sessionId !== 'string' || typeof requestId !== 'string') return null;
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoff.id);
    if (!task) return null;
    const row = getRow(task.root_handoff_id);
    const answered = decisionRows(task.root_handoff_id).filter((item) => item.status === 'answered');
    if (!answered.length) return null;
    const root = store.getHandoff(task.root_handoff_id);
    const plan = workflow.get(task.root_handoff_id);
    const policy = row && JSON.parse(row.policy_json);
    if (!row || !root || !plan || task.grant_id !== row.grant_id || row.status !== 'active'
      || row.expires_at <= Date.now() || row.model_requests >= row.max_model_requests || row.dispatches > row.max_dispatches
      || goalWorkflowPlanDigest(plan) !== row.plan_digest || digest(root.snapshot) !== policy?.snapshotDigest
      || !['queued','running'].includes(task.status) || task.session_id && task.session_id !== sessionId
      || handoff.execution.sessionId !== sessionId || handoff.execution.requestId !== requestId) {
      throw new Error('goal-workflow-decision-context-stale');
    }
    const context = answered.filter((item) => {
      if (item.plan_digest !== row.plan_digest) return false;
      if (item.grant_id === row.grant_id) return true;
      const binding = policy?.carriedDecisions?.find((entry) => entry.decisionId === item.decision_id);
      return Boolean(binding && binding.status === 'answered' && binding.version === item.version
        && binding.bindingDigest === decisionBindingDigest(item));
    }).map((item) => {
      const answer = JSON.parse(item.answer_json ?? 'null');
      if (!answer || !JSON.parse(item.options_json).some((option) => option.id === answer.optionId)) throw new Error('goal-workflow-decision-context-invalid');
      return `用户问题：${item.question}\n用户选择：${answer.label}\n影响：${answer.impact}\n授权内处理：${answer.effect === 'continue' ? '仅继续原计划范围' : '保持暂停；任何扩范围或新增权限均不得执行，需另行授权'}`;
    });
    if (!context.length) return null;
    return `用户已对前序待决项作出以下选择。选择只在本次既有计划与授权范围内作为决策上下文，不扩展权限、目标或执行类型；超出既有范围的动作仍须暂停并重新取得授权。\n${context.join('\n\n')}`;
  }

  function getChangeState(handoffId) {
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
    if (!task) return null;
    const row = getRow(task.root_handoff_id);
    const root = store.getHandoff(task.root_handoff_id);
    const handoff = store.getHandoff(handoffId);
    const plan = workflow.get(task.root_handoff_id);
    const step = plan?.steps?.find((item) => item.id === task.step_id);
    const authorization = handoff && store.getNativeTextAuthorization(handoffId);
    const queue = store.db.prepare('SELECT state,requested_at AS updatedAt FROM workbench_execution_queue WHERE handoff_id=?').get(handoffId);
    const checkpointTable = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_context_governance'").get();
    const checkpoint = checkpointTable && store.db.prepare('SELECT version,checkpoint_json AS checkpointJson,updated_at AS updatedAt FROM workbench_context_governance WHERE handoff_id=?').get(handoffId);
    let checkpointData = null;
    try { checkpointData = checkpoint?.checkpointJson ? JSON.parse(checkpoint.checkpointJson) : null; } catch {}
    const packetTable = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_context_rotation_packets'").get();
    const packet = packetTable && store.db.prepare('SELECT MAX(packet_version) AS packetVersion FROM workbench_context_rotation_packets WHERE handoff_id=?').get(handoffId);
    const decision = store.db.prepare(`SELECT decision_id AS decisionId,version,status,wait_kind AS waitKind,result_digest AS resultDigest,
      controlled_wait_json AS controlledWaitJson,source_authorization_id AS sourceAuthorizationId,updated_at AS updatedAt
      FROM workbench_goal_workflow_decisions WHERE task_handoff_id=? ORDER BY version DESC LIMIT 1`).get(handoffId);
    let controlledWaitReceipt = null;
    try { const receipt = decision?.controlledWaitJson ? JSON.parse(decision.controlledWaitJson) : null;
      controlledWaitReceipt = receipt?.hostReceipt ?? receipt; } catch {}
    const controlledWait = Boolean(decision?.status === 'pending_user' && controlledWaitReceipt?.kind === 'native-finalizer-limit-v1'
      && controlledWaitReceipt.decisionId === decision.decisionId && controlledWaitReceipt.handoffId === handoffId
      && controlledWaitReceipt.sessionId === handoff?.execution?.sessionId
      && controlledWaitReceipt.sourceExecutionRequestId === handoff?.execution?.requestId
      && controlledWaitReceipt.authorizationId === decision.sourceAuthorizationId
      && (() => { const { receiptDigest, ...base } = controlledWaitReceipt; return receiptDigest === digest(base); })());
    const policy = row && JSON.parse(row.policy_json);
    const verified = Boolean(row && root && handoff && plan && step && task.root_handoff_id === row.root_handoff_id
      && task.grant_id === row.grant_id && row.plan_digest === goalWorkflowPlanDigest(plan)
      && policy?.rootHandoffId === root.id && policy.snapshotDigest === digest(root.snapshot)
      && policy.cardId === root.cardId && policy.projectName === (root.snapshot.card?.projectName ?? null)
      && task.agent_id === handoff.agentId && step.attempt === task.attempt
      && (task.role === 'executor' ? step.childHandoffId === handoffId
        : task.role === 'reviewer' && step.reviewAssignment?.handoffId === handoffId
          && step.reviewAssignment.reviewerAgentId === handoff.agentId && step.reviewAssignment.attempt === task.attempt)
      && (!task.session_id || task.session_id === handoff.execution.sessionId)
      && (!task.authorization_id || task.authorization_id === authorization?.authorizationId));
    let status = 'unknown'; let blockedReason = null;
    if (!verified) blockedReason = 'continuation-scope-unverified';
    else if (row.status === 'complete') status = 'business_complete';
    else if (task.status === 'unknown' || handoff.execution.status === 'interrupted'
      || handoff.execution.status === 'failed' && task.status !== 'completed' && !controlledWait) { status = 'unknown'; blockedReason = 'stage-result-unknown'; }
    else if (handoff.execution.status === 'failed') { status = 'failed'; blockedReason = 'stage-failed'; }
    else if (handoff.execution.status === 'cancelled' || task.status === 'cancelled') { status = 'failed'; blockedReason = 'stage-cancelled'; }
    else if (!['active','paused'].includes(row.status)) blockedReason = `continuation-${row.status}`;
    else if (row.expires_at <= Date.now()) blockedReason = 'continuation-expired';
    else if (decision?.status === 'pending_user' && handoff.execution.status === 'completed') status = decision.waitKind === 'external' ? 'waiting_external' : 'waiting_user';
    else if (decision?.status === 'pending_user' && ['starting','running'].includes(handoff.execution.status)) status = 'waiting_finalization';
    else if (['starting','running'].includes(handoff.execution.status)) status = 'running';
    else if (handoff.execution.status === 'completed') status = 'completed';
    else if (['pending','queued','queued_paused'].includes(handoff.execution.status)) status = 'pending';
    else blockedReason ??= `execution-${handoff.execution.status ?? 'unknown'}`;
    if (!blockedReason && row.model_requests >= row.max_model_requests) blockedReason = 'model-request-budget-exhausted';
    else if (!blockedReason && row.dispatches >= row.max_dispatches) blockedReason = 'dispatch-budget-exhausted';
    if (status === 'unknown' && !blockedReason) blockedReason = 'change-state-unknown';
    const value = { ruleVersion: RULE_VERSION, rootHandoffId: task.root_handoff_id, grantId: row?.grant_id ?? task.grant_id,
      planDigest: row?.plan_digest ?? null, stepId: task.step_id, attempt: task.attempt, role: task.role,
      handoffId, taskRequestId: task.request_id, sourceExecutionRequestId: handoff?.execution?.requestId ?? null, taskStatus: task.status,
      sessionId: handoff?.execution?.sessionId ?? null, authorizationId: authorization?.authorizationId ?? null,
      authorizationStatus: authorization?.status ?? null, authorizationExpiresAt: authorization?.expiresAt ?? null,
      authorizationModelRequests: authorization?.modelRequests ?? null,
      authorizationMaxModelRequests: authorization?.maxModelRequests ?? null,
      authorizationRevokedAt: authorization?.revokedAt ?? null, executionStatus: handoff?.execution?.status ?? 'missing',
      startedAt: handoff?.execution?.startedAt ?? null, completedAt: handoff?.execution?.completedAt ?? null,
      queueState: queue?.state ?? null, queueUpdatedAt: queue?.updatedAt ?? null,
      checkpointVersion: checkpoint?.version ?? null, checkpointUpdatedAt: checkpoint?.updatedAt ?? null,
      checkpointBlockers: checkpointData?.blockers ?? [], checkpointNextStep: checkpointData?.nextStep ?? null,
      packetVersion: packet?.packetVersion ?? 0, decisionId: decision?.decisionId ?? null,
      decisionVersion: decision?.version ?? null, decisionStatus: decision?.status ?? null,
      decisionResultDigest: decision?.resultDigest ?? null, grantStatus: row?.status ?? null,
      expiresAt: row?.expires_at ?? null, modelRequests: row?.model_requests ?? null,
      maxModelRequests: row?.max_model_requests ?? null, dispatches: row?.dispatches ?? null,
      maxDispatches: row?.max_dispatches ?? null, blockedReason, status,
      captureEligible: Boolean(verified && handoff.execution.status === 'completed' && !['unknown','cancelled'].includes(task.status)),
      mayAdvance: Boolean(verified && row.status === 'active' && row.expires_at > Date.now()
        && row.model_requests < row.max_model_requests && row.dispatches < row.max_dispatches
        && !hasCurrentDecisionGate(task.root_handoff_id, row)) };
    const changeKey = digest({ ruleVersion: value.ruleVersion, rootHandoffId: value.rootHandoffId,
      grantId: value.grantId, planDigest: value.planDigest, stepId: value.stepId, attempt: value.attempt,
      role: value.role, handoffId: value.handoffId, taskRequestId: value.taskRequestId,
      sourceExecutionRequestId: value.sourceExecutionRequestId,
      sessionId: value.sessionId, authorizationId: value.authorizationId, executionStatus: value.executionStatus,
      startedAt: value.startedAt, completedAt: value.completedAt,
      resultDigest: handoff?.execution?.result == null ? null : digest(handoff.execution.result),
      checkpointVersion: value.checkpointVersion, packetVersion: value.packetVersion,
      decisionId: value.decisionId, decisionVersion: value.decisionVersion, decisionStatus: value.decisionStatus });
    return { ...value, changeKey };
  }

  async function issue({ handoffId, expectedPreviewDigest, expiresAt, maxModelRequests, maxDispatches, assigneeAgentIds, reviewerAgentIds, fileTools = null,
    ownerRecoveryEvidence = null, deferDiscoveryUntilClaim = false, verifyIssueScope = null, rememberedWorkspaceScopeId = null }) {
    const current = await preview(handoffId, { assigneeAgentIds, reviewerAgentIds, ownerRecoveryEvidence,
      deferDiscoveryUntilClaim, fileTools, rememberedWorkspaceScopeId });
    if (current.previewDigest !== expectedPreviewDigest) throw new Error('goal-workflow-continuation-preview-stale');
    const now = new Date().toISOString();
    const previousStamp = current.previousGrant;
    const usedModels = previousStamp?.modelRequests ?? 0;
    const usedDispatches = previousStamp?.dispatches ?? 0;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 30 * 86400000
      || !Number.isSafeInteger(maxModelRequests) || maxModelRequests <= usedModels || maxModelRequests > 100
      || !Number.isSafeInteger(maxDispatches) || maxDispatches <= usedDispatches || maxDispatches > current.maxDispatches) {
      throw new Error('goal-workflow-continuation-bounds-invalid');
    }
    const grantId = randomUUID();
    store.transaction(() => {
      if (verifyIssueScope && !verifyIssueScope()) throw new Error('needs-file-workspace');
      const livePrevious = getRow(handoffId);
      if (!matchesPreviousGrant(livePrevious, previousStamp)) throw new Error('goal-workflow-continuation-preview-stale');
      if (JSON.stringify(current.ownerRecoveryEvidence ?? null) !== JSON.stringify(ownerRecoveryEvidence ?? null)) {
        throw new Error('goal-workflow-continuation-recovery-evidence-stale');
      }
      const liveRecoveryTask = verifyOwnerRecoveryEvidence(handoffId, current.ownerRecoveryEvidence);
      if (current.recoveredTextRework) {
        const liveRework = verifyRecoveredTextRenewal(livePrevious, JSON.parse(livePrevious.policy_json), workflow.get(handoffId));
        if (digest(liveRework) !== digest(current.recoveredTextRework)) throw new Error('goal-workflow-continuation-preview-stale');
        store.revokeNativeTextAuthorization(liveRework.handoffId, liveRework.authorizationId);
      }
      if (livePrevious) {
        const changed = store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='superseded',updated_at=?
          WHERE grant_id=? AND status=? AND expires_at=? AND max_dispatches=? AND dispatches=?
            AND max_model_requests=? AND model_requests=? AND policy_json=? AND updated_at=?`)
          .run(new Date().toISOString(), previousStamp.grantId, previousStamp.status, previousStamp.expiresAt,
            previousStamp.maxDispatches, previousStamp.dispatches, previousStamp.maxModelRequests,
            previousStamp.modelRequests, previousStamp.policyJson, previousStamp.updatedAt);
        if (Number(changed.changes) !== 1) throw new Error('goal-workflow-continuation-preview-stale');
      }
      store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
        (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,reason,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?, ?,?)`).run(grantId, handoffId, current.planDigest, JSON.stringify(current), expiresAt,
        maxDispatches, usedDispatches, maxModelRequests, usedModels, liveRecoveryTask ? 'paused' : 'active',
        liveRecoveryTask ? 'owner-recovery-awaiting-b07' : null, now, now);
      const carryIds = new Set((current.carriedDecisions ?? []).map((item) => item.decisionId));
      for (const carry of current.carriedDecisions ?? []) {
        const liveDecision = store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(carry.decisionId);
        const expectedVersion = carry.version - (carry.status === 'pending_user' ? 1 : 0);
        if (!liveDecision || liveDecision.version !== expectedVersion || liveDecision.status !== carry.status
          || decisionBindingDigest(liveDecision, carry.version) !== carry.bindingDigest) {
          throw new Error('goal-workflow-decision-renewal-stale');
        }
        let controlledWaitJson = liveDecision.controlled_wait_json;
        if (carry.controlledWait && controlledWaitJson) {
          const carriedReceipt = JSON.parse(controlledWaitJson);
          carriedReceipt.sourceDecisionVersion ??= carriedReceipt.decisionVersion;
          carriedReceipt.decisionVersion = carry.version;
          controlledWaitJson = JSON.stringify(carriedReceipt);
        }
        const update = store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET grant_id=?,version=?,controlled_wait_json=?,updated_at=?
          WHERE decision_id=? AND version=? AND status=?`).run(grantId, carry.version, controlledWaitJson, now,
          carry.decisionId, expectedVersion, carry.status);
        if (Number(update.changes) !== 1) throw new Error('goal-workflow-decision-renewal-stale');
        const currentDecision = store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(carry.decisionId);
        const sourceTask = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(currentDecision.task_handoff_id);
        logEvent({ ...getRow(handoffId), grant_id: grantId }, sourceTask,
          carry.status === 'pending_user' ? 'decision-rebound-for-renewal' : 'decision-confirmed-for-renewal',
          { decisionId: carry.decisionId, version: carry.version, sourceGrantId: carry.sourceGrantId, bindingDigest: carry.bindingDigest },
          `${carry.decisionId}:renewed:${grantId}:${carry.version}`);
      }
      if (livePrevious) store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET status='stale',updated_at=?
        WHERE root_handoff_id=? AND grant_id=? AND status='pending_user' AND decision_id NOT IN (${[...carryIds].map(() => '?').join(',') || "''"})`)
        .run(now, handoffId, livePrevious.grant_id, ...carryIds);
      if ((current.carriedDecisions ?? []).some((item) => item.status === 'pending_user' || item.controlledWait)) {
        const reason = (current.carriedDecisions ?? []).some((item) => item.controlledWait)
          ? 'goal-workflow-controlled-wait' : 'awaiting-user-decision';
        store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='paused',reason=?,updated_at=?
          WHERE grant_id=? AND status='active'`).run(reason, new Date().toISOString(), grantId);
      }
      if (liveRecoveryTask && (current.carriedDecisions ?? []).some((item) => item.controlledWait)) {
        store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET reason='goal-workflow-controlled-wait',updated_at=?
          WHERE grant_id=? AND status='paused' AND reason='owner-recovery-awaiting-b07'`)
          .run(new Date().toISOString(), grantId);
      }
      if (liveRecoveryTask) {
        const moved = store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET grant_id=?
          WHERE request_id=? AND root_handoff_id=? AND handoff_id=? AND grant_id=? AND status IN ('unknown','failed')`)
          .run(grantId, liveRecoveryTask.request_id, handoffId, liveRecoveryTask.handoff_id, livePrevious?.grant_id);
        if (Number(moved.changes) !== 1) throw new Error('goal-workflow-continuation-recovery-stage-raced');
      }
      if (livePrevious) {
        const pending = store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks
          WHERE root_handoff_id=? AND status IN ('launch_claimed','queued')`).all(handoffId);
        for (const task of pending) {
          const handoff = task.handoff_id ? store.getHandoff(task.handoff_id) : null;
          if (handoff && (handoff.execution.status !== 'pending' || handoff.execution.sessionId || handoff.execution.requestId
            || handoff.execution.promptIntentAt || handoff.execution.queue)) throw new Error('goal-workflow-continuation-renewal-not-safe');
          if (handoff && task.authorization_id) store.revokeNativeTextAuthorization(handoff.id, task.authorization_id);
          store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET grant_id=?,authorization_id=NULL,status='queued'
            WHERE request_id=? AND grant_id=?`).run(grantId, task.request_id, livePrevious.grant_id);
        }
      }
    });
    if (!ownerRecoveryEvidence && current.deferDiscoveryUntilClaim !== true) await advance(handoffId);
    return get(handoffId);
  }

  function setStatus(handoffId, status, reason = null) {
    const row = getRow(handoffId);
    if (!row || !['active', 'paused'].includes(row.status)) throw new Error('goal-workflow-continuation-not-active');
    store.transaction(() => store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status=?,reason=?,updated_at=?
      WHERE grant_id=? AND status=?`).run(status, reason, new Date().toISOString(), row.grant_id, row.status));
    return get(handoffId);
  }

  async function pause(handoffId) { return setStatus(handoffId, 'paused', 'owner-paused'); }
  async function cancel(handoffId) {
    const value = setStatus(handoffId, 'cancelled', 'owner-cancelled');
    const row = getRow(handoffId);
    const recovery = JSON.parse(row.policy_json).failedReviewRecovery;
    if (recovery) {
      const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=? AND grant_id=?').get(recovery.handoffId,row.grant_id);
      if (task) {
        store.cancelQueuedHandoff(task.handoff_id);
        const authorization = store.getNativeTextAuthorization(task.handoff_id);
        if (authorization) store.revokeNativeTextAuthorization(task.handoff_id,authorization.authorizationId);
        store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status='cancelled'
          WHERE handoff_id=? AND grant_id=? AND status IN ('queued','launch_claimed','running')`).run(task.handoff_id,row.grant_id);
      }
      return get(handoffId);
    }
    const task = store.db.prepare(`SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks
      WHERE root_handoff_id=? AND status IN ('launch_claimed','queued') AND handoff_id IS NOT NULL`).get(handoffId);
    if (task) { try { await store.cancelQueuedHandoff(task.handoff_id); } catch {} }
    return value;
  }

  function claimDispatchInTransaction(row, step, role, agentId, attempt) {
    const requestId = goalWorkflowRequestIdFor(row.root_handoff_id, role === 'executor' ? step.id : `${step.id}:review`, attempt);
    const current = getRow(row.root_handoff_id);
    if (!current || current.grant_id !== row.grant_id || current.status !== 'active'
      || current.expires_at <= Date.now() || current.dispatches >= current.max_dispatches
      || current.model_requests >= current.max_model_requests) throw new Error('goal-workflow-continuation-budget-blocked');
    const prior = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
    if (prior) return prior;
    store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks
      (request_id,root_handoff_id,grant_id,step_id,attempt,role,agent_id,status) VALUES(?,?,?,?,?,?,?,'launch_claimed')`)
      .run(requestId, row.root_handoff_id, row.grant_id, step.id, attempt, role, agentId);
    const charged = store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET dispatches=dispatches+1,updated_at=?
      WHERE grant_id=? AND status='active' AND expires_at>? AND dispatches<max_dispatches`).run(new Date().toISOString(), row.grant_id, Date.now());
    if (Number(charged.changes) !== 1) throw new Error('goal-workflow-continuation-budget-blocked');
    return store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
  }

  function claimDispatch(row, step, role, agentId, attempt) {
    return store.transaction(() => claimDispatchInTransaction(row, step, role, agentId, attempt));
  }

  function pauseForGitHubSource(handoffId) {
    const reason = getGitHubTaskEvidence(store, store.getHandoff(handoffId), handoffId)?.reason;
    if (!reason) return false;
    setStatus(handoffId, 'paused', reason);
    return true;
  }

  async function bindAndStart(row, step, role, agentId, attempt, activationClaimId = null, { assertCurrent = () => {} } = {}) {
    if (pauseForGitHubSource(row.root_handoff_id)) return;
    const requestId = goalWorkflowRequestIdFor(row.root_handoff_id, role === 'executor' ? step.id : `${step.id}:review`, attempt);
    let task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
    if (!task) task = claimDispatch(row, step, role, agentId, attempt);
    const currentChild = task.handoff_id ? store.getHandoff(task.handoff_id) : null;
    if (task.activation_state === 'started') return;
    if (task.pending_only === 1 && currentChild?.execution.status === 'pending'
      && (!activationClaimId || task.activation_claim_id !== activationClaimId)) return;
    if (activationClaimId && task.activation_claim_id !== activationClaimId) throw new Error('goal-workflow-discovery-activation-claim-stale');
    if (task.status === 'unknown' || task.status === 'cancelled') return;
    row = getRow(row.root_handoff_id);
    if (!row || row.grant_id !== task.grant_id || row.status !== 'active' || row.expires_at <= Date.now()) {
      throw new Error('goal-workflow-continuation-binding-stale');
    }
    let handoff = task.handoff_id ? store.getHandoff(task.handoff_id) : null;
    if (!handoff) {
      const existing = store.db.prepare('SELECT id FROM workbench_handoffs WHERE request_id=?').get(requestId);
      if (existing) handoff = store.getHandoff(existing.id);
      else if (role === 'executor') {
        workflow.dispatchAuthorized(row.root_handoff_id, step.id, row.grant_id, agentId);
        const updated = workflow.get(row.root_handoff_id)?.steps?.find((item) => item.id === step.id);
        handoff = updated?.childHandoffId ? store.getHandoff(updated.childHandoffId) : null;
      } else {
        handoff = workflow.assignContinuationReview(row.root_handoff_id, step.id, agentId, row.grant_id);
      }
      if (!handoff || handoff.requestId !== requestId) throw new Error('goal-workflow-continuation-stage-bind-failed');
      store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET handoff_id=?,status='queued'
        WHERE request_id=? AND grant_id=? AND status='launch_claimed'`).run(handoff.id, requestId, row.grant_id);
      task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
    }
    if (['starting', 'running', 'completed'].includes(handoff.execution.status)) return;
    if (handoff.execution.status !== 'pending') {
      store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status='unknown' WHERE request_id=?`).run(requestId);
      setStatus(row.root_handoff_id, 'paused', 'stage-result-unknown');
      return;
    }
    let authorizationId = task.authorization_id;
    let newlyIssuedAuthorizationId = null;
    const existingGrant = store.getNativeTextAuthorization(handoff.id);
    if (existingGrant?.status === 'active' && !existingGrant.revokedAt) authorizationId = existingGrant.authorizationId;
    else if (!authorizationId) {
      const policy = JSON.parse(row.policy_json);
      const participant = policy.participants[agentId];
      const onlyWriteFile = role === 'executor' ? policy.plan.find(item => item.id === step.id)?.onlyWriteFile : null;
      let stageModelLimit;
      if (policy.routineRework || policy.finalTextReview) {
        const laterSteps = workflow.get(row.root_handoff_id).steps.filter(item => item.id !== step.id && item.status !== 'accepted').length;
        const finalTextReview = policy.finalTextReview === true || policy.routineRework?.finalTextReview === true;
        const reviewMinimum = minimumReviewRequests(policy.fileTools, finalTextReview);
        const reserved = laterSteps * minimumRoutineStepRequests(policy.fileTools, finalTextReview) + (role === 'executor' ? reviewMinimum : 0);
        const available = row.max_model_requests - row.model_requests - reserved;
        const currentMinimum = role === 'executor' ? minimumExecutorRequests(policy.fileTools) : reviewMinimum;
        if (attempt > 1 && available < 1) throw new Error('goal-workflow-continuation-budget-blocked');
        // Already issued grants can predate the routine plan admission check.
        if (attempt > 1 || available >= currentMinimum) stageModelLimit = available;
      }
      const issued = await issueNativeAuthorization({ handoff, grant: publicGrant(row), participant, stageModelLimit,
        goalWorkflowStage: { grantId: row.grant_id, rootHandoffId: row.root_handoff_id, parentStatus: row.status,
          parentExpiresAt: row.expires_at, parentMaxDispatches: row.max_dispatches, parentDispatches: row.dispatches,
          parentMaxModelRequests: row.max_model_requests, parentModelRequests: row.model_requests,
          parentPolicyJson: row.policy_json, parentUpdatedAt: row.updated_at, requestId: task.request_id,
          handoffId: task.handoff_id, stepId: task.step_id, attempt: task.attempt, role: task.role,
          agentId: task.agent_id, taskStatus: task.status, priorAuthorizationId: task.authorization_id ?? null,
          ...(onlyWriteFile ? { onlyWriteFile } : {}),
          participant } });
      authorizationId = issued?.authorizationId;
      newlyIssuedAuthorizationId = authorizationId ?? null;
    }
    if (!authorizationId) throw new Error('goal-workflow-continuation-native-authorization-unavailable');
    try {
      assertCurrent({ handoff, step, requestId, authorizationId });
      store.transaction(() => {
        const current = getRow(row.root_handoff_id);
        const liveTask = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
        if (!current || current.grant_id !== row.grant_id || current.status !== 'active' || current.expires_at <= Date.now()
          || liveTask?.handoff_id !== handoff.id || !['launch_claimed','queued'].includes(liveTask.status)
          || activationClaimId && liveTask.activation_claim_id !== activationClaimId) {
          throw new Error('goal-workflow-continuation-binding-stale');
        }
        assertCurrent({ handoff, step, requestId, authorizationId });
        store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET authorization_id=?,status='queued'
          WHERE request_id=? AND handoff_id=?`).run(authorizationId, requestId, handoff.id);
      });
    } catch (error) {
      if (newlyIssuedAuthorizationId) store.revokeNativeTextAuthorization(handoff.id, newlyIssuedAuthorizationId);
      throw error;
    }
    try { assertCurrent({ handoff, step, requestId, authorizationId }); }
    catch (error) {
      if (newlyIssuedAuthorizationId) store.revokeNativeTextAuthorization(handoff.id, newlyIssuedAuthorizationId);
      if (activationClaimId) store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET authorization_id=NULL,status='queued'
        WHERE request_id=? AND handoff_id=? AND activation_claim_id=? AND pending_only=1`).run(requestId, handoff.id, activationClaimId);
      throw error;
    }
    if (!activationClaimId && pauseForGitHubSource(row.root_handoff_id)) return;
    const fileTools = JSON.parse(row.policy_json).fileTools;
    if (fileTools?.version === 1) {
      const sessionSettings = role === 'reviewer'
        ? { ...fileTools.selection, permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' } }
        : fileTools.selection;
      store.chooseNewSessionForHandoff(handoff.id, sessionSettings);
    }
    await startHandoff(handoff.id);
    const launched = store.getHandoff(handoff.id);
    const queued = launched?.execution.status === 'queued' && launched.execution.queue?.state === 'queued';
    const claimed = launched?.requestId === requestId && (queued
      || Boolean(launched?.execution.sessionId && launched?.execution.requestId));
    if (!launched || !['queued', 'starting', 'running', 'completed'].includes(launched.execution.status) || !claimed) {
      throw new Error('goal-workflow-continuation-start-not-claimed');
    }
    if (activationClaimId) {
      const started = store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks
        SET status=CASE WHEN status='completed' THEN 'completed' WHEN ?=1 THEN 'queued' ELSE 'running' END,pending_only=0,activation_state='started'
        WHERE request_id=? AND handoff_id=? AND activation_claim_id=? AND pending_only=1
          AND status IN ('queued','running','completed')`)
        .run(Number(queued), requestId, handoff.id, activationClaimId);
      if (Number(started.changes) !== 1) throw new Error('goal-workflow-discovery-activation-claim-stale');
    } else store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks
      SET status=CASE WHEN status='completed' THEN 'completed' WHEN ?=1 THEN 'queued' ELSE 'running' END,session_id=?
      WHERE request_id=? AND status IN ('queued','running','completed')`).run(Number(queued), launched.execution.sessionId ?? null, requestId);
  }

  function routineReworkBlock(row, plan, step, policy) {
    const prior = step.attempts?.at(-1);
    const review = prior?.review;
    const reviewTask = review?.reviewTask;
    const assigned = policy.plan.find(item => item.id === step.id);
    if (!policy.routineRework || step.attempt !== 1 || prior?.attempt !== 1 || prior.status !== 'rework'
      || review?.decision !== 'rework' || review.reviewedBy?.source !== 'agent'
      || !assigned || prior.assigneeId !== assigned.assigneeId || step.childHandoffId !== prior.childHandoffId
      || reviewTask?.reviewerAgentId !== assigned.reviewerAgentId || assigned.reviewerAgentId === assigned.assigneeId
      || prior.dispatchedBy?.grantId !== row.grant_id || prior.result?.submittedBy?.grantId !== row.grant_id
      || review.resultDigest !== prior.resultDigest || digest(prior.result) !== prior.resultDigest || digest(review) !== digest(step.review)
      || store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks
        WHERE grant_id=? AND role='executor' AND attempt>1 LIMIT 1`).get(row.grant_id)) {
      return 'independent-review-requested-rework';
    }
    const reviewStage = store.db.prepare(`SELECT t.authorization_id AS grantId, t.session_id AS sessionId, h.execution_request_id AS requestId
      FROM workbench_goal_workflow_continuation_tasks t JOIN workbench_handoffs h ON h.id=t.handoff_id
      WHERE t.grant_id=? AND t.handoff_id=? AND t.step_id=? AND t.attempt=1 AND t.role='reviewer'
        AND t.agent_id=? AND t.status='completed' AND h.execution_status='completed'
        AND h.execution_prompt_intent_request_id=h.execution_request_id AND h.execution_prompt_intent_session_id=t.session_id
        AND h.execution_prompt_intent_authorization_id=t.authorization_id AND h.execution_session_id=t.session_id`)
      .get(row.grant_id, reviewTask.handoffId, step.id, assigned.reviewerAgentId);
    const native = reviewStage && store.getNativeTextAuthorization(reviewTask.handoffId);
    if (!reviewStage || reviewStage.sessionId !== reviewTask.sessionId || reviewStage.requestId !== reviewTask.requestId
      || native?.authorizationId !== reviewStage.grantId || native.revokedAt) return 'independent-review-requested-rework';
    if (policy.fileTools && !workspaceMatches(policy.fileTools.selection)
      || policy.routineRework.rememberedWorkspaceScopeId
        && getRememberedWorkspace(policy.cardId)?.scopeId !== policy.routineRework.rememberedWorkspaceScopeId) {
      return 'routine-rework-scope-changed';
    }
    const unfinishedSteps = plan.steps.filter(item => item.status !== 'accepted').length;
    if (row.max_dispatches - row.dispatches < unfinishedSteps * 2
      || row.max_model_requests - row.model_requests < unfinishedSteps * minimumRoutineStepRequests(policy.fileTools, policy.routineRework.finalTextReview)) {
      return 'routine-rework-budget-insufficient';
    }
    return null;
  }

  async function advance(handoffId) {
    const row = getRow(handoffId);
    if (row && JSON.parse(row.policy_json).failedReviewRecovery) return get(handoffId);
    const captureOnly = row?.status === 'paused' && ['dispatch-budget-exhausted','model-request-budget-exhausted'].includes(row.reason);
    if (!row || row.status !== 'active' && !captureOnly || row.expires_at <= Date.now()) return get(handoffId);
    if (hasCurrentDecisionGate(handoffId, row)) return get(handoffId);
    const plan = workflow.get(handoffId);
    const hasUnfinishedTask = Boolean(store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks
      WHERE root_handoff_id=? AND grant_id=? AND status!='completed' LIMIT 1`).get(handoffId, row.grant_id));
    if (plan?.status === 'complete' && plan.steps.every((step) => step.status === 'accepted')) {
      if (hasPendingDiscoveryForRoot(handoffId) || hasUnfinishedTask) return get(handoffId);
      store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='complete',updated_at=?
        WHERE grant_id=? AND (status='active' OR (status='paused' AND reason IN ('dispatch-budget-exhausted','model-request-budget-exhausted')))`)
        .run(new Date().toISOString(), row.grant_id);
      return get(handoffId);
    }
    if (hasUnfinishedTask) return get(handoffId);
    if (captureOnly) return get(handoffId);
    if (row.dispatches >= row.max_dispatches || row.model_requests >= row.max_model_requests) {
      const inFlight = store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks
        WHERE root_handoff_id=? AND grant_id=? AND status IN ('launch_claimed','queued','running') LIMIT 1`).get(handoffId, row.grant_id);
      if (inFlight) return get(handoffId);
    }
    if (row.model_requests >= row.max_model_requests || row.dispatches >= row.max_dispatches) {
      setStatus(handoffId, 'paused', row.model_requests >= row.max_model_requests ? 'model-request-budget-exhausted' : 'dispatch-budget-exhausted');
      return get(handoffId);
    }
    if (!plan || plan.status !== 'active' || goalWorkflowPlanDigest(plan) !== row.plan_digest) {
      setStatus(handoffId, 'paused', 'plan-changed');
      return get(handoffId);
    }
    for (const step of plan.steps) {
      if (step.status === 'accepted') continue;
      if (step.status === 'planned') {
        if (hasPendingDiscoveryForRoot(handoffId)) return get(handoffId);
        const authorizedStep = JSON.parse(row.policy_json).plan.find((item) => item.id === step.id);
        await bindAndStart(row, step, 'executor', authorizedStep.assigneeId, 1);
        return get(handoffId);
      }
      if (step.status === 'dispatched') {
        const stage = store.db.prepare(`SELECT pending_only FROM workbench_goal_workflow_continuation_tasks
          WHERE root_handoff_id=? AND step_id=? AND attempt=? AND role='executor'`).get(handoffId, step.id, step.attempt);
        const child = step.childHandoffId ? store.getHandoff(step.childHandoffId) : null;
        if (stage?.pending_only === 1 && child?.execution.status === 'pending') return get(handoffId);
        if (child?.execution.status === 'completed') {
          workflow.captureCompletedChild(handoffId, step.id, child.id, row.grant_id);
          const authorizedStep = JSON.parse(row.policy_json).plan.find((item) => item.id === step.id);
          await bindAndStart(row, workflow.get(handoffId).steps.find((item) => item.id === step.id),
            'reviewer', authorizedStep.reviewerAgentId, step.attempt);
        } else if (child?.execution.status === 'pending') {
          const authorizedStep = JSON.parse(row.policy_json).plan.find((item) => item.id === step.id);
          await bindAndStart(row, step, 'executor', authorizedStep.assigneeId, step.attempt);
        } else if (!child || ['failed','interrupted','cancelled'].includes(child.execution.status)) {
          store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status=?
            WHERE handoff_id=? AND status!='completed'`).run(child?.execution.status === 'cancelled' ? 'cancelled' : 'unknown', child?.id ?? step.childHandoffId);
          setStatus(handoffId, 'paused', 'stage-result-unknown');
        }
        return get(handoffId);
      }
      if (step.status === 'submitted') {
        const assignment = store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks
          WHERE root_handoff_id=? AND step_id=? AND role='reviewer' AND attempt=?
          ORDER BY review_round DESC LIMIT 1`).get(handoffId, step.id, step.attempt);
        const review = assignment?.handoff_id ? store.getHandoff(assignment.handoff_id) : null;
        if (review && review.execution.status === 'pending') {
          const authorizedStep = JSON.parse(row.policy_json).plan.find((item) => item.id === step.id);
          await bindAndStart(row, step, 'reviewer', authorizedStep.reviewerAgentId, step.attempt);
          return get(handoffId);
        }
        if (step.reviewAssignment || review) {
          if (['starting','running'].includes(review?.execution?.status)) return get(handoffId);
          if (review?.execution?.status === 'completed') setStatus(handoffId, 'paused', 'independent-review-did-not-accept');
          else if (review?.execution?.status && ['failed','interrupted','cancelled'].includes(review.execution.status)) setStatus(handoffId, 'paused', 'independent-review-result-unknown');
          return get(handoffId);
        }
        const authorizedStep = JSON.parse(row.policy_json).plan.find((item) => item.id === step.id);
        await bindAndStart(row, step, 'reviewer', authorizedStep.reviewerAgentId, step.attempt);
        return get(handoffId);
      }
      if (step.status === 'rework') {
        const policy = JSON.parse(row.policy_json);
        const binding = policy.reworkBindings?.find((item) => item.stepId === step.id);
        const sourceAttempt = step.attempts?.at(-1);
        const authorizedStep = policy.plan.find((item) => item.id === step.id);
        if (!binding && policy.routineRework) {
          if (pauseForGitHubSource(handoffId)) return get(handoffId);
          const block = store.transaction(() => {
            const live = getRow(handoffId);
            if (live?.grant_id !== row.grant_id || live.status !== 'active' || live.expires_at <= Date.now()
              || hasCurrentDecisionGate(handoffId, live)) return 'not-current';
            const livePlan = workflow.get(handoffId);
            const liveStep = livePlan?.steps.find(item => item.id === step.id);
            if (livePlan?.status !== 'active' || goalWorkflowPlanDigest(livePlan) !== live.plan_digest
              || liveStep?.status !== 'rework' || JSON.stringify(liveStep) !== JSON.stringify(step)) return 'not-current';
            const reason = routineReworkBlock(live, livePlan, liveStep, policy);
            if (!reason) claimDispatchInTransaction(live, liveStep, 'executor', authorizedStep.assigneeId, liveStep.attempt + 1);
            return reason;
          });
          if (block && block !== 'not-current') setStatus(handoffId, 'paused', block);
          if (!block) await bindAndStart(row, step, 'executor', authorizedStep.assigneeId, step.attempt + 1);
          return get(handoffId);
        }
        if (!binding || binding.sourceAttempt !== step.attempt || binding.sourceChildHandoffId !== sourceAttempt?.childHandoffId
          || binding.sourceResultDigest !== sourceAttempt?.resultDigest || binding.sourceReviewDigest !== digest(sourceAttempt?.review)
          || sourceAttempt?.status !== 'rework' || sourceAttempt.review?.decision !== 'rework'
          || digest(sourceAttempt.review) !== digest(step.review)) {
          setStatus(handoffId, 'paused', 'independent-review-requested-rework');
          return get(handoffId);
        }
        await bindAndStart(row, step, 'executor', authorizedStep.assigneeId, step.attempt + 1);
        return get(handoffId);
      }
      return get(handoffId);
    }
    if (hasPendingDiscoveryForRoot(handoffId)) return get(handoffId);
    store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='complete',updated_at=?
      WHERE grant_id=? AND status='active'`).run(new Date().toISOString(), row.grant_id);
    return get(handoffId);
  }

  // Called only from the Native collector after it resolves the exact successful DSH turn.
  function completeNativeExecutionResult(handoffId, sessionId, result, requestId) {
    const authorization = store.getNativeTextAuthorization(handoffId);
    if (!authorization?.goalWorkflowStage?.finalTextReview) {
      return store.completeHandoffExecution(handoffId, sessionId, result, requestId);
    }
    return store.transaction(() => {
      const handoff = store.getHandoff(handoffId);
      const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
      const row = task && getRow(task.root_handoff_id);
      const native = store.getNativeTextAuthorization(handoffId);
      const current = handoff?.execution.status === 'running' && handoff.execution.queue?.state === 'claimed'
        && handoff.execution.sessionId === sessionId && handoff.execution.requestId === requestId
        && handoff.execution.promptIntentAt && handoff.execution.promptIntentAuthorizationId === native?.authorizationId
        && task?.role === 'reviewer' && task.request_id === handoff.requestId && (!task.session_id || task.session_id === sessionId)
        && row?.grant_id === task.grant_id && native?.goalWorkflowStage?.finalTextReview
        && ['active', 'exhausted'].includes(native.status) && native.modelRequests > 0
        && store.getExecutionSourceId(handoffId, requestId, sessionId) === null
        && store.isGoalWorkflowContinuationTaskValid(task, handoff, native, { allowBudgetExhausted: true })
        && !hasCurrentDecisionGate(task.root_handoff_id, row);
      const completed = store.completeHandoffExecution(handoffId, sessionId, result, requestId);
      if (current && completed?.execution.status === 'completed') workflow.captureCompletedRoutineTextReview(completed, native.goalWorkflowStage);
      return completed;
    });
  }

  async function onTerminal(handoffId, { reliableTerminal = false, terminalDiagnostic = null, controlledWaitEvidence = null } = {}) {
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
    if (!task) return null;
    const handoff = store.getHandoff(handoffId);
    const row = getRow(task.root_handoff_id);
    if (!handoff || !row) return null;
    if (task.grant_id !== row.grant_id && JSON.parse(row.policy_json).failedReviewRecovery) return get(task.root_handoff_id);
    if (task.status === 'failed' && handoff.execution.status === 'failed'
      && store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_decisions WHERE task_handoff_id=? AND task_request_id=?
        AND source_execution_request_id=? AND status='pending_user' AND controlled_wait_json IS NOT NULL LIMIT 1`)
        .get(handoff.id, task.request_id, handoff.execution.requestId)) return get(task.root_handoff_id);
    if (task.status === 'completed') {
      if (handoff.execution.status === 'completed' && task.role === 'executor') {
        const resultDigest = digest(handoff.execution.result);
        logEvent(row, task, 'task-terminal-completed', { executionStatus: handoff.execution.status,
          taskRequestId: task.request_id, sessionId: handoff.execution.sessionId,
          sourceExecutionRequestId: handoff.execution.requestId, resultDigest },
        `${task.request_id}:terminal:${handoff.execution.requestId}`);
        store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET result_digest=?,updated_at=?
          WHERE task_handoff_id=? AND task_request_id=? AND source_execution_request_id=? AND session_id=? AND status='pending_user' AND result_digest IS NULL`)
          .run(resultDigest, new Date().toISOString(), handoff.id, task.request_id, handoff.execution.requestId, handoff.execution.sessionId);
        const pending = store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_decisions
          WHERE task_handoff_id=? AND grant_id=? AND plan_digest=? AND status='pending_user' AND result_digest=?`)
          .get(handoff.id, task.grant_id, row.plan_digest, resultDigest);
        if (pending && row.status === 'active') setStatus(task.root_handoff_id, 'paused', 'awaiting-user-decision');
      }
      return get(task.root_handoff_id);
    }
    if (handoff.execution.status === 'completed') {
      if (task.role === 'executor') {
        const step = workflow.get(task.root_handoff_id)?.steps?.find((item) => item.id === task.step_id);
        if (step?.status === 'dispatched') workflow.captureCompletedChild(task.root_handoff_id, task.step_id, handoff.id, task.grant_id);
        else {
          const expected = { ...handoff.execution.result, source: 'workbench_execution',
            submittedBy: { source: 'workflow-continuation', grantId: task.grant_id } };
          if (step?.status !== 'submitted' || step.childHandoffId !== handoff.id
            || step.attempt !== task.attempt || JSON.stringify(step.result) !== JSON.stringify(expected)) {
            throw new Error('goal-workflow-continuation-result-recovery-binding-stale');
          }
        }
        store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status='completed' WHERE request_id=?`).run(task.request_id);
        const current = workflow.get(task.root_handoff_id)?.steps?.find((item) => item.id === task.step_id);
        const pendingDecision = store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_decisions
          WHERE root_handoff_id=? AND grant_id=? AND plan_digest=? AND step_id=? AND attempt=? AND task_handoff_id=? AND status='pending_user'`)
          .get(task.root_handoff_id, task.grant_id, row.plan_digest, task.step_id, task.attempt, handoff.id);
        const resultDigest = digest(handoff.execution.result);
        logEvent(row, task, 'task-terminal-completed', { executionStatus: handoff.execution.status,
          taskRequestId: task.request_id, sessionId: handoff.execution.sessionId,
          sourceExecutionRequestId: handoff.execution.requestId,
          resultDigest }, `${task.request_id}:terminal:${handoff.execution.requestId}`);
        store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET result_digest=?,updated_at=?
          WHERE task_handoff_id=? AND task_request_id=? AND source_execution_request_id=? AND session_id=? AND status='pending_user'`)
          .run(resultDigest, new Date().toISOString(), handoff.id, task.request_id, handoff.execution.requestId, handoff.execution.sessionId);
        if (pendingDecision && ['active','paused'].includes(row.status) && row.reason !== 'awaiting-user-decision') {
          setStatus(task.root_handoff_id, 'paused', 'awaiting-user-decision');
        }
        if (!pendingDecision && current?.status === 'submitted' && row.status === 'active' && row.expires_at > Date.now()) {
          const authorizedStep = JSON.parse(row.policy_json).plan.find((item) => item.id === current.id);
          await bindAndStart(row, current, 'reviewer', authorizedStep.reviewerAgentId, current.attempt);
        }
      } else {
        const step = workflow.get(task.root_handoff_id)?.steps?.find((item) => item.id === task.step_id);
        const routineReturn = step?.status === 'rework' && JSON.parse(row.policy_json).routineRework;
        if (!routineReturn && (step?.status !== 'accepted' || step.review?.reviewTask?.handoffId !== handoff.id
          || step.review.reviewTask.reviewerAgentId !== handoff.agentId || handoff.agentId === step.assigneeId)) {
          store.transaction(() => {
            const recovery = JSON.parse(row.policy_json).failedReviewRecovery;
            if (recovery?.textOnly && recovery.handoffId === handoffId) {
              store.revokeNativeTextAuthorization(handoffId, task.authorization_id);
            }
            setStatus(task.root_handoff_id, 'paused', 'independent-review-did-not-accept');
            store.db.prepare("UPDATE workbench_goal_workflow_continuation_tasks SET status='completed' WHERE request_id=?").run(task.request_id);
          });
          return get(task.root_handoff_id);
        }
        store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status='completed' WHERE request_id=?`).run(task.request_id);
      }
      const recovery = JSON.parse(row.policy_json).failedReviewRecovery;
      if (recovery) {
        const allAccepted = recovery.textOnly && workflow.get(task.root_handoff_id)?.status === 'complete';
        store.transaction(() => {
          if (recovery.textOnly) store.revokeNativeTextAuthorization(handoffId, task.authorization_id);
          setStatus(task.root_handoff_id, allAccepted ? 'complete' : 'paused', allAccepted ? null : 'failed-review-recovery-finished');
        });
        return get(task.root_handoff_id);
      }
      if (row.status === 'active' && row.expires_at > Date.now()) await advance(task.root_handoff_id);
      return get(task.root_handoff_id);
    }
    if (['failed', 'interrupted', 'cancelled'].includes(handoff.execution.status)) {
      const hasReliableTaskBinding = task.status !== 'unknown' || reliableTerminal;
      const pendingDecision = controlledWaitEvidence?.controlledWait === true
        ? store.db.prepare(`SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=? AND root_handoff_id=? AND grant_id=?
          AND source_grant_id=? AND plan_digest=? AND step_id=? AND attempt=? AND task_handoff_id=? AND task_request_id=?
          AND source_execution_request_id=? AND source_authorization_id=? AND session_id=? AND status='pending_user'`)
          .get(controlledWaitEvidence.decisionId, task.root_handoff_id, row.grant_id, task.grant_id, row.plan_digest, task.step_id,
            task.attempt, handoff.id, task.request_id, handoff.execution.requestId, task.authorization_id, handoff.execution.sessionId) : null;
      const canWait = Boolean(handoff.execution.status === 'failed' && hasReliableTaskBinding && pendingDecision
        && controlledWaitEvidence.handoffId === handoff.id && controlledWaitEvidence.employeeId === handoff.agentId
        && controlledWaitEvidence.sessionId === handoff.execution.sessionId && controlledWaitEvidence.requestId === handoff.execution.requestId
        && controlledWaitEvidence.terminalReason === 'error' && controlledWaitEvidence.controlledWaitReceipt?.kind === 'native-finalizer-limit-v1'
        && Number.isSafeInteger(controlledWaitEvidence.terminalSeq) && /^[a-f0-9]{64}$/.test(controlledWaitEvidence.sourceEvidenceDigest ?? '')
        && /^[a-f0-9]{64}$/.test(controlledWaitEvidence.originalTurnDigest ?? '')
        && Number.isSafeInteger(controlledWaitEvidence.checkpointVersion)
        && goalWorkflowPlanDigest(workflow.get(task.root_handoff_id)) === row.plan_digest);
      const controlledReceipt = canWait ? { ruleVersion: RULE_VERSION, decisionId: pendingDecision.decision_id,
        decisionVersion: pendingDecision.version, sourceDecisionVersion: pendingDecision.version, rootHandoffId: task.root_handoff_id, grantId: row.grant_id,
        planDigest: row.plan_digest, rootSnapshotDigest: digest(store.getHandoff(task.root_handoff_id).snapshot),
        taskRequestId: task.request_id, handoffId: handoff.id, employeeId: handoff.agentId,
        authorizationId: task.authorization_id, sessionId: handoff.execution.sessionId, sourceExecutionRequestId: handoff.execution.requestId,
        terminalSeq: controlledWaitEvidence.terminalSeq, terminalTurn: controlledWaitEvidence.terminalTurn,
        terminalReason: controlledWaitEvidence.terminalReason, hostReceipt: controlledWaitEvidence.controlledWaitReceipt,
        snapshotCursor: controlledWaitEvidence.snapshotCursor, sourceEvidenceDigest: controlledWaitEvidence.sourceEvidenceDigest,
        originalTurnDigest: controlledWaitEvidence.originalTurnDigest, checkpointVersion: controlledWaitEvidence.checkpointVersion,
        packetVersion: controlledWaitEvidence.packetVersion ?? null, summaryDigest: controlledWaitEvidence.summaryDigest ?? null } : null;
      store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET status=? WHERE request_id=?`)
        .run(canWait ? 'failed' : handoff.execution.status === 'failed' && hasReliableTaskBinding ? 'completed'
          : handoff.execution.status === 'cancelled' && hasReliableTaskBinding ? 'cancelled' : 'unknown', task.request_id);
      if (canWait) {
        const stored = store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET controlled_wait_json=?,updated_at=?
          WHERE decision_id=? AND version=? AND status='pending_user' AND (controlled_wait_json IS NULL OR controlled_wait_json=?)`)
          .run(JSON.stringify(controlledReceipt), new Date().toISOString(), pendingDecision.decision_id, pendingDecision.version,
            JSON.stringify(controlledWaitEvidence.controlledWaitReceipt));
        if (Number(stored.changes) !== 1) throw new Error('goal-workflow-controlled-wait-receipt-raced');
        logEvent(row, task, 'decision-controlled-wait', controlledReceipt, `${pendingDecision.decision_id}:controlled-wait:${pendingDecision.version}`);
      } else if (hasReliableTaskBinding && ['failed','cancelled'].includes(handoff.execution.status)) {
        store.db.prepare(`UPDATE workbench_goal_workflow_decisions SET status='stale',updated_at=?
          WHERE task_handoff_id=? AND task_request_id=? AND source_execution_request_id=? AND session_id=? AND status='pending_user'`)
          .run(new Date().toISOString(), handoff.id, task.request_id, handoff.execution.requestId, handoff.execution.sessionId);
      }
      logEvent(row, task, `task-terminal-${handoff.execution.status}`, { executionStatus: handoff.execution.status,
        taskRequestId: task.request_id, sessionId: handoff.execution.sessionId,
        sourceExecutionRequestId: handoff.execution.requestId },
      `${task.request_id}:terminal:${handoff.execution.requestId}`);
      if (['active','paused'].includes(row.status)) setStatus(task.root_handoff_id, 'paused',
        canWait ? 'goal-workflow-controlled-wait'
          : hasReliableTaskBinding && handoff.execution.status === 'failed' ? 'stage-failed'
          : hasReliableTaskBinding && handoff.execution.status === 'cancelled' ? 'stage-cancelled' : 'stage-result-unknown');
    }
    return get(task.root_handoff_id);
  }

  async function captureOwnerReviewedResult(handoffId) {
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
    if (!task) return null;
    const row = getRow(task.root_handoff_id);
    const handoff = store.getHandoff(handoffId);
    if (!row || !handoff || handoff.execution.status !== 'completed' || !handoff.execution.result) {
      throw new Error('goal-workflow-reviewed-result-binding-invalid');
    }
    if (task.status === 'completed') {
      const step = workflow.get(task.root_handoff_id)?.steps?.find((item) => item.id === task.step_id);
      const attempt = step?.attempts?.at(-1);
      const { source, submittedBy, ...recordedResult } = step?.result ?? {};
      const matches = task.agent_id === handoff.agentId && step?.attempt === task.attempt
        && (task.role === 'executor'
          ? step.childHandoffId === handoffId && attempt?.childHandoffId === handoffId
            && step.assigneeId === handoff.agentId && JSON.stringify(recordedResult) === JSON.stringify(handoff.execution.result)
          : task.role === 'reviewer' && step.reviewAssignment?.handoffId === handoffId
            && step.reviewAssignment.reviewerAgentId === handoff.agentId && step.reviewAssignment.attempt === task.attempt);
      if (!matches) throw new Error('goal-workflow-reviewed-result-binding-invalid');
      return get(task.root_handoff_id);
    }
    if (!['active','paused'].includes(row.status) || task.status !== 'unknown') {
      throw new Error('goal-workflow-reviewed-result-terminal');
    }
    if (row.status === 'active') setStatus(task.root_handoff_id, 'paused', 'owner-reviewed-result-captured');
    return onTerminal(handoffId);
  }

  async function resume(handoffId) {
    if (JSON.parse(getRow(handoffId)?.policy_json ?? '{}').failedReviewRecovery) throw new Error('failed-review-recovery-explicit-start-required');
    const row = getRow(handoffId);
    if (!row || !['paused','active'].includes(row.status)) throw new Error('goal-workflow-continuation-not-paused');
    if (row.reason === 'owner-delivery-returned') throw new Error('goal-workflow-continuation-owner-delivery-return-reissue-required');
    if (hasCurrentDecisionGate(handoffId, row)) {
      throw new Error('goal-workflow-continuation-awaiting-user-decision');
    }
    if (hasUnknown(handoffId)) throw new Error('goal-workflow-continuation-unknown-result-review-required');
    if (hasFailed(handoffId)) throw new Error('goal-workflow-continuation-failed-result-review-required');
    if (row.status === 'active') return advance(handoffId);
    const policy = JSON.parse(row.policy_json);
    const plan = workflow.get(handoffId);
    const root = store.getHandoff(handoffId);
    const resumeStamp = previousGrantStamp(row);
    if (!plan || goalWorkflowPlanDigest(plan) !== row.plan_digest || !root
      || digest(root.snapshot) !== policy.snapshotDigest || root.cardId !== policy.cardId
      || (root.snapshot.card?.projectName ?? null) !== policy.projectName) throw new Error('goal-workflow-continuation-binding-stale');
    for (const step of plan.steps.filter((item) => item.status !== 'accepted')) {
      const authorized = policy.plan.find((item) => item.id === step.id);
      for (const agentId of [authorized?.assigneeId, authorized?.reviewerAgentId]) {
        const participant = policy.participants[agentId];
        const employee = store.getEnabledAgentProfile(agentId);
        if (!participant || !employee || (employee.projectName !== null && employee.projectName !== policy.projectName)) {
          throw new Error('goal-workflow-continuation-participant-unavailable');
        }
        const org = store.getOrganizationCatalog();
        const context = { id: employee.id, name: employee.name, description: employee.description,
          projectName: employee.projectName, roleLabel: employee.roleLabel ?? null,
          position: org.positions.find((item) => item.id === employee.positionId) ?? null,
          skills: org.skills.filter((item) => (employee.skillIds ?? []).includes(item.id)) };
        const route = await resolveRoute(agentId);
        if (participant.instructionsDigest !== profileDigest(employee)
          || participant.contextDigest !== goalWorkflowAgentContextDigest(context)
          || participant.provider !== route?.provider || participant.model !== route?.model
          || JSON.stringify(participant.modelSelection) !== JSON.stringify(route?.modelSelection)) {
          throw new Error('goal-workflow-continuation-binding-stale');
        }
      }
    }
    const latest = getRow(handoffId);
    const latestPlan = workflow.get(handoffId);
    const latestRoot = store.getHandoff(handoffId);
    if (!matchesPreviousGrant(latest, resumeStamp) || latest?.status !== 'paused'
      || goalWorkflowPlanDigest(latestPlan) !== row.plan_digest || digest(latestRoot?.snapshot) !== policy.snapshotDigest) {
      throw new Error('goal-workflow-continuation-resume-stale');
    }
    const sourcePaused = ['github-source-required', 'operating-source-changed'].includes(latest.reason);
    if (sourcePaused && pauseForGitHubSource(handoffId)) return get(handoffId);
    // A source pause can occur after reserving a stage, but before starting or charging a model request.
    const reserved = sourcePaused ? store.db.prepare(`SELECT t.* FROM workbench_goal_workflow_continuation_tasks t
      JOIN workbench_handoffs h ON h.id=t.handoff_id AND h.request_id=t.request_id
      WHERE t.root_handoff_id=? AND t.grant_id=? AND t.status='queued' AND t.pending_only=0
        AND t.authorization_id IS NOT NULL AND t.activation_claim_id IS NULL
        AND h.execution_status='pending' AND h.execution_request_id IS NULL
        AND h.execution_session_id IS NULL AND h.execution_prompt_intent_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM workbench_execution_queue q WHERE q.handoff_id=h.id)`)
      .get(handoffId, row.grant_id) : null;
    const reservedStep = reserved && latestPlan.steps.find(step => step.id === reserved.step_id);
    if (reserved && (!reservedStep || reservedStep.attempt !== reserved.attempt
      || (reserved.role === 'reviewer' ? reservedStep.status !== 'submitted' : reservedStep.status !== 'dispatched'))) {
      throw new Error('goal-workflow-continuation-binding-stale');
    }
    const update = store.transaction(() => store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='active',reason=NULL,updated_at=?
      WHERE grant_id=? AND status='paused' AND updated_at=? AND expires_at>? AND model_requests<max_model_requests
        AND (dispatches<max_dispatches OR (?=1 AND dispatches=max_dispatches))`)
      .run(new Date().toISOString(), row.grant_id, resumeStamp.updatedAt, Date.now(), Number(Boolean(reserved))));
    if (Number(update.changes) !== 1) throw new Error('goal-workflow-continuation-grant-unavailable');
    if (reserved) {
      await bindAndStart(getRow(handoffId), reservedStep, reserved.role, reserved.agent_id, reserved.attempt);
      return get(handoffId);
    }
    return advance(handoffId);
  }

  async function reservePendingDiscoveryAdoption(handoffId, stepId, agentId, { assertCurrent = () => {}, onPending = () => {} } = {}) {
    const row = getRow(handoffId);
    const root = store.getHandoff(handoffId);
    const plan = workflow.get(handoffId);
    const policy = row && JSON.parse(row.policy_json);
    const step = plan?.steps?.find((item) => item.id === stepId);
    const authorized = policy?.plan?.find((item) => item.id === stepId);
    const employee = store.getEnabledAgentProfile(agentId);
    const participant = policy?.participants?.[agentId];
    const participantContext = (profile) => {
      if (!profile) return null;
      const organization = store.getOrganizationCatalog();
      return { id: profile.id, name: profile.name, description: profile.description,
        projectName: profile.projectName, roleLabel: profile.roleLabel ?? null,
        position: organization.positions.find((item) => item.id === profile.positionId) ?? null,
        skills: organization.skills.filter((item) => (profile.skillIds ?? []).includes(item.id)) };
    };
    const agentContext = participantContext(employee);
    const selectionMatches = (profile, route) => {
      const current = store.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(agentId);
      if (route?.modelSelection?.source === 'agent') return Boolean(current && current.provider === route.modelSelection.selection.provider
        && current.model === route.modelSelection.selection.model);
      return route?.modelSelection?.source === 'dsh-default' && !current;
    };
    const route = await resolveRoute(agentId);
    if (!row || row.status !== 'active' || row.expires_at <= Date.now() || !root || !plan || plan.status !== 'active'
      || goalWorkflowPlanDigest(plan) !== row.plan_digest || digest(root.snapshot) !== policy?.snapshotDigest
      || root.cardId !== policy.cardId || root.snapshot?.card?.projectName !== policy.projectName
      || !step || !['planned', 'dispatched'].includes(step.status) || step.executionKind !== 'local_text'
      || !authorized || authorized.title !== step.title || authorized.acceptance !== step.acceptance
      || authorized.assigneeId !== agentId || !participant?.roles?.includes('executor') || !employee || employee.id !== agentId
      || (employee.projectName !== null && employee.projectName !== policy.projectName)) {
      throw new Error('goal-workflow-discovery-adoption-authority-unavailable');
    }
    if (!route?.provider || !route?.model || !route?.modelSelection
      || participant.instructionsDigest !== profileDigest(employee)
      || participant.contextDigest !== goalWorkflowAgentContextDigest(agentContext)
      || participant.provider !== route.provider || participant.model !== route.model
      || JSON.stringify(participant.modelSelection) !== JSON.stringify(route.modelSelection)
      || !selectionMatches(employee, route)
      || (() => { const latest = store.getEnabledAgentProfile(agentId); return !latest || profileDigest(latest) !== participant.instructionsDigest
        || goalWorkflowAgentContextDigest(participantContext(latest)) !== participant.contextDigest; })()) {
      throw new Error('goal-workflow-discovery-adoption-participant-stale');
    }
    if (step.status === 'dispatched') {
      const boundTask = store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks
        WHERE root_handoff_id=? AND step_id=? AND attempt=? AND role='executor'`).get(handoffId, stepId, step.attempt);
      if (boundTask && (boundTask.pending_only !== 1 || boundTask.activation_state === 'started')) {
        throw new Error('goal-workflow-discovery-adoption-step-already-bound');
      }
      const existing = store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks
        WHERE root_handoff_id=? AND step_id=? AND attempt=? AND role='executor' AND pending_only=1`).get(handoffId, stepId, step.attempt);
      const child = existing?.handoff_id ? store.getHandoff(existing.handoff_id) : null;
      if (!child || child.execution.status !== 'pending' || child.agentId !== agentId) throw new Error('goal-workflow-discovery-adoption-authority-unavailable');
      assertCurrent({ handoff: child, step, requestId: existing.request_id });
      return { handoffId: child.id, requestId: existing.request_id, rootHandoffId: handoffId, stepId,
        attempt: step.attempt, status: 'pending', existing: true, continuation: get(handoffId) };
    }
    if (row.dispatches >= row.max_dispatches || row.model_requests >= row.max_model_requests) {
      throw new Error('goal-workflow-discovery-adoption-authority-unavailable');
    }
    const attempt = step.attempt + 1;
    let task;
    const child = workflow.dispatchPendingAuthorized(handoffId, stepId, agentId, ({ handoff, requestId, step: liveStep }) => {
      const liveRow = getRow(handoffId);
      const livePlan = workflow.get(handoffId);
      const livePolicy = liveRow && JSON.parse(liveRow.policy_json);
      const liveEmployee = store.getEnabledAgentProfile(agentId);
      const liveContext = participantContext(liveEmployee);
      if (!liveRow || liveRow.grant_id !== row.grant_id) throw new Error('goal-workflow-discovery-adoption-authority-stale');
      if (liveRow.status !== 'active' || liveRow.expires_at <= Date.now()
        || liveRow.dispatches >= liveRow.max_dispatches || liveRow.model_requests >= liveRow.max_model_requests) {
        throw new Error('goal-workflow-discovery-adoption-authority-unavailable');
      }
      if (livePlan?.status !== 'active' || goalWorkflowPlanDigest(livePlan) !== row.plan_digest
        || JSON.stringify(livePolicy) !== JSON.stringify(policy)
        || !liveEmployee || profileDigest(liveEmployee) !== participant.instructionsDigest
        || goalWorkflowAgentContextDigest(liveContext) !== participant.contextDigest
        || !selectionMatches(liveEmployee, route) || liveStep.id !== stepId || liveStep.attempt + 1 !== attempt) {
        throw new Error('goal-workflow-discovery-adoption-authority-stale');
      }
      assertCurrent({ handoff, step: liveStep, requestId });
      task = claimDispatchInTransaction(row, liveStep, 'executor', agentId, attempt);
      const updated = store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET handoff_id=?,status='queued',pending_only=1
        WHERE request_id=? AND grant_id=? AND role='executor' AND status='launch_claimed'`)
        .run(handoff.id, task.request_id, row.grant_id);
      if (Number(updated.changes) !== 1) throw new Error('goal-workflow-discovery-adoption-reservation-conflict');
      onPending({ handoff, step: liveStep, task, attempt });
    });
    return { handoffId: child.id, requestId: task.request_id, rootHandoffId: handoffId, stepId, attempt,
      status: 'pending', continuation: get(handoffId) };
  }

  async function activatePendingDiscoveryAdoption(handoffId, stepId, agentId, { assertCurrent = () => {} } = {}) {
    const reserved = await reservePendingDiscoveryAdoption(handoffId, stepId, agentId, { assertCurrent });
    if (!reserved.existing) throw new Error('goal-workflow-discovery-activation-reservation-required');
    const requestId = reserved.requestId;
    const current = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
    if (!current || current.pending_only !== 1) throw new Error('goal-workflow-discovery-activation-scope-required');
    if (current.activation_state === 'started' || current.activation_state === 'claimed') {
      return { handoffId: current.handoff_id, requestId, status: current.activation_state === 'started' ? 'started' : 'activation_in_progress' };
    }
    const claimId = randomUUID();
    const claimed = store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks
      SET activation_claim_id=?,activation_state='claimed',status='launch_claimed'
      WHERE request_id=? AND handoff_id=? AND pending_only=1 AND status='queued' AND activation_claim_id IS NULL`)
      .run(claimId, requestId, current.handoff_id);
    if (Number(claimed.changes) !== 1) {
      const latest = store.db.prepare('SELECT activation_state,handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
      if (latest?.activation_state === 'claimed' || latest?.activation_state === 'started') return {
        handoffId: latest.handoff_id, requestId, status: latest.activation_state === 'started' ? 'started' : 'activation_in_progress' };
      throw new Error('goal-workflow-discovery-activation-claim-conflict');
    }
    const row = getRow(handoffId);
    const step = workflow.get(handoffId)?.steps?.find((item) => item.id === stepId);
    if (!row || !step) throw new Error('goal-workflow-discovery-activation-scope-required');
    try {
      await bindAndStart(row, step, 'executor', agentId, current.attempt, claimId, { assertCurrent });
    } catch (error) {
      const child = store.getHandoff(current.handoff_id);
      const queue = child && store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(child.id);
      const native = child && store.getNativeTextAuthorization(child.id);
      const definitelyNotStarted = ['pending', 'queued'].includes(child?.execution.status) && !child.execution.promptIntentAt
        && child.execution.sessionId === null && child.execution.requestId === null
        && queue?.state !== 'claimed' && (!native || native.modelRequests === 0);
      if (definitelyNotStarted) {
        store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET activation_claim_id=NULL,activation_state=NULL,status='queued'
          WHERE request_id=? AND activation_claim_id=? AND pending_only=1`).run(requestId, claimId);
      }
      throw error;
    }
    return { handoffId: current.handoff_id, requestId, status: 'started' };
  }

  const failedReviewRecovery = createFailedReviewRecovery({ store, workflow, resolveRoute, issueNativeAuthorization, startHandoff, isOwnerAction, workspaceMatches });
  return { failedReviewRecovery, get, preview, issue, pause, resume, cancel, advance, onTerminal, completeNativeExecutionResult, captureOwnerReviewedResult,
    ownerRecoveryBinding, reservePendingDiscoveryAdoption, activatePendingDiscoveryAdoption,
    askDecision, answerDecision, listPendingDecisions, listWorkspaceDecisions, getDecisionContextForTask, getChangeState };
}
