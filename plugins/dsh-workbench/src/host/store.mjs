import { agentSavePayload } from '../shared/agent-save-intent.mjs';
import { verifyFailedReviewRecoveryBinding } from './failed-review-recovery.mjs';
import { captureTaskExecutionHost, compareTaskExecutionHost } from './task-execution-host.mjs';
import { isHeldLiveRotation, isLiveRotationReview, liveRotationMarker, readLiveRotationHold } from '../shared/live-update-hold.mjs';
import { inspectLiveRotation, liveRotationGrant } from './live-update-rotation.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { withinNativeFileContinuationScope } from './dsh-session-settings.mjs';
import { acceptedWorkflowStepReceipt, completedWorkflowDeliverySummary, pendingWorkflowDeliveryAcceptances } from '../shared/workflow-delivery-acceptance.mjs';
import { isIdleTaskExecution, workflowRootBinding } from '../shared/active-workflow-step.mjs';
import { goalWorkflowRequestIdFor } from './goal-workflow.mjs';
import path from 'node:path';
import { isPromise } from 'node:util/types';
import { DatabaseSync } from 'node:sqlite';

import { ORG_DDL } from '../../../../src/main/tasks/task-store.ts';
import { OrgConfigService } from '../../../../src/main/org/org-service.ts';
import { SAMPLE_POSITIONS, SAMPLE_SKILLS } from '../../../../src/shared/org-types.ts';
import { HANDOFF_STATUS, handoffSignature, isValidMetricValue, normalizeCardLink } from '../shared/contracts.mjs';
import { migrateHandoffCardNullable } from './handoff-card-null-migration.mjs';
import { initializeTaskArchive, taskArchiveFilter, taskIsHidden } from './task-archive.mjs';
import { CEO_WORKBENCH_SCHEMA_DDL, WORKBENCH_BASE_SCHEMA_DDL, WORKBENCH_SCHEMA_DDL } from './store-schema.mjs';
import { normalizeTopicCandidateKey, prepareTopicExploration, publicTopicSourcesMatch, validatePublicTopicSourceUrl } from '../shared/topic-exploration.mjs';
import { executionPermissionScopeSignature, isUnstartedHandoffExecution, prepareExecutionPermissionScope } from '../shared/execution-permissions.mjs';
import { createBlockedModelTrial, modelTrialSignature, modelTrialRequestPayload, prepareModelTrial, MODEL_TRIAL_PROMPT, MODEL_TRIAL_PROMPT_ID, MODEL_TRIAL_ROUTE_ASSURANCE } from '../shared/model-trial.mjs';
import { normalizeLongTermModelContractDraft, longTermModelContractFingerprintPayload, LONG_TERM_MODEL_CONTRACT_DIGEST_VERSION } from '../shared/long-term-model-contract.mjs';
import { emptyProjectProgress, mergeProjectProgress, sameProjectProgress } from '../shared/project-progress.mjs';
import { independentReviewPayload, verifyIndependentReviewSignature } from './review-verification.mjs';
import { cachedReviewSummaryFor, clearReviewDigestCache, hasReviewRequestHistory, listReviewRequests,
  REVIEW_REQUEST_COLUMNS, REVIEW_REQUEST_HISTORY_DDL, reviewableResultFromRow, toReviewRequest } from './review-record.mjs';
import { SyntheticArchiveDrillService } from './synthetic-archive-drill.mjs';
import { ARCHIVE_DRILL_JOURNAL_DDL, prepareArchiveDrillJournal, completeArchiveDrillJournal, listPreparedArchiveDrillJournal } from './synthetic-archive-drill-journal.mjs';
import { SyntheticReadBroker } from '../shared/synthetic-read-grant.mjs';
import { SyntheticOfflineTrialService } from './synthetic-offline-trial.mjs';
import { normalizeAgentProfile, agentInstructionsRelativePath, validAgentTemplateSource } from '../shared/agent-profile.mjs';
import { ACTIVE_PROJECT_NAME, LEGACY_ACTIVE_PROJECT_NAMES, DEFAULT_CARDS, DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { ROLE_SET, teamRoleMarkersFromInstructions } from '../shared/team-workflows.mjs';
import { goalWorkflowAgentContextDigest, goalWorkflowPlanDigest } from '../shared/goal-workflow-plan.mjs';
import { GOAL_WORKFLOW_RESULT_SUMMARY_LIMIT, GOAL_WORKFLOW_REVIEW_NOTE_LIMIT, GOAL_WORKFLOW_REVIEW_EVIDENCE_LIMIT, handoffResultSummaryLimit } from '../shared/goal-workflow-acceptance.mjs';
import { captureOsExecutionEvidence, OS_RUNNER_ID, OS_RUNNER_POLICY_SIGNATURE } from '../shared/os-execution-evidence.mjs';
import { modelTrialDigest } from './dsh-model-trial-cost-proof.mjs';
import { normalizeDshStreamUsage, nativeObservedOutputRate } from '../shared/task-telemetry.mjs';
import { projectMobileStatusSnapshot } from './mobile-status-projection.mjs';
import { getNativeTextAuthorizationRow, listNativeTextAuthorizations, toNativeTextAuthorization } from './native-text-authorization-read.mjs';
import { CURRENT_NATIVE_AUTHORIZATION_SQL, HANDOFF_SELECT, handoffExecutionStatus, hasCurrentExecutionSlotPark,
  normalizeExecutionDiagnostic, normalizeExecutionTelemetryPatch, toHandoff } from './handoff-record.mjs';

function validObservedStreamMilliseconds(value) {
  return Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER;
}

const OS_ACTION_PROPOSAL_SELECT = `SELECT p.proposal_id,p.intent_text,p.source_handoff_id,p.source_agent_id,
  p.source_session_id,p.source_request_id,p.child_handoff_id,p.permission_request_id,p.revoked_at,p.created_at,p.proposal_digest,
  h.execution_status AS child_status,s.execution_status AS source_status,g.status AS grant_status
  FROM workbench_os_action_proposals p
  LEFT JOIN workbench_handoffs h ON h.id=p.child_handoff_id
  LEFT JOIN workbench_handoffs s ON s.id=p.source_handoff_id
  LEFT JOIN workbench_execution_permission_grants g ON g.grant_id=(SELECT grant_id FROM workbench_execution_permission_grants
    WHERE handoff_id=p.child_handoff_id ORDER BY created_at DESC LIMIT 1)`;

function executionScopeBindingDigest(proof) {
  if (proof?.mode === 'native-text-proof') {
    const binding = [proof.authorizationId, proof.handoffId, proof.employeeId,
      proof.snapshotDigest, proof.instructionsDigest, proof.modelSelection, proof.provider, proof.model,
      proof.archiveScopeDigest ?? null, proof.allowArchiveExcerpts, proof.maxModelRequests, proof.expiresAt,
      proof.managedSessionReuseDigest ?? null, proof.managedSessionChoiceDigest ?? null];
    if (proof.allowDshFileTools === true) binding.push(true);
    return createHash('sha256').update(JSON.stringify(binding), 'utf8').digest('hex');
  }
  if (proof?.mode === 'os-prepared-proof') return createHash('sha256').update(JSON.stringify([
    proof.handoffId, proof.grantId, proof.permissionRequestId, proof.scopeSignature, proof.snapshotDigest, proof.runnerId,
    proof.policySignature, proof.planDigest, proof.hostPlatform, proof.backendId, proof.backendVersion, proof.osActionProposalId ?? null,
    proof.authorizationRef, proof.expiresAt, proof.environmentEvidenceDigest,
  ]), 'utf8').digest('hex');
  if (proof?.mode !== 'trusted-scope-proof') return null;
  const parts = [proof.permissionRequestId, proof.scopeSignature, proof.authorizationRef, proof.expiresAt, proof.runnerId];
  if (proof.assignmentDigest !== undefined) parts.push(proof.assignmentDigest);
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}

function queryThreadScopeDigest(snapshot) {
  const { goal: _goal, capturedAt: _capturedAt, queryHistory: _history, queryHistoryOmitted: _omitted, ...scope } = snapshot;
  if (scope.queryThread) scope.queryThread = { threadId: scope.queryThread.threadId };
  return createHash('sha256').update(JSON.stringify(scope), 'utf8').digest('hex');
}

function requiredText(value, field, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new Error(`invalid-${field}`);
  }
  return value.trim();
}

function optionalText(value, field, max = 500) {
  if (value == null || value === '') return null;
  return requiredText(value, field, max);
}

function projectDate(value, field) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`invalid-${field}`);
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const y = Number(year); const m = Number(month); const d = Number(day);
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (m < 1 || m > 12 || d < 1 || d > days[m - 1]) throw new Error(`invalid-${field}`);
  return value;
}

function toProjectProgress(row) {
  return {
    ...(row.card_id ? { projectCardId: row.card_id } : {}),
    projectName: row.project_name,
    checkDate: row.check_date,
    lastProgressDate: row.last_progress_date,
    lastProgressNote: row.last_progress_note,
    businessStatus: row.business_status,
    statusReason: row.status_reason,
    updatedAt: row.updated_at,
  };
}

function toTopicCandidate(row) {
  return {
    id: row.id,
    topic: row.topic,
    title: row.title,
    status: row.status,
    sources: JSON.parse(row.sources_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function plainRecord(value, allowedKeys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string' || !allowedKeys.includes(key))) return null;
  const result = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    result[key] = descriptor.value;
  }
  return result;
}

function normalizeHandoffIntent(intent) {
  if (intent === undefined) return null;
  const record = plainRecord(intent, ['value', 'source']);
  if (!record || Object.keys(record).length !== 2 || !['待判断', '记想法', '做调研', '安排执行'].includes(record.value)
    || !['suggestion', 'owner'].includes(record.source)) throw new Error('invalid-handoff-intent');
  return { value: record.value, source: record.source };
}

function unassignedAttributionResult(value) {
  const result = plainRecord(value, ['kind', 'cardId', 'title', 'projectName', 'description', 'question']);
  if (!result || typeof result.kind !== 'string') return null;
  if (result.kind === 'existing_card') {
    if (Reflect.ownKeys(result).length !== 2 || !Object.hasOwn(result, 'cardId') || typeof result.cardId !== 'string') return null;
    try { return { kind: result.kind, cardId: requiredText(result.cardId, 'attribution-card-id', 80) }; } catch { return null; }
  }
  if (result.kind === 'create_card') {
    if (!Object.hasOwn(result, 'title') || Reflect.ownKeys(result).some((key) => !['kind', 'title', 'projectName', 'description'].includes(key))) return null;
    try {
      if (typeof result.title !== 'string') return null;
      if (Object.hasOwn(result, 'description') && (typeof result.description !== 'string' || result.description.length > 4000)) return null;
      return {
        kind: result.kind,
        title: requiredText(result.title, 'attribution-card-title', 120),
        projectName: Object.hasOwn(result, 'projectName') ? optionalText(result.projectName, 'attribution-project-name', 120) : null,
        description: typeof result.description === 'string' ? result.description.trim().slice(0, 4000) : '',
      };
    } catch { return null; }
  }
  if (result.kind === 'question') {
    if (Reflect.ownKeys(result).length !== 2 || !Object.hasOwn(result, 'question') || typeof result.question !== 'string') return null;
    try { return { kind: result.kind, question: requiredText(result.question, 'attribution-question', 500) }; } catch { return null; }
  }
  return null;
}

function publicHost(value) {
  if (typeof value !== 'string' || value !== value.toLowerCase()) return false;
  try {
    const { canonicalUrl } = validatePublicTopicSourceUrl(`https://${value}/`);
    return new URL(canonicalUrl).hostname === value;
  } catch { return false; }
}

function publicConnectorReceipt(raw, providerId, timestamp) {
  const entry = plainRecord(raw, ['title', 'sourceTitle', 'sourceUrl', 'note']);
  if (!entry || typeof entry.title !== 'string' || !entry.title.trim() || entry.title.trim().length > 120
    || typeof entry.sourceTitle !== 'string' || !entry.sourceTitle.trim() || entry.sourceTitle.trim().length > 160
    || (entry.note !== undefined && (typeof entry.note !== 'string' || entry.note.length > 240))) {
    throw new Error('invalid-public-topic-search-result');
  }
  let parsed;
  try { parsed = validatePublicTopicSourceUrl(entry.sourceUrl); }
  catch { throw new Error('invalid-public-topic-search-result'); }
  const host = new URL(parsed.canonicalUrl).hostname;
  return {
    title: entry.title.trim(),
    sourceTitle: entry.sourceTitle.trim(),
    sourceUrl: parsed.sourceUrl,
    canonicalUrl: parsed.canonicalUrl,
    sourceKey: `public:${parsed.canonicalUrl}`,
    note: typeof entry.note === 'string' ? entry.note.trim() : '',
    host,
    connectorReceipt: { providerId, retrievedAt: timestamp, sourceTitle: entry.sourceTitle.trim() },
  };
}

function modelTrialMicros(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0') || '0');
}

const pendingModelTrialAttemptIds = new Set();
const ASYNC_MODEL_TRIAL_APPROVAL = Symbol('async-model-trial-approval');
const MODEL_TRIAL_APPROVAL_FIELDS = ['approvalId', 'quoteId', 'preparationId', 'inputSignature', 'providerId', 'modelId', 'currency', 'amountCeiling', 'quotedTotal', 'promptId', 'prompt', 'requestCount', 'quoteTrusted', 'forceSingleRequest', 'paidFallback', 'routeAssurance', 'approvalExpiresAt', 'quoteExpiresAt', 'requestDigest', 'configDigest', 'costProofId', 'costProofVersion', 'costProofDigest', 'costPolicyValidUntil', 'runtimeGeneration', 'retryPolicyDigest', 'supplierName', 'destinationId', 'retentionPolicyDigest'];
const MODEL_TRIAL_ATTEMPT_IDENTITY_FIELDS = ['attemptId', 'preparationId', 'approvalId', 'quoteId', 'inputDigest', 'providerId', 'modelId'];

function modelTrialAttemptIdentity({ attemptId, preparationId, approvalId, quoteId, inputSignature, providerId, modelId }) {
  return Object.freeze({
    attemptId, preparationId, approvalId, quoteId,
    inputDigest: createHash('sha256').update(inputSignature).digest('hex'), providerId, modelId,
  });
}

function modelTrialLocalReceiptBinding(receipt) {
  const { attemptId, preparationId, approvalId, quoteId, inputDigest, providerId, modelId, currency, amountCeiling, quotedTotal, conditionConfirmationId, contractContentDigest, requestDigest, configDigest, routeAssurance, costProofId, costProofVersion, costProofDigest, costPolicyValidUntil, runtimeGeneration, retryPolicyDigest, supplierName, destinationId, retentionPolicyDigest, terminalKind, evidenceId, recordedAt } = receipt;
  return createHash('sha256').update(JSON.stringify({ attemptId, preparationId, approvalId, quoteId, inputDigest, providerId, modelId, currency, amountCeiling, quotedTotal, conditionConfirmationId, contractContentDigest, requestDigest, configDigest, routeAssurance, costProofId, costProofVersion, costProofDigest, costPolicyValidUntil, runtimeGeneration, retryPolicyDigest, supplierName, destinationId, retentionPolicyDigest, terminalKind, evidenceId, recordedAt })).digest('hex');
}

function snapshotModelTrialApproval(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (isPromise(value)) {
    Promise.prototype.then.call(value, undefined, () => {});
    return ASYNC_MODEL_TRIAL_APPROVAL;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== MODEL_TRIAL_APPROVAL_FIELDS.length
    || MODEL_TRIAL_APPROVAL_FIELDS.some((field) => !keys.includes(field))) return null;
  const snapshot = Object.create(null);
  for (const field of MODEL_TRIAL_APPROVAL_FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    snapshot[field] = descriptor.value;
  }
  return snapshot;
}

function validModelTrialApproval(approval, scope) {
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) return false;
  const ceiling = modelTrialMicros(scope.amountCeiling);
  const quote = modelTrialMicros(approval.quotedTotal);
  return typeof approval.approvalId === 'string' && approval.approvalId.trim().length > 0
    && typeof approval.quoteId === 'string' && approval.quoteId.trim().length > 0
    && approval.preparationId === scope.preparationId
    && approval.inputSignature === scope.inputSignature
    && approval.providerId === scope.providerId && approval.modelId === scope.modelId
    && approval.currency === scope.currency && approval.amountCeiling === scope.amountCeiling
    && approval.promptId === scope.promptId && approval.prompt === scope.prompt
    && approval.requestCount === 1 && approval.quoteTrusted === true
    && approval.forceSingleRequest === true && approval.paidFallback === false
    && approval.routeAssurance === MODEL_TRIAL_ROUTE_ASSURANCE && approval.requestDigest === scope.requestDigest && approval.configDigest === scope.configDigest
    && typeof approval.costProofId === 'string' && approval.costProofId.trim().length > 0
    && typeof approval.costProofVersion === 'string' && approval.costProofVersion.trim().length > 0
    && typeof approval.costProofDigest === 'string' && /^[a-f0-9]{64}$/.test(approval.costProofDigest)
    && Number.isSafeInteger(approval.costPolicyValidUntil) && approval.costPolicyValidUntil > Date.now()
    && Number.isSafeInteger(approval.runtimeGeneration) && approval.runtimeGeneration >= 0
    && typeof approval.retryPolicyDigest === 'string' && /^[a-f0-9]{64}$/.test(approval.retryPolicyDigest)
    && typeof approval.supplierName === 'string' && approval.supplierName === scope.supplierName
    && typeof approval.destinationId === 'string' && approval.destinationId.trim().length > 0
    && typeof approval.retentionPolicyDigest === 'string' && approval.retentionPolicyDigest === scope.contractContentDigest
    && Number.isSafeInteger(approval.approvalExpiresAt) && Number.isSafeInteger(approval.quoteExpiresAt)
    && ceiling !== null && quote !== null && quote <= ceiling;
}

function modelTrialApprovalExpired(approval) {
  const now = Date.now();
  return approval.approvalExpiresAt <= now || approval.quoteExpiresAt <= now || approval.costPolicyValidUntil <= now;
}

function toModelTrialPreparation(row) {
  let requestPayload = null;
  if (typeof row.request_payload_json === 'string' && typeof row.request_digest === 'string') {
    try {
      const parsed = JSON.parse(row.request_payload_json);
      if (modelTrialDigest(parsed) === row.request_digest && parsed.config && JSON.stringify(parsed.config) === row.request_config_json
        && parsed.routeAssurance === MODEL_TRIAL_ROUTE_ASSURANCE && row.route_assurance === MODEL_TRIAL_ROUTE_ASSURANCE) requestPayload = parsed;
    } catch {}
  }
  return {
    id: row.id,
    providerId: row.provider_id,
    modelId: row.model_id,
    currency: row.currency,
    amountCeiling: row.amount_ceiling,
    billingBasis: row.billing_basis,
    config: requestPayload?.config ?? null,
    requestPayload,
    requestDigest: requestPayload ? row.request_digest : null,
    controlsMaterialized: row.controls_materialized === 1,
    billingBasisStatus: row.billing_basis_status,
    promptId: row.prompt_id,
    prompt: row.prompt_text,
    requestCount: Number(row.request_count),
    routeAssurance: row.route_assurance,
    status: row.status,
    blockers: JSON.parse(row.blockers_json),
    requestSent: Boolean(row.request_sent),
    createdAt: row.created_at,
  };
}

function toModelTrialConditionConfirmation(row) {
  return row ? {
    id: row.id, preparationId: row.preparation_id, inputSignature: row.input_signature,
    providerId: row.provider_id, requestDigest: row.request_digest, contractContentDigest: row.contract_content_digest,
    confirmedAt: row.confirmed_at, revokedAt: row.revoked_at ?? null,
  } : null;
}

function activeModelTrialConditionConfirmation(db, preparation, contractDigest) {
  if (!preparation || typeof contractDigest !== 'string') return null;
  const row = db.prepare(`SELECT * FROM workbench_model_trial_condition_confirmations
    WHERE preparation_id=? AND input_signature=? AND provider_id=? AND request_digest=? AND contract_content_digest=? AND revoked_at IS NULL`)
    .get(preparation.id, preparation.input_signature, preparation.provider_id, preparation.request_digest, contractDigest);
  return toModelTrialConditionConfirmation(row);
}

function toLongTermModelContractDraft(row) {
  if (!row) return null;
  const draft = normalizeLongTermModelContractDraft({
    supplierName: row.supplier_name,
    providerId: row.provider_id,
    chargePolicy: row.charge_policy,
    retentionPolicy: row.retention_policy,
  });
  const contentDigest = createHash('sha256').update(longTermModelContractFingerprintPayload(draft), 'utf8').digest('hex');
  return {
    id: 'current',
    ...draft,
    contentScope: 'synthetic_only',
    credentialPolicy: 'local_user_configuration',
    verificationStatus: 'pending_verification',
    approvalStatus: 'pending_approval',
    contentDigestVersion: LONG_TERM_MODEL_CONTRACT_DIGEST_VERSION,
    contentDigest,
    updatedAt: row.updated_at,
  };
}

function toExecutionPermissionRequest(row) {
  return {
    id: row.id,
    handoffId: row.handoff_id,
    handoffGoal: row.handoff_goal,
    tools: JSON.parse(row.tools_json),
    terminalCommands: JSON.parse(row.terminal_commands_json ?? '[]'),
    directories: JSON.parse(row.directories_json),
    domains: JSON.parse(row.domains_json),
    sideEffects: JSON.parse(row.side_effects_json),
    status: row.status,
    createdAt: row.created_at,
  };
}

function toExecutionPermissionGrant(row) {
  return { grantId: row.grant_id, handoffId: row.handoff_id, permissionRequestId: row.permission_request_id,
    snapshotDigest: row.snapshot_digest, scopeSignature: row.scope_signature, runnerId: row.runner_id,
    policySignature: row.policy_signature, hostPlatform: row.host_platform, expiresAt: row.expires_at,
    status: row.status, requestId: row.request_id ?? null, projectRoot: row.project_root,
    planDigest: row.plan_digest, createdAt: row.created_at, revokedAt: row.revoked_at ?? null,
    consumedAt: row.consumed_at ?? null, promptIntentId: row.prompt_intent_id ?? null,
    promptIntentAt: row.prompt_intent_at ?? null, promptSessionId: row.prompt_session_id ?? null,
    expired: row.expires_at <= Date.now() };
}

function toOsActionProposal(row) {
  const status = row.revoked_at ? 'revoked' : row.child_status === 'completed' ? 'completed'
    : ['failed','interrupted'].includes(row.child_status) ? (row.child_status === 'interrupted' ? 'unknown' : 'failed')
      : row.child_status === 'starting' || row.child_status === 'running' ? 'running'
        : row.grant_status === 'active' ? 'approved' : 'proposed';
  return { proposalId: row.proposal_id, intent: row.intent_text, sourceHandoffId: row.source_handoff_id, sourceAgentId: row.source_agent_id,
    sourceSessionId: row.source_session_id, sourceRequestId: row.source_request_id, sourceStatus: row.source_status,
    childHandoffId: row.child_handoff_id, childExecutionStatus: row.child_status, permissionRequestId: row.permission_request_id, status,
    createdAt: row.created_at, digest: row.proposal_digest };
}

function executionPermissionApprovalDigest({ handoffId, permissionRequestId, snapshotDigest, scopeSignature, planDigest }) {
  return createHash('sha256').update(JSON.stringify([handoffId, permissionRequestId, snapshotDigest, scopeSignature, planDigest]), 'utf8').digest('hex');
}

function toCard(row, metrics = []) {
  return {
    id: row.id,
    title: row.title,
    projectName: row.project_name,
    groupName: row.group_name ?? null,
    responsibleAgentId: row.responsible_agent_id,
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at ?? null,
    metrics,
  };
}

function appendMetricHistory(db, row, capturedAt) {
  db.prepare("INSERT INTO workbench_metric_history (card_id,metric_id,name,value,unit,period,source,source_label,updated_at,captured_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(row.card_id, row.id, row.name, row.value == null ? null : Number(row.value), row.unit, row.period, row.source, row.source_label, row.updated_at, capturedAt);
}
function toMetric(row) {
  return {
    id: row.id,
    cardId: row.card_id,
    name: row.name,
    value: row.value == null ? null : Number(row.value),
    unit: row.unit,
    period: row.period,
    source: row.source,
    sourceLabel: row.source_label,
    updatedAt: row.updated_at,
  };
}
function matchesMetricBaseline(row, baseline) {
  return row.name === baseline.name
    && (row.value == null ? null : Number(row.value)) === baseline.value
    && row.unit === baseline.unit
    && row.period === baseline.period
    && row.source === baseline.source
    && row.source_label === baseline.sourceLabel
    && row.updated_at === baseline.updatedAt;
}

function cardVersionConflict() {
  const error = new Error('card-version-conflict');
  error.code = 'card-version-conflict';
  return error;
}

function normalizeCardBaseline(value) {
  const fields = ['title', 'projectName', 'groupName', 'responsibleAgentId', 'description', 'updatedAt'];
  const baseline = plainRecord(value, fields);
  if (!baseline || Object.keys(baseline).length !== fields.length || fields.some((field) => !Object.hasOwn(baseline, field))
    || typeof baseline.title !== 'string' || !baseline.title.trim() || baseline.title.length > 120
    || (baseline.projectName !== null && (typeof baseline.projectName !== 'string' || baseline.projectName.length > 120))
    || (baseline.groupName !== null && (typeof baseline.groupName !== 'string' || baseline.groupName.length > 80))
    || (baseline.responsibleAgentId !== null && (typeof baseline.responsibleAgentId !== 'string' || baseline.responsibleAgentId.length > 80))
    || typeof baseline.description !== 'string' || baseline.description.length > 4000
    || typeof baseline.updatedAt !== 'string' || !baseline.updatedAt || baseline.updatedAt.length > 100) {
    throw new Error('invalid-card-expected-baseline');
  }
  return baseline;
}

function cardContentMatchesRow(row, content) {
  return row.title === content.title && row.project_name === content.projectName && (row.group_name ?? null) === content.groupName
    && row.responsible_agent_id === content.responsibleAgentId && row.description === content.description;
}

function matchesCardBaseline(row, baseline) {
  return row.title === baseline.title && row.project_name === baseline.projectName && (row.group_name ?? null) === baseline.groupName
    && row.responsible_agent_id === baseline.responsibleAgentId && row.description === baseline.description && row.updated_at === baseline.updatedAt;
}


function unknownNativeModelUsage() {
  return { version: 1, source: 'dsh-native-llm-stream', scope: 'current-execution-recorded-native-dispatches',
    status: 'unknown', attemptCount: 0, knownAttemptCount: 0, usage: null, attempts: [] };
}

function readNativeUsageReceipt(row) {
  if (row.usage_status !== 'reported' || !row.usage_json) return null;
  try { return normalizeDshStreamUsage(JSON.parse(row.usage_json)); } catch { return null; }
}

// Getter metadata is not part of the frozen legacy reuse choice. Real settings remain forbidden.
function managedRecoveryChoiceMatches(choice, previousChoice) {
  if (!choice || choice.nativeSessionSettings !== null || choice.nativeSessionSettingsInvalid) return false;
  const frozen = { handoffId: choice.handoffId, employeeId: choice.employeeId, mode: choice.mode,
    assignmentId: choice.assignmentId, nativeAuthorizationId: choice.nativeAuthorizationId,
    choiceSource: choice.choiceSource ?? null, chosenAt: choice.chosenAt };
  return JSON.stringify(frozen) === JSON.stringify(previousChoice);
}

// Only this module retains execution views; callers receive narrow, frozen closures.
const executionCapacityChannels = new WeakMap();
const executionCapacitySources = new WeakMap();
// Scheduler-only bridge: the runner facade itself exposes no bus capability or source Store.
export function subscribeSchedulerCapacity(store, listener) {
  return (executionCapacitySources.get(store) ?? store).subscribeExecutionCapacity?.(listener);
}
export function notifySchedulerCapacity(store) {
  (executionCapacitySources.get(store) ?? store).notifyExecutionCapacityChanged?.();
}
export function getSchedulerCapacityRevision(store) {
  return executionCapacityChannels.get(executionCapacitySources.get(store) ?? store)?.revision;
}
const recoveredReworkRuntimeRegistry = new WeakMap();
const OPERATING_VIDEO_TASK = `EXISTS (
  SELECT 1 FROM workbench_ceo_goal_plans plan
  WHERE plan.target_id=target.id AND json_extract(plan.scope_json,'$.operating.capability')='video'
    AND json_extract(plan.scope_json,'$.operating.cardId')=target.card_id
    AND json_extract(plan.receipt_json,'$.cardId')=target.card_id
    AND json_extract(plan.receipt_json,'$.handoffId')=link.handoff_id
)`;

const OPERATING_VIDEO_LINKS = `FROM workbench_unassigned_target_handoffs link
  JOIN workbench_unassigned_targets target ON target.id=link.target_id
  WHERE ${OPERATING_VIDEO_TASK}`;

const REWORK_ACTIVATIONS = 'workbench_recovered_rework_activations';
const REWORK_TASKS = 'workbench_recovered_rework_role_tasks';
const reworkDigest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function buildRecoveredReworkRuntime(base, { validateActivation }) {
  if (typeof validateActivation !== 'function' || recoveredReworkRuntimeRegistry.has(base)) throw new Error('rework-runtime-registration-invalid');
  const exists = () => Boolean(base.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(REWORK_ACTIVATIONS));
  const taskView = (t) => t && ({ activationId:t.activation_id, role:t.role, handoffId:t.handoff_id, nativeId:t.native_id,
    status:t.status, sessionId:t.session_id, requestId:t.request_id, resultDigest:t.result_digest,
    fileBaseline:t.files_json ? JSON.parse(t.files_json) : null, decision:t.decision ?? null });
  const getActivation = (id) => {
    const row = exists() && base.db.prepare(`SELECT * FROM ${REWORK_ACTIVATIONS} WHERE activation_id=? OR receipt_id=?`).get(id,id);
    if (!row) return null;
    const binding = JSON.parse(row.binding_json);
    if (reworkDigest(binding) !== row.binding_digest) throw new Error('rework-activation-corrupt');
    return { activationId:row.activation_id,receiptId:row.receipt_id,status:row.status,expiresAt:row.expires_at,binding,
      executorMax:row.executor_max,reviewerMax:row.reviewer_max,executorUsed:row.executor_used,reviewerUsed:row.reviewer_used,
      tasks:base.db.prepare(`SELECT * FROM ${REWORK_TASKS} WHERE activation_id=? ORDER BY role`).all(row.activation_id).map(taskView) };
  };
  const findTask = (handoffId) => exists() ? taskView(base.db.prepare(`SELECT * FROM ${REWORK_TASKS} WHERE handoff_id=?`).get(handoffId)) : null;
  const validate = (id, handoffId, phase, { sessionId,requestId } = {}) => {
    const activation = getActivation(id), task = findTask(handoffId);
    if (!activation || activation.status !== 'active' || activation.expiresAt <= Date.now() || !task || task.activationId !== id
      || !['executor','reviewer'].includes(task.role) || !['preparing','queued','running'].includes(task.status)) throw new Error('rework-activation-inactive');
    if(activation.expiresAt!==activation.binding.expiresAt || activation.executorMax!==activation.binding.additionalBudgets.executorModelRequests
      || activation.reviewerMax!==activation.binding.additionalBudgets.reviewerModelRequests
      || ![activation.executorUsed,activation.reviewerUsed].every(n=>Number.isSafeInteger(n)&&n>=0)
      || activation.executorUsed>activation.executorMax || activation.reviewerUsed>activation.reviewerMax) throw new Error('rework-activation-budget-stale');
    const receipt = base.db.prepare('SELECT * FROM workbench_recovered_review_rework_approvals WHERE receipt_id=?').get(activation.receiptId);
    const scope = base.db.prepare('SELECT * FROM workbench_recovered_review_rework_scopes WHERE receipt_id=?').get(activation.receiptId);
    const revoked = base.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_recovered_review_rework_revocations'").get()
      && base.db.prepare('SELECT 1 FROM workbench_recovered_review_rework_revocations WHERE receipt_id=?').get(activation.receiptId);
    if (!receipt || !scope || revoked || receipt.receipt_digest !== activation.binding.receiptDigest
      || reworkDigest(JSON.parse(receipt.receipt_json)) !== receipt.receipt_digest
      || scope.scope_digest !== activation.binding.scopeDigest || reworkDigest(JSON.parse(scope.scope_json)) !== scope.scope_digest) throw new Error('rework-activation-approval-stale');
    const handoff = base.getHandoff(handoffId), participant = activation.binding.participants[task.role];
    if (!handoff || handoff.agentId !== participant?.agentId || task.role === 'executor' && handoffId !== activation.binding.handoffId
      || sessionId !== undefined && (handoff.execution.sessionId !== sessionId || task.sessionId !== sessionId)
      || requestId !== undefined && (handoff.execution.requestId !== requestId || task.requestId !== requestId)) throw new Error('rework-activation-task-stale');
    const result = validateActivation({ activation,task,phase });
    if (result !== true) throw new Error('rework-activation-evidence-stale');
    if (task.nativeId && phase !== 'complete') {
      const native = base.getNativeTextAuthorization(handoffId), max = activation[task.role+'Max'];
      if (!native || native.authorizationId !== task.nativeId || native.revokedAt || native.expiresAt !== activation.expiresAt
        || native.provider !== participant.provider || native.model !== participant.model || native.maxModelRequests !== max
        || native.allowArchiveExcerpts || !native.allowDshFileTools) throw new Error('rework-activation-native-stale');
    }
    return { activation,task };
  };
  const atomic = (fn) => {
    if(!base.db.isTransaction) return base.transaction(fn);
    const savepoint='rework_'+randomUUID().replaceAll('-','');
    base.db.exec(`SAVEPOINT ${savepoint}`);
    try {const value=fn();if(value?.then)throw new Error('rework-transaction-must-be-synchronous');base.db.exec(`RELEASE ${savepoint}`);return value;}
    catch(error){base.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);throw error;}
  };
  const views = new Map();
  const viewFor = (activationId) => {
    if (views.has(activationId)) return views.get(activationId);
    const view = Object.create(base);
    view.transaction = (fn) => atomic(fn);
    view.assertNotReservedReviewReworkHandoff = (id) => { validate(activationId,id,'runtime'); };
    view.isReservedReviewReworkHandoff = (id) => {
      if (!base.isReservedReviewReworkHandoff(id)) return false;
      validate(activationId,id,'runtime'); return false;
    };
    view.nextRunnableQueuedHandoffId = () => base.db.prepare(`SELECT q.handoff_id FROM workbench_execution_queue q
      JOIN ${REWORK_TASKS} t ON t.handoff_id=q.handoff_id JOIN workbench_handoffs h ON h.id=q.handoff_id
      WHERE t.activation_id=? AND q.state='queued' AND h.execution_status='pending' ORDER BY q.seq LIMIT 1`).get(activationId)?.handoff_id ?? null;
    const isolation = WorkbenchStore.prototype.assertExecutionIsolation;
    view.assertExecutionIsolation = (context) => { validate(activationId,context.handoffId,context.phase);
      return isolation.call(view,context); };
    views.set(activationId,view); return view;
  };
  const issueAndQueue = (activationId,handoffId,role) => {
    const { activation }=validate(activationId,handoffId,'prepare'), p=activation.binding.participants[role], view=viewFor(activationId);
    const preview=view.previewNativeTextAuthorization({handoffId,provider:p.provider,model:p.model,allowDshFileTools:true});
    const grant=view.issueNativeTextAuthorization({handoffId,authorizationId:randomUUID(),provider:p.provider,model:p.model,
      modelSelection:p.modelSelection,expectedPreviewDigest:preview.previewDigest({allowArchiveExcerpts:false,allowDshFileTools:true}),
      snapshotDigest:preview.snapshotDigest,instructionsDigest:preview.instructionsDigest,expiresAt:activation.expiresAt,
      maxModelRequests:activation[role+'Max'],allowArchiveExcerpts:false,allowDshFileTools:true});
    base.db.prepare(`UPDATE ${REWORK_TASKS} SET native_id=? WHERE activation_id=? AND role=? AND status='preparing'`).run(grant.authorizationId,activationId,role);
    const selection=structuredClone(activation.binding.workspaceSelection);
    if(role==='reviewer') { selection.permissionPreset='read-only'; selection.presetSpec={sandbox:'read-only',approval:'ask'}; }
    view.chooseNewSessionForHandoff(handoffId,selection);
    view.queueHandoffExecution(handoffId);
    base.db.prepare(`UPDATE ${REWORK_TASKS} SET status='queued' WHERE activation_id=? AND role=? AND status='preparing'`).run(activationId,role);
  };
  const runtime = {
    getActivation, findTask,
    validateTask({handoffId,phase='tool',sessionId,requestId}) { const task=findTask(handoffId); if(!task) throw new Error('rework-activation-task-missing');return validate(task.activationId,handoffId,phase,{sessionId,requestId}); },
    activate({preview,expectedDigest,confirmed,validateCurrent}) {
      if(confirmed!==true || typeof validateCurrent!=='function' || !preview || preview.activationPreviewDigest!==expectedDigest) throw new Error('rework-activation-confirmation-required');
      return atomic(()=>{
        if(exists()) {const old=base.db.prepare(`SELECT activation_id,binding_digest FROM ${REWORK_ACTIVATIONS} WHERE receipt_id=?`).get(preview.receiptId);
          if(old) {if(old.binding_digest!==reworkDigest(preview)) throw new Error('rework-activation-conflict');return getActivation(old.activation_id);} }
        const current=validateCurrent();
        if(current?.then || reworkDigest(current)!==reworkDigest(preview) || preview.expiresAt<=Date.now()) throw new Error('rework-activation-preview-stale');
        const budgets=preview.additionalBudgets;
        if(![budgets?.executorModelRequests,budgets?.reviewerModelRequests].every(n=>Number.isSafeInteger(n)&&n>=1&&n<=4)) throw new Error('rework-activation-budget-invalid');
        base.db.exec(`CREATE TABLE IF NOT EXISTS ${REWORK_ACTIVATIONS} (
          activation_id TEXT PRIMARY KEY,receipt_id TEXT UNIQUE NOT NULL REFERENCES workbench_recovered_review_rework_approvals(receipt_id),
          binding_json TEXT NOT NULL,binding_digest TEXT NOT NULL,status TEXT NOT NULL,expires_at INTEGER NOT NULL,
          executor_max INTEGER NOT NULL,reviewer_max INTEGER NOT NULL,executor_used INTEGER NOT NULL DEFAULT 0,reviewer_used INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS ${REWORK_TASKS} (activation_id TEXT NOT NULL REFERENCES ${REWORK_ACTIVATIONS}(activation_id),role TEXT NOT NULL CHECK(role IN ('executor','reviewer')),
          handoff_id TEXT UNIQUE NOT NULL REFERENCES workbench_handoffs(id),native_id TEXT UNIQUE,status TEXT NOT NULL,session_id TEXT,request_id TEXT,result_digest TEXT,files_json TEXT,decision TEXT,
          PRIMARY KEY(activation_id,role));`);
        const id=randomUUID();
        base.db.prepare(`INSERT INTO ${REWORK_ACTIVATIONS} (activation_id,receipt_id,binding_json,binding_digest,status,expires_at,executor_max,reviewer_max,created_at)
          VALUES (?,?,?,?,'active',?,?,?,?)`).run(id,preview.receiptId,JSON.stringify(preview),reworkDigest(preview),preview.expiresAt,budgets.executorModelRequests,budgets.reviewerModelRequests,new Date().toISOString());
        base.db.prepare(`INSERT INTO ${REWORK_TASKS} (activation_id,role,handoff_id,status) VALUES (?,'executor',?,'preparing')`).run(id,preview.handoffId);
        issueAndQueue(id,preview.handoffId,'executor');return getActivation(id);
      });
    },
    attachReviewer({activationId,handoffId,resultDigest,fileBaseline}) {
      if(!base.db.isTransaction) throw new Error('rework-review-reservation-transaction-required');
      const a=getActivation(activationId), executor=a?.tasks.find(t=>t.role==='executor');
      if(!a || a.status!=='active' || executor?.status!=='completed' || executor.resultDigest!==resultDigest
        || reworkDigest(executor.fileBaseline)!==reworkDigest(fileBaseline) || a.tasks.some(t=>t.role==='reviewer')) throw new Error('rework-review-binding-stale');
      base.db.prepare(`INSERT INTO ${REWORK_TASKS} (activation_id,role,handoff_id,status,result_digest,files_json) VALUES (?,'reviewer',?,'preparing',?,?)`)
        .run(activationId,handoffId,resultDigest,JSON.stringify(fileBaseline));
      issueAndQueue(activationId,handoffId,'reviewer');return getActivation(activationId);
    },
    finishRole(handoffId,{resultDigest=null,fileBaseline=null,decision=null}={}) {
      return atomic(()=>{
        const task=findTask(handoffId); if(!task) throw new Error('rework-activation-task-missing');
        const a=getActivation(task.activationId);
        if(task.status==='completed') return a;
        validate(task.activationId,handoffId,'complete');
        const child=base.getHandoff(handoffId);
        if(child.execution.status!=='completed' || child.execution.queue?.state!=='done' || child.execution.sessionId!==task.sessionId || child.execution.requestId!==task.requestId) throw new Error('rework-terminal-unverified');
        if(task.role==='executor' && (!/^[a-f0-9]{64}$/.test(resultDigest??'') || fileBaseline?.version !== 1 || typeof fileBaseline.root !== 'string' || !Array.isArray(fileBaseline.files))) throw new Error('rework-result-evidence-required');
        if(task.role==='reviewer') { resultDigest=task.resultDigest;fileBaseline=task.fileBaseline;
          const plan=JSON.parse(base.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(a.binding.target.rootHandoffId)?.workflow_json ?? 'null');
          const review=plan?.steps?.find(s=>s.id===a.binding.target.stepId)?.review;
          if(review?.reviewTask?.handoffId!==handoffId || review.decision!==decision) throw new Error('rework-review-decision-stale');
        }
        base.db.prepare(`UPDATE ${REWORK_TASKS} SET status='completed',result_digest=?,files_json=?,decision=? WHERE handoff_id=?`).run(resultDigest,JSON.stringify(fileBaseline),decision,handoffId);
        base.revokeNativeTextAuthorization(handoffId,task.nativeId);
        if(task.role==='reviewer') {
          if(!['accept','rework','pending_verification','check_failed'].includes(decision)) throw new Error('rework-review-decision-required');
          base.db.prepare(`UPDATE ${REWORK_ACTIVATIONS} SET status='finished' WHERE activation_id=? AND status='active'`).run(task.activationId);
        }
        return getActivation(task.activationId);
      });
    },
    stopActivation(receiptId,reason='revoked') {return base.stopRecoveredReworkActivation(receiptId,reason);},
    authorize(method,input) {
      const row=base.db.prepare('SELECT id FROM workbench_handoffs WHERE execution_session_id=? AND execution_request_id=?').get(input.sessionId,input.requestId);
      const task=row&&findTask(row.id); if(!task) return {authorized:false,covered:true};
      try {return atomic(()=>{
        const {activation}=validate(task.activationId,row.id,'model',{sessionId:input.sessionId,requestId:input.requestId});
        if(method==='authorizeNativeModelRequest' && activation[task.role+'Used']>=activation[task.role+'Max']) return {authorized:false,covered:true};
        const result=WorkbenchStore.prototype[method].call(viewFor(task.activationId),input);
        if(result.authorized && method==='authorizeNativeModelRequest') {
          const changed=base.db.prepare(`UPDATE ${REWORK_ACTIVATIONS} SET ${task.role}_used=${task.role}_used+1 WHERE activation_id=? AND status='active' AND ${task.role}_used<${task.role}_max`).run(task.activationId);
          if(Number(changed.changes)!==1) throw new Error('rework-model-budget-raced');
        }
        return result;
      });}catch{return {authorized:false,covered:true};}
    },
    schedulerStore(activationId) {
      const view=viewFor(activationId), facade={};
      executionCapacitySources.set(facade,base);
      for(const name of ['getExecutionSettings','getMaxExecutionConcurrency','claimedHandoffIds','hasQueuedHandoffs']) facade[name]=(...args)=>base[name](...args);
      // Read only exact task/session metadata required by the real, fixed-scope runner.
      const scopedTask=(id)=>{if(findTask(id)?.activationId!==activationId)throw new Error('rework-task-outside-activation');return base.getHandoff(id);};
      facade.getHandoff=scopedTask;
      const scopedSession=(sessionId)=>{const task=getActivation(activationId)?.tasks.find(item=>item.sessionId===sessionId);if(!task)throw new Error('rework-session-outside-activation');return task;};
      for(const name of ['getNativeTextAuthorization','getManagedSessionExecutionChoice']) facade[name]=(id)=>{scopedTask(id);return base[name](id);};
      facade.getEnabledAgentProfile=(id)=>{if(!getActivation(activationId)?.tasks.some(t=>base.getHandoff(t.handoffId)?.agentId===id))throw new Error('rework-agent-outside-activation');return base.getEnabledAgentProfile(id);};
      facade.getExecutionSourceId=(id,requestId,sessionId)=>{const h=scopedTask(id);if(h.execution.requestId!==requestId||h.execution.sessionId!==sessionId)throw new Error('rework-session-binding-changed');return base.getExecutionSourceId(id,requestId,sessionId);};
      facade.getAgentSessionState=(input)=>{const h=scopedTask(input?.taskId);if(input.employeeId!==h.agentId)throw new Error('rework-agent-outside-activation');return base.getAgentSessionState(input);};
      facade.listAgentSessionUsages=(...args)=>base.listAgentSessionUsages(...args).filter(item=>findTask(item.taskId)?.activationId===activationId);
      facade.getNativeModelRequestBinding=(sessionId)=>{scopedSession(sessionId);return base.getNativeModelRequestBinding(sessionId);};
      facade.hasRequiredSessionGovernanceEvent=(sessionId)=>{scopedSession(sessionId);return base.hasRequiredSessionGovernanceEvent(sessionId);};
      facade.recordHandoffTelemetry=(id,sessionId,requestId,telemetry)=>{validate(activationId,id,'runtime',{sessionId,requestId});return base.recordHandoffTelemetry(id,sessionId,requestId,telemetry);};
      facade.releaseUnstartedExecutionClaim=(id,requestId,sessionId)=>{const h=scopedTask(id);if(h.execution.requestId!==requestId||h.execution.sessionId!==sessionId)throw new Error('rework-session-binding-changed');base.stopRecoveredReworkActivation(getActivation(activationId).receiptId,'blocked');return base.getHandoff(id);};
      facade.getManagedSessionReuseSessionIdForClaim=(id)=>{validate(activationId,id,'claim');return null;};
      facade.nextQueuedHandoffId=()=>view.nextRunnableQueuedHandoffId();
      facade.queueHandoffExecution=(id)=>{validate(activationId,id,'queue');const h=base.getHandoff(id);
        if(h.execution.queue?.state!=='queued') throw new Error('rework-queue-replay-forbidden');return h;};
      facade.claimNextQueuedExecution=(requestId,sessionId,id)=>atomic(()=>{
        const child=view.claimNextQueuedExecution(requestId,sessionId,id);
        if(child) {
          const changed=base.db.prepare(`UPDATE ${REWORK_TASKS} SET status='running',session_id=?,request_id=? WHERE activation_id=? AND handoff_id=? AND status='queued'`).run(sessionId,requestId,activationId,child.id);
          if(Number(changed.changes)!==1)throw new Error('rework-task-claim-raced');
        }
        return child;
      });
      for(const name of ['recordAgentSession','setHandoffSession','setHandoffExecutionModelSelection','bindExecutionSource','markHandoffPromptIntent','markHandoffRunning']) facade[name]=(...args)=>view[name](...args);
      facade.completeHandoffExecution=(id,sessionId,result,...args)=>{
        validate(activationId,id,'runtime');
        if(Array.isArray(result?.metrics) && result.metrics.length) throw new Error('rework-metrics-write-forbidden');
        return view.completeHandoffExecution(id,sessionId,result,...args);
      };
      facade.assertExecutionIsolation=(input)=>view.assertExecutionIsolation(input);
      for(const name of ['authorizeNativeModelRequest','authorizeNativeModelRoute']) facade[name]=(input)=>{
        const row=base.db.prepare('SELECT id FROM workbench_handoffs WHERE execution_session_id=? AND execution_request_id=?').get(input.sessionId,input.requestId);
        if(!row || findTask(row.id)?.activationId!==activationId) return {authorized:false,covered:true};
        return runtime.authorize(name,input);
      };
      facade.failHandoffExecution=(id,...args)=>{const t=findTask(id);if(t?.activationId!==activationId)throw new Error('rework-task-outside-activation');return base.failHandoffExecution(id,...args);};
      facade.cancelQueuedHandoff=(id)=>{const t=findTask(id);if(t?.activationId!==activationId)throw new Error('rework-task-outside-activation');base.stopRecoveredReworkActivation(getActivation(activationId).receiptId,'revoked');return base.getHandoff(id);};
      facade.pauseQueuedExecutions=()=>base.stopRecoveredReworkActivation(getActivation(activationId).receiptId,'blocked');
      return Object.freeze(facade);
    }
  };
  recoveredReworkRuntimeRegistry.set(base,runtime);return Object.freeze(runtime);
}

export class WorkbenchStore {

  constructor(stateDir, options = {}) {
    const { reviewers = new Map(), syntheticExecutionIsolation = () => false, executionScopeProofAdapter = null, osExecutionPlanResolver = null, getOsExecutionEnvironmentEvidence = null, syntheticReadSource = null, modelTrialCapability = null, publicTopicSearchCapability = null, unassignedTargetAttributionCapability = null, syntheticArchiveTempRoot, syntheticArchiveRenameHook = null, deferCeoStorage = false } = options;
    if (!path.isAbsolute(stateDir)) throw new Error('state-dir-must-be-absolute');
    fs.mkdirSync(stateDir, { recursive: true });
    this.databasePath = path.join(stateDir, 'dsh-workbench.sqlite3');
    // Brief reads by another connection can overlap the commit of a start request.
    this.db = new DatabaseSync(this.databasePath, { timeout: 1000 });
    this.closed = false;
    this.reviewers = reviewers;
    this.syntheticExecutionIsolation = syntheticExecutionIsolation;
    this.executionScopeProofAdapter = executionScopeProofAdapter;
    this.osExecutionPlanResolver = osExecutionPlanResolver;
    this.getOsExecutionEnvironmentEvidence = getOsExecutionEnvironmentEvidence;
    this.syntheticReadBroker = new SyntheticReadBroker();
    this.syntheticReadSource = syntheticReadSource;
    this.syntheticOfflineTrial = new SyntheticOfflineTrialService();
    this.modelTrialCapability = modelTrialCapability;
    this.modelTrialLlmRuntime = null;
    this.publicTopicSearchCapability = publicTopicSearchCapability;
    this.unassignedTargetAttributionCapability = unassignedTargetAttributionCapability;
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
      this.transaction(() => {
        this.db.exec(ORG_DDL);
        this.db.exec(deferCeoStorage ? WORKBENCH_BASE_SCHEMA_DDL : WORKBENCH_SCHEMA_DDL);
        if (!deferCeoStorage) initializeTaskArchive(this.db);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
    const receiptColumns = this.db.prepare('PRAGMA table_info(workbench_native_model_usage_receipts)').all();
    for (const column of ['observed_stream_ms', 'model_queue_ms']) {
      if (!receiptColumns.some(field => field.name === column)) {
        this.db.exec(`ALTER TABLE workbench_native_model_usage_receipts ADD COLUMN ${column} REAL`);
      }
    }
    migrateHandoffCardNullable(this.db);
    this.db.prepare('INSERT OR IGNORE INTO workbench_execution_settings(singleton,max_concurrent) VALUES (1,1)').run();
    this.db.exec(ARCHIVE_DRILL_JOURNAL_DDL);
    this.migrateSchema();
    this.migrateActiveProjectName();
    this.syntheticArchiveDrill = new SyntheticArchiveDrillService({ tempRoot: syntheticArchiveTempRoot, renameHook: syntheticArchiveRenameHook, journal: { prepare: (record) => this.prepareArchiveDrillJournal(record), complete: (sessionId, operation) => this.completeArchiveDrillJournal(sessionId, operation), listPrepared: () => this.listPreparedArchiveDrillJournal() } });
    this.workbenchSessionLookup = this.db.prepare(`SELECT 1 FROM workbench_handoffs WHERE execution_session_id=?
      UNION ALL SELECT 1 FROM workbench_agent_session_records WHERE session_id=?
      UNION ALL SELECT 1 FROM workbench_agent_subagent_runs WHERE child_session_id=? LIMIT 1`);
    this.org = new OrgConfigService(this.db, { knownProjects: async () => this.listProjectNames() });
  }
  initializeCeoStorage() {
    this.transaction(() => {
      this.db.exec(CEO_WORKBENCH_SCHEMA_DDL);
      initializeTaskArchive(this.db);
    });
  }

  migrateSchema() {
    const metricSql = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='workbench_metrics'").get()?.sql ?? '';
    if (metricSql.includes("CHECK (source = 'manual')")) {
      this.db.exec('PRAGMA foreign_keys = OFF');
      this.transaction(() => {
        this.db.exec(`DROP INDEX IF EXISTS idx_workbench_metrics_card;
          ALTER TABLE workbench_metrics RENAME TO workbench_metrics_legacy;
          CREATE TABLE workbench_metrics (
            id TEXT PRIMARY KEY,
            card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            value REAL,
            unit TEXT NOT NULL,
            period TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('manual', 'agent')),
            source_label TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;
          INSERT INTO workbench_metrics SELECT * FROM workbench_metrics_legacy;
          DROP TABLE workbench_metrics_legacy;
          CREATE INDEX idx_workbench_metrics_card ON workbench_metrics(card_id, updated_at);`);
      });
      this.db.exec('PRAGMA foreign_keys = ON');
    }

    this.transaction(() => {
      const githubCheckColumns = this.db.prepare('PRAGMA table_info(workbench_github_upgrade_tasks)').all();
      if (!githubCheckColumns.some(({ name }) => name === 'checks_updated_at')) {
        this.db.exec('ALTER TABLE workbench_github_upgrade_tasks ADD COLUMN checks_updated_at TEXT');
      }
      if (!githubCheckColumns.some(({ name }) => name === 'source_receipts_json')) {
        this.db.exec("ALTER TABLE workbench_github_upgrade_tasks ADD COLUMN source_receipts_json TEXT NOT NULL DEFAULT '[]'");
      }
      const cardColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_cards)').all().map((column) => column.name));
      if (!cardColumns.has('deleted_at')) this.db.exec('ALTER TABLE workbench_cards ADD COLUMN deleted_at TEXT');
      if (!cardColumns.has('archived_at')) this.db.exec('ALTER TABLE workbench_cards ADD COLUMN archived_at TEXT');
      if (!cardColumns.has('group_name')) this.db.exec('ALTER TABLE workbench_cards ADD COLUMN group_name TEXT');
      const permissionColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_execution_permission_requests)').all().map((column) => column.name));
      if (!permissionColumns.has('terminal_commands_json')) this.db.exec("ALTER TABLE workbench_execution_permission_requests ADD COLUMN terminal_commands_json TEXT NOT NULL DEFAULT '[]'");
      const reviewColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_review_requests)').all().map((column) => column.name));
      for (const [name, definition] of [['escalation_reason', 'TEXT'], ['escalated_at', 'TEXT']]) {
        if (!reviewColumns.has(name)) this.db.exec('ALTER TABLE workbench_review_requests ADD COLUMN '+name+' '+definition);
      }
      const modelTrialAttemptColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_model_trial_attempts)').all().map((column) => column.name));
      if (!modelTrialAttemptColumns.has('sender_pid')) this.db.exec('ALTER TABLE workbench_model_trial_attempts ADD COLUMN sender_pid INTEGER');
      if (!modelTrialAttemptColumns.has('condition_confirmation_id')) this.db.exec('ALTER TABLE workbench_model_trial_attempts ADD COLUMN condition_confirmation_id TEXT');
      if (!modelTrialAttemptColumns.has('contract_content_digest')) this.db.exec('ALTER TABLE workbench_model_trial_attempts ADD COLUMN contract_content_digest TEXT');
      const modelTrialPreparationColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_model_trial_preparations)').all().map((column) => column.name));
      if (!modelTrialPreparationColumns.has('request_config_json')) this.db.exec('ALTER TABLE workbench_model_trial_preparations ADD COLUMN request_config_json TEXT');
      if (!modelTrialPreparationColumns.has('request_payload_json')) this.db.exec('ALTER TABLE workbench_model_trial_preparations ADD COLUMN request_payload_json TEXT');
      if (!modelTrialPreparationColumns.has('request_digest')) this.db.exec('ALTER TABLE workbench_model_trial_preparations ADD COLUMN request_digest TEXT');
      if (!modelTrialPreparationColumns.has('controls_materialized')) this.db.exec('ALTER TABLE workbench_model_trial_preparations ADD COLUMN controls_materialized INTEGER NOT NULL DEFAULT 0 CHECK (controls_materialized IN (0,1))');
      if (!modelTrialPreparationColumns.has('route_assurance')) this.db.exec('ALTER TABLE workbench_model_trial_preparations ADD COLUMN route_assurance TEXT');
      const modelTrialConfirmationColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_model_trial_condition_confirmations)').all().map((column) => column.name));
      if (!modelTrialConfirmationColumns.has('request_digest')) {
        this.db.exec('ALTER TABLE workbench_model_trial_condition_confirmations ADD COLUMN request_digest TEXT');
        this.db.prepare(`UPDATE workbench_model_trial_condition_confirmations SET revoked_at=? WHERE revoked_at IS NULL`)
          .run(new Date().toISOString());
      }
      for (const [name, type] of [
        ['request_digest', 'TEXT'], ['config_digest', 'TEXT'], ['route_assurance', 'TEXT'], ['cost_proof_id', 'TEXT'], ['cost_proof_version', 'TEXT'],
        ['cost_proof_digest', 'TEXT'], ['cost_policy_valid_until', 'INTEGER'], ['runtime_generation', 'INTEGER'],
        ['retry_policy_digest', 'TEXT'], ['supplier_name', 'TEXT'], ['destination_id', 'TEXT'], ['retention_policy_digest', 'TEXT'],
      ]) if (!modelTrialAttemptColumns.has(name)) this.db.exec(`ALTER TABLE workbench_model_trial_attempts ADD COLUMN ${name} ${type}`);
      const modelTrialReceiptColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_model_trial_terminal_receipts)').all().map((column) => column.name));
      if (!modelTrialReceiptColumns.has('route_assurance')) this.db.exec('ALTER TABLE workbench_model_trial_terminal_receipts ADD COLUMN route_assurance TEXT');
      const unassignedTargetColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_unassigned_targets)').all().map((column) => column.name));
      if (!unassignedTargetColumns.has('card_id')) this.db.exec('ALTER TABLE workbench_unassigned_targets ADD COLUMN card_id TEXT REFERENCES workbench_cards(id) ON DELETE SET NULL');
      if (!unassignedTargetColumns.has('revision')) this.db.exec('ALTER TABLE workbench_unassigned_targets ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)');
      if (!unassignedTargetColumns.has('attribution_question')) this.db.exec('ALTER TABLE workbench_unassigned_targets ADD COLUMN attribution_question TEXT');
      if (!unassignedTargetColumns.has('intent_json')) this.db.exec('ALTER TABLE workbench_unassigned_targets ADD COLUMN intent_json TEXT');
      const subagentColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_agent_subagent_runs)').all().map((column) => column.name));
      if (!subagentColumns.has('authorization_id')) this.db.exec("ALTER TABLE workbench_agent_subagent_runs ADD COLUMN authorization_id TEXT NOT NULL DEFAULT ''");
      const nativeTextColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_native_text_authorizations)').all().map((column) => column.name));
      if (!nativeTextColumns.has('archive_scope_digest')) this.db.exec('ALTER TABLE workbench_native_text_authorizations ADD COLUMN archive_scope_digest TEXT');
      if (!nativeTextColumns.has('allow_dsh_file_tools')) this.db.exec('ALTER TABLE workbench_native_text_authorizations ADD COLUMN allow_dsh_file_tools INTEGER NOT NULL DEFAULT 0 CHECK (allow_dsh_file_tools IN (0,1))');
      if (!nativeTextColumns.has('target_attribution_scope_digest')) this.db.exec('ALTER TABLE workbench_native_text_authorizations ADD COLUMN target_attribution_scope_digest TEXT');
      if (!nativeTextColumns.has('target_attribution_scope_json')) this.db.exec('ALTER TABLE workbench_native_text_authorizations ADD COLUMN target_attribution_scope_json TEXT');
      const managedReuseColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_managed_session_reuse_assignments)').all().map((column) => column.name));
      if (!managedReuseColumns.has('target_scope_digest')) this.db.exec('ALTER TABLE workbench_managed_session_reuse_assignments ADD COLUMN target_scope_digest TEXT');
      const managedHistoryGrantColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_managed_session_history_grants)').all().map((column) => column.name));
      if (!managedHistoryGrantColumns.has('recovery_source_json')) this.db.exec('ALTER TABLE workbench_managed_session_history_grants ADD COLUMN recovery_source_json TEXT');
      const managedChoiceColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_managed_session_execution_choices)').all().map((column) => column.name));
      if (!managedChoiceColumns.has('choice_source')) this.db.exec("ALTER TABLE workbench_managed_session_execution_choices ADD COLUMN choice_source TEXT CHECK (choice_source IS NULL OR choice_source IN ('owner','agent'))");
      if (!managedChoiceColumns.has('native_session_settings_json')) this.db.exec('ALTER TABLE workbench_managed_session_execution_choices ADD COLUMN native_session_settings_json TEXT');
      const osReceiptColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_os_action_local_receipts)').all().map((column) => column.name));
      if (!osReceiptColumns.has('session_id')) this.db.exec("ALTER TABLE workbench_os_action_local_receipts ADD COLUMN session_id TEXT NOT NULL DEFAULT ''");
    });

    const handoffColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_handoffs)').all().map((column) => column.name));
    const additions = [
      ['execution_status', "TEXT NOT NULL DEFAULT 'pending' CHECK (execution_status IN ('pending', 'starting', 'running', 'completed', 'failed', 'interrupted'))"],
      ['execution_session_id', 'TEXT'],
      ['execution_request_id', 'TEXT'],
      ['execution_source_id', 'TEXT'],
      ['execution_error', 'TEXT'],
      ['execution_diagnostic_json', 'TEXT'],
      ['execution_model_selection_json', 'TEXT'],
      ['execution_result_json', 'TEXT'],
      ['execution_telemetry_json', 'TEXT'],
      ['execution_started_at', 'TEXT'],
      ['execution_completed_at', 'TEXT'],
      ['execution_host_json', 'TEXT'],
      ['execution_prompt_intent_at', 'TEXT'],
      ['execution_prompt_intent_authorization_id', 'TEXT'],
      ['execution_prompt_intent_session_id', 'TEXT'],
      ['execution_prompt_intent_request_id', 'TEXT'],
    ];
    for (const [name, definition] of additions) {
      if (!handoffColumns.has(name)) this.db.exec(`ALTER TABLE workbench_handoffs ADD COLUMN ${name} ${definition}`);
    }
    const queueColumns = new Set(this.db.prepare('PRAGMA table_info(workbench_execution_queue)').all().map((column) => column.name));
    if (!queueColumns.has('scope_binding_sha256')) this.db.exec('ALTER TABLE workbench_execution_queue ADD COLUMN scope_binding_sha256 TEXT');
    this.db.exec('DROP INDEX IF EXISTS idx_workbench_execution_queue_single_claim');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_execution_queue_state_seq ON workbench_execution_queue(state, seq)');
    this.db.exec(`INSERT OR IGNORE INTO workbench_execution_slot_park_history
      (handoff_id,version,session_id,request_id,terminal_seq,terminal_turn,status,created_at,updated_at)
      SELECT handoff_id,version,session_id,request_id,terminal_seq,terminal_turn,status,created_at,updated_at
      FROM workbench_execution_slot_parks`);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(REWORK_ACTIVATIONS)) {
      for (const row of this.db.prepare(`SELECT receipt_id FROM ${REWORK_ACTIVATIONS} WHERE status='active'`).all()) this.stopRecoveredReworkActivation(row.receipt_id,'blocked');
    }
    this.db.prepare("UPDATE workbench_handoffs SET execution_status='interrupted', execution_error='Host 在执行完成前停止；可刷新会话状态' WHERE execution_status IN ('starting','running')").run();
    this.db.prepare(`UPDATE workbench_execution_queue SET state='queued_paused', pause_reason='Host 已重启；需用户明确继续'
      WHERE state='queued'`).run();
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_metrics_card ON workbench_metrics(card_id, updated_at); CREATE INDEX IF NOT EXISTS idx_workbench_handoffs_created ON workbench_handoffs(created_at DESC)');
    // Older handoffs acquire execution columns above, before creating the session index.
    this.transaction(() => this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_workbench_handoffs_card_created ON workbench_handoffs(card_id,created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workbench_handoffs_session_usage ON workbench_handoffs(execution_session_id)
        WHERE execution_session_id IS NOT NULL AND execution_request_id IS NOT NULL AND execution_source_id IS NULL;
    `));
  }

  migrateActiveProjectName() {
    const defaultCard = DEFAULT_CARDS.find((card) => card.id === 'dsh-workbench-default-card-v1-workbench');
    const placeholders = LEGACY_ACTIVE_PROJECT_NAMES.map(() => '?').join(',');
    const legacyCards = this.db.prepare(`SELECT id FROM workbench_cards WHERE project_name IN (${placeholders})`).all(...LEGACY_ACTIVE_PROJECT_NAMES);
    const legacyAgents = this.db.prepare(`SELECT id FROM agents WHERE project_name IN (${placeholders})`).all(...LEGACY_ACTIVE_PROJECT_NAMES);
    const legacyProgress = this.db.prepare(`SELECT project_name FROM workbench_project_progress WHERE project_name IN (${placeholders})`).all(...LEGACY_ACTIVE_PROJECT_NAMES);
    if (!legacyCards.length && !legacyAgents.length && !legacyProgress.length) return false;

    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM workbench_cards WHERE project_name=? LIMIT 1').get(ACTIVE_PROJECT_NAME)
        || this.db.prepare('SELECT 1 FROM workbench_project_progress WHERE project_name=?').get(ACTIVE_PROJECT_NAME)) {
        throw new Error('active-project-rename-destination-conflict');
      }
      if (legacyProgress.length > 1) throw new Error('active-project-rename-legacy-progress-conflict');
      const at = new Date().toISOString();
      this.db.prepare(`UPDATE workbench_cards SET project_name=? WHERE project_name IN (${placeholders})`).run(ACTIVE_PROJECT_NAME, ...LEGACY_ACTIVE_PROJECT_NAMES);
      this.db.prepare(`UPDATE workbench_cards SET title=? WHERE project_name=? AND title IN (${placeholders})`)
        .run(ACTIVE_PROJECT_NAME, ACTIVE_PROJECT_NAME, ...LEGACY_ACTIVE_PROJECT_NAMES);
      this.db.prepare(`UPDATE agents SET project_name=? WHERE project_name IN (${placeholders})`).run(ACTIVE_PROJECT_NAME, ...LEGACY_ACTIVE_PROJECT_NAMES);
      if (legacyProgress.length) this.db.prepare('UPDATE workbench_project_progress SET project_name=? WHERE project_name=?').run(ACTIVE_PROJECT_NAME, legacyProgress[0].project_name);
      if (defaultCard) {
        const row = this.db.prepare('SELECT title,description FROM workbench_cards WHERE id=? AND project_name=?').get(defaultCard.id, ACTIVE_PROJECT_NAME);
        if (row && [ACTIVE_PROJECT_NAME, ...LEGACY_ACTIVE_PROJECT_NAMES].includes(row.title)) {
          let description = row.description;
          if (description === 'AI 工作台默认项目卡片；不连接外部项目账号或数据源。') description = defaultCard.description;
          else if (description.startsWith('AI工作台独立项目；')) description = `${ACTIVE_PROJECT_NAME}${description.slice('AI工作台'.length)}`;
          this.db.prepare('UPDATE workbench_cards SET title=?,description=?,updated_at=? WHERE id=?')
            .run(defaultCard.title, description, at, defaultCard.id);
        }
      }
      for (const { id } of legacyAgents) {
        const profileRow = this.db.prepare('SELECT config_json FROM workbench_agent_profiles WHERE agent_id=?').get(id);
        if (!profileRow) continue;
        const profile = JSON.parse(profileRow.config_json);
        if (!LEGACY_ACTIVE_PROJECT_NAMES.includes(profile.projectName)) continue;
        this.db.prepare('UPDATE workbench_agent_profiles SET config_json=? WHERE agent_id=?')
          .run(JSON.stringify({ ...profile, projectName: ACTIVE_PROJECT_NAME }), id);
      }
      return true;
    });
  }

  listProjectNames() {
    return this.db.prepare(`SELECT DISTINCT project_name AS name FROM workbench_cards
      WHERE project_name IS NOT NULL AND deleted_at IS NULL AND archived_at IS NULL ORDER BY project_name`).all().map((row) => row.name);
  }

  listRegisteredOperatingProjectCardIds() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='workbench_operating_projects' AND type='table'").get()) return [];
    return this.db.prepare('SELECT card_id FROM workbench_operating_projects').all().map(row => row.card_id);
  }

  listProjectProgress() {
    const registeredIds = JSON.stringify(this.listRegisteredOperatingProjectCardIds());
    const legacy = this.db.prepare(`SELECT progress.* FROM workbench_project_progress progress
      WHERE EXISTS (SELECT 1 FROM workbench_cards card WHERE card.project_name=progress.project_name
        AND card.deleted_at IS NULL AND card.archived_at IS NULL AND card.id NOT IN (SELECT value FROM json_each(?)))
      ORDER BY progress.project_name COLLATE BINARY`).all(registeredIds);
    const operating = registeredIds === '[]' ? [] : this.db.prepare(`SELECT progress.*,card.project_name
      FROM workbench_operating_project_progress progress JOIN workbench_cards card ON card.id=progress.card_id
      WHERE card.deleted_at IS NULL AND card.archived_at IS NULL AND card.project_name IS NOT NULL
      ORDER BY card.project_name COLLATE BINARY,card.id`).all();
    return [...legacy, ...operating].map(toProjectProgress);
  }

  listTopicCandidates({ includeHandoffId = false } = {}) {
    const projection = includeHandoffId ? ', link.handoff_id' : '';
    const join = includeHandoffId ? 'LEFT JOIN workbench_topic_candidate_handoffs link ON link.candidate_id=candidate.id' : '';
    return this.db.prepare(`SELECT candidate.*${projection} FROM workbench_topic_candidates candidate
      ${join} ORDER BY candidate.updated_at DESC, candidate.id`).all()
      .map((row) => includeHandoffId ? { ...toTopicCandidate(row), handoffId: row.handoff_id } : toTopicCandidate(row));
  }

  hasModelTrialCapability() {
    try {
      const capability = this.modelTrialCapability;
      return Boolean(capability && typeof capability.authorize === 'function' && typeof capability.send === 'function'
        && typeof capability.isAvailable === 'function' && capability.isAvailable() === true);
    } catch { return false; }
  }

  setModelTrialLlmRuntime(runtime, capability = null) {
    this.modelTrialLlmRuntime = runtime && typeof runtime.listProviders === 'function' ? runtime : null;
    this.modelTrialCapability = capability;
  }

  clearModelTrialLlmRuntime(runtime, capability = this.modelTrialCapability) {
    if (this.modelTrialLlmRuntime !== runtime || this.modelTrialCapability !== capability) return;
    this.modelTrialLlmRuntime = null;
    this.modelTrialCapability = null;
  }

  invalidateModelTrialTransport() { this.modelTrialCapability?.invalidate?.(); }

  getModelTrialCostScope(preparationId) {
    const row = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(preparationId);
    if (!row || modelTrialSignature({ providerId: row.provider_id, modelId: row.model_id, currency: row.currency,
      amountCeiling: row.amount_ceiling, billingBasis: row.billing_basis }) !== row.input_signature
      || row.prompt_id !== MODEL_TRIAL_PROMPT_ID || row.prompt_text !== MODEL_TRIAL_PROMPT
      || row.request_count !== 1 || row.request_sent !== 0 || row.status !== 'preflight_blocked') return null;
    const preparation = toModelTrialPreparation(row);
    if (!preparation.controlsMaterialized || !preparation.requestPayload || preparation.requestDigest !== modelTrialDigest(preparation.requestPayload)
      || preparation.requestPayload.config.provider !== row.provider_id || preparation.requestPayload.config.model !== row.model_id
      || preparation.requestPayload.routeAssurance !== MODEL_TRIAL_ROUTE_ASSURANCE || row.route_assurance !== MODEL_TRIAL_ROUTE_ASSURANCE) return null;
    const draft = this.getLongTermModelContractDraft();
    const confirmation = activeModelTrialConditionConfirmation(this.db, row, draft?.contentDigest);
    if (!draft || !confirmation || draft.providerId !== row.provider_id) return null;
    const { requestPayload } = preparation;
    const configDigest = modelTrialDigest(requestPayload.config);
    return Object.freeze({
      preparationId: row.id, inputSignature: row.input_signature, providerId: row.provider_id, modelId: row.model_id,
      currency: row.currency, amountCeiling: row.amount_ceiling, promptId: row.prompt_id, prompt: row.prompt_text,
      requestCount: Number(row.request_count), config: requestPayload.config, messages: requestPayload.messages,
      tools: requestPayload.tools, routeAssurance: requestPayload.routeAssurance,
      requestPayload, requestDigest: preparation.requestDigest, configDigest,
      supplierName: draft.supplierName, contractContentDigest: draft.contentDigest,
      conditionConfirmationId: confirmation.id, contractChargePolicy: draft.chargePolicy, retentionPolicy: draft.retentionPolicy,
    });
  }

  getModelTrialTransportDiagnostic(preparation) {
    const base = {
      preparationId: preparation.id,
      routeStatus: 'unavailable',
      modelStatus: 'not_checked',
      credentialStatus: 'not_checked',
      providerAdapterAttested: false,
      credentialBindingAttested: false,
      upstreamSingleAttemptVerified: false,
      paidFallbackDisabled: false,
      amountCeilingSupported: false,
      trustedCostReceiptSupported: false,
      sendAvailable: false,
      blockers: [
        'provider-adapter-identity-unattested', 'model-and-credential-binding-unverified',
        'upstream-single-attempt-unverified', 'paid-fallback-disable-unverified',
        'amount-ceiling-unsupported', 'trusted-cost-receipt-unsupported',
      ],
    };
    try {
      const capabilityDiagnostic = this.modelTrialCapability?.getDiagnostic?.(preparation);
      if (capabilityDiagnostic && typeof capabilityDiagnostic === 'object') return capabilityDiagnostic;
      const providers = this.modelTrialLlmRuntime?.listProviders?.();
      if (!Array.isArray(providers) || typeof providers.then === 'function'
        || providers.some((provider) => !provider || typeof provider !== 'object' || Array.isArray(provider) || typeof provider.id !== 'string')) return base;
      return { ...base, routeStatus: providers.some((provider) => provider.id === preparation.providerId) ? 'registered' : 'not_registered' };
    } catch {
      return base;
    }
  }

  hasModelTrialReconciliationCapability() {
    try {
      if (typeof this.modelTrialCapability?.reconcile === 'function') return true;
      return this.db.prepare("SELECT preparation_id FROM workbench_model_trial_attempts WHERE status IN ('reserved','outcome_unknown')")
        .all().some(({ preparation_id }) => this.getModelTrialTerminalReceipt(preparation_id) !== null);
    } catch { return false; }
  }

  listModelTrialAttempts() {
    return this.db.prepare('SELECT preparation_id, condition_confirmation_id, contract_content_digest, status, created_at, updated_at FROM workbench_model_trial_attempts ORDER BY created_at DESC, preparation_id')
      .all().map((row) => ({ preparationId: row.preparation_id, conditionConfirmationId: row.condition_confirmation_id, contractContentDigest: row.contract_content_digest, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }));
  }

  validateModelTrialSenderAttempt(request, policy) {
    try {
      const requestFields = ['providerId', 'modelId', 'routeAssurance', 'promptId', 'prompt', 'requestCount', 'config', 'messages', 'tools', 'requestDigest', 'configDigest'];
      const input = plainRecord(request, requestFields);
      const fields = [...MODEL_TRIAL_ATTEMPT_IDENTITY_FIELDS, 'currency', 'amountCeiling', 'quotedTotal', 'requestCount', 'approvalExpiresAt', 'quoteExpiresAt', 'forceSingleRequest', 'paidFallback', 'routeAssurance', 'conditionConfirmationId', 'contractContentDigest', 'requestDigest', 'configDigest', 'costProofId', 'costProofVersion', 'costProofDigest', 'costPolicyValidUntil', 'runtimeGeneration', 'retryPolicyDigest', 'supplierName', 'destinationId', 'retentionPolicyDigest'];
      const approved = plainRecord(policy, fields);
      if (!input || !approved || Reflect.ownKeys(input).length !== requestFields.length || Reflect.ownKeys(approved).length !== fields.length
        || input.routeAssurance !== MODEL_TRIAL_ROUTE_ASSURANCE || approved.routeAssurance !== MODEL_TRIAL_ROUTE_ASSURANCE
        || input.promptId !== MODEL_TRIAL_PROMPT_ID || input.prompt !== MODEL_TRIAL_PROMPT || input.requestCount !== 1
        || input.providerId !== approved.providerId || input.modelId !== approved.modelId
        || modelTrialDigest({ routeAssurance: input.routeAssurance, config: input.config, messages: input.messages, tools: input.tools, requestCount: input.requestCount }) !== input.requestDigest
        || modelTrialDigest(modelTrialRequestPayload(input.providerId, input.modelId, input.config)) !== input.requestDigest
        || modelTrialDigest(input.config) !== input.configDigest || input.requestDigest !== approved.requestDigest || input.configDigest !== approved.configDigest
        || approved.forceSingleRequest !== true || approved.paidFallback !== false
        || !Number.isSafeInteger(approved.approvalExpiresAt) || approved.approvalExpiresAt <= Date.now()
        || !Number.isSafeInteger(approved.quoteExpiresAt) || approved.quoteExpiresAt <= Date.now()
        || !Number.isSafeInteger(approved.costPolicyValidUntil) || approved.costPolicyValidUntil <= Date.now()) return false;
      const row = this.db.prepare('SELECT * FROM workbench_model_trial_attempts WHERE id=?').get(approved.attemptId);
      if (!row || row.status !== 'reserved' || row.sender_pid !== process.pid
        || row.preparation_id !== approved.preparationId || row.approval_id !== approved.approvalId || row.quote_id !== approved.quoteId
        || createHash('sha256').update(row.input_signature).digest('hex') !== approved.inputDigest
        || row.provider_id !== approved.providerId || row.model_id !== approved.modelId || row.currency !== approved.currency
        || row.amount_ceiling !== approved.amountCeiling || row.quoted_total !== approved.quotedTotal
        || row.condition_confirmation_id !== approved.conditionConfirmationId || row.contract_content_digest !== approved.contractContentDigest
        || row.request_digest !== approved.requestDigest || row.config_digest !== approved.configDigest || row.route_assurance !== approved.routeAssurance
        || row.cost_proof_id !== approved.costProofId || row.cost_proof_version !== approved.costProofVersion
        || row.cost_proof_digest !== approved.costProofDigest || row.cost_policy_valid_until !== approved.costPolicyValidUntil
        || row.runtime_generation !== approved.runtimeGeneration || row.retry_policy_digest !== approved.retryPolicyDigest
        || row.supplier_name !== approved.supplierName || row.destination_id !== approved.destinationId
        || row.retention_policy_digest !== approved.retentionPolicyDigest
        || this.modelTrialCapability?.isPolicyCurrent?.(approved) !== true) return false;
      const preparation = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(row.preparation_id);
      const frozen = preparation ? toModelTrialPreparation(preparation) : null;
      if (!frozen?.requestPayload || frozen.requestDigest !== input.requestDigest
        || modelTrialDigest(frozen.requestPayload.config) !== input.configDigest) return false;
      const draft = this.getLongTermModelContractDraft();
      const confirmation = activeModelTrialConditionConfirmation(this.db, preparation, draft?.contentDigest);
      return Boolean(preparation && preparation.input_signature === row.input_signature && draft?.providerId === row.provider_id
        && confirmation?.id === row.condition_confirmation_id && confirmation.contractContentDigest === row.contract_content_digest);
    } catch { return false; }
  }

  recordModelTrialTerminalReceipt(request, policy, terminalKind) {
    try {
      if (!['stop', 'max-tokens'].includes(terminalKind)) return false;
      const fields = [...MODEL_TRIAL_ATTEMPT_IDENTITY_FIELDS, 'currency', 'amountCeiling', 'quotedTotal', 'requestCount', 'approvalExpiresAt', 'quoteExpiresAt', 'forceSingleRequest', 'paidFallback', 'routeAssurance', 'conditionConfirmationId', 'contractContentDigest', 'requestDigest', 'configDigest', 'costProofId', 'costProofVersion', 'costProofDigest', 'costPolicyValidUntil', 'runtimeGeneration', 'retryPolicyDigest', 'supplierName', 'destinationId', 'retentionPolicyDigest'];
      const approved = plainRecord(policy, fields);
      const requestFields = ['providerId', 'modelId', 'routeAssurance', 'promptId', 'prompt', 'requestCount', 'config', 'messages', 'tools', 'requestDigest', 'configDigest'];
      const input = plainRecord(request, requestFields);
      if (!approved || !input || Reflect.ownKeys(approved).length !== fields.length || Reflect.ownKeys(input).length !== requestFields.length
        || input.routeAssurance !== MODEL_TRIAL_ROUTE_ASSURANCE || approved.routeAssurance !== MODEL_TRIAL_ROUTE_ASSURANCE
        || input.promptId !== MODEL_TRIAL_PROMPT_ID || input.prompt !== MODEL_TRIAL_PROMPT || input.requestCount !== 1
        || input.providerId !== approved.providerId || input.modelId !== approved.modelId
        || modelTrialDigest({ routeAssurance: input.routeAssurance, config: input.config, messages: input.messages, tools: input.tools, requestCount: input.requestCount }) !== input.requestDigest
        || modelTrialDigest(modelTrialRequestPayload(input.providerId, input.modelId, input.config)) !== input.requestDigest
        || modelTrialDigest(input.config) !== input.configDigest || input.requestDigest !== approved.requestDigest || input.configDigest !== approved.configDigest
        || approved.requestCount !== 1 || approved.forceSingleRequest !== true || approved.paidFallback !== false
        || typeof approved.conditionConfirmationId !== 'string' || !approved.conditionConfirmationId
        || typeof approved.contractContentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(approved.contractContentDigest)
        || typeof approved.costProofDigest !== 'string' || !/^[a-f0-9]{64}$/.test(approved.costProofDigest)
        || typeof approved.destinationId !== 'string' || !approved.destinationId) return false;
      const binding = {
        attemptId: approved.attemptId, preparationId: approved.preparationId, approvalId: approved.approvalId,
        quoteId: approved.quoteId, inputDigest: approved.inputDigest, providerId: approved.providerId,
        modelId: approved.modelId, currency: approved.currency, amountCeiling: approved.amountCeiling,
        quotedTotal: approved.quotedTotal, conditionConfirmationId: approved.conditionConfirmationId,
        contractContentDigest: approved.contractContentDigest, requestDigest: approved.requestDigest, configDigest: approved.configDigest,
        routeAssurance: approved.routeAssurance,
        costProofId: approved.costProofId, costProofVersion: approved.costProofVersion, costProofDigest: approved.costProofDigest,
        costPolicyValidUntil: approved.costPolicyValidUntil, runtimeGeneration: approved.runtimeGeneration,
        retryPolicyDigest: approved.retryPolicyDigest, supplierName: approved.supplierName, destinationId: approved.destinationId,
        retentionPolicyDigest: approved.retentionPolicyDigest, terminalKind,
      };
      const receiptId = randomUUID();
      const evidenceId = `local-model-trial:${receiptId}`;
      const recordedAt = new Date().toISOString();
      const bindingDigest = modelTrialLocalReceiptBinding({ ...binding, evidenceId, recordedAt });
      return this.transaction(() => {
        const current = this.db.prepare('SELECT * FROM workbench_model_trial_attempts WHERE id=?').get(binding.attemptId);
        if (!current || current.status !== 'reserved' || current.sender_pid !== process.pid
          || current.preparation_id !== binding.preparationId || current.approval_id !== binding.approvalId || current.quote_id !== binding.quoteId
          || createHash('sha256').update(current.input_signature).digest('hex') !== binding.inputDigest
          || current.provider_id !== binding.providerId || current.model_id !== binding.modelId || current.currency !== binding.currency
          || current.amount_ceiling !== binding.amountCeiling || current.quoted_total !== binding.quotedTotal
          || current.condition_confirmation_id !== binding.conditionConfirmationId || current.contract_content_digest !== binding.contractContentDigest
          || current.request_digest !== binding.requestDigest || current.config_digest !== binding.configDigest || current.route_assurance !== binding.routeAssurance
          || current.cost_proof_id !== binding.costProofId || current.cost_proof_version !== binding.costProofVersion
          || current.cost_proof_digest !== binding.costProofDigest || current.cost_policy_valid_until !== binding.costPolicyValidUntil
          || current.runtime_generation !== binding.runtimeGeneration || current.retry_policy_digest !== binding.retryPolicyDigest
          || current.supplier_name !== binding.supplierName || current.destination_id !== binding.destinationId
          || current.retention_policy_digest !== binding.retentionPolicyDigest) return false;
        this.db.prepare(`INSERT INTO workbench_model_trial_terminal_receipts
          (receipt_id,attempt_id,preparation_id,approval_id,quote_id,input_digest,provider_id,model_id,currency,amount_ceiling,quoted_total,condition_confirmation_id,contract_content_digest,request_digest,config_digest,route_assurance,cost_proof_id,cost_proof_version,cost_proof_digest,cost_policy_valid_until,runtime_generation,retry_policy_digest,supplier_name,destination_id,retention_policy_digest,terminal_kind,evidence_id,binding_digest,recorded_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(receiptId, binding.attemptId, binding.preparationId, binding.approvalId,
          binding.quoteId, binding.inputDigest, binding.providerId, binding.modelId, binding.currency, binding.amountCeiling,
          binding.quotedTotal, binding.conditionConfirmationId, binding.contractContentDigest, binding.requestDigest, binding.configDigest, binding.routeAssurance,
          binding.costProofId, binding.costProofVersion, binding.costProofDigest, binding.costPolicyValidUntil, binding.runtimeGeneration,
          binding.retryPolicyDigest, binding.supplierName, binding.destinationId, binding.retentionPolicyDigest,
          terminalKind, evidenceId, bindingDigest, recordedAt);
        return true;
      });
    } catch { return false; }
  }

  getModelTrialTerminalReceipt(preparationId) {
    const row = this.db.prepare('SELECT * FROM workbench_model_trial_terminal_receipts WHERE preparation_id=?').get(preparationId);
    if (!row) return null;
    const attempt = this.db.prepare('SELECT * FROM workbench_model_trial_attempts WHERE id=?').get(row.attempt_id);
    if (!attempt) return null;
    const identity = modelTrialAttemptIdentity({ attemptId: attempt.id, preparationId: attempt.preparation_id, approvalId: attempt.approval_id, quoteId: attempt.quote_id, inputSignature: attempt.input_signature, providerId: attempt.provider_id, modelId: attempt.model_id });
    const result = {
      ...identity, currency: row.currency, amountCeiling: row.amount_ceiling, quotedTotal: row.quoted_total,
      conditionConfirmationId: row.condition_confirmation_id, contractContentDigest: row.contract_content_digest,
      requestDigest: row.request_digest, configDigest: row.config_digest, routeAssurance: row.route_assurance, costProofId: row.cost_proof_id,
      costProofVersion: row.cost_proof_version, costProofDigest: row.cost_proof_digest,
      costPolicyValidUntil: row.cost_policy_valid_until, runtimeGeneration: row.runtime_generation,
      retryPolicyDigest: row.retry_policy_digest, supplierName: row.supplier_name, destinationId: row.destination_id,
      retentionPolicyDigest: row.retention_policy_digest,
      terminalKind: row.terminal_kind, evidenceId: row.evidence_id, bindingDigest: row.binding_digest, recordedAt: row.recorded_at,
    };
    if (row.attempt_id !== attempt.id || row.preparation_id !== attempt.preparation_id || row.approval_id !== attempt.approval_id
      || row.quote_id !== attempt.quote_id || row.input_digest !== identity.inputDigest || row.provider_id !== attempt.provider_id
      || row.model_id !== attempt.model_id || row.currency !== attempt.currency || row.amount_ceiling !== attempt.amount_ceiling
      || row.quoted_total !== attempt.quoted_total || row.condition_confirmation_id !== attempt.condition_confirmation_id
      || row.contract_content_digest !== attempt.contract_content_digest || !['stop', 'max-tokens'].includes(row.terminal_kind)
      || row.request_digest !== attempt.request_digest || row.config_digest !== attempt.config_digest || row.route_assurance !== attempt.route_assurance
      || row.cost_proof_id !== attempt.cost_proof_id || row.cost_proof_version !== attempt.cost_proof_version
      || row.cost_proof_digest !== attempt.cost_proof_digest || row.cost_policy_valid_until !== attempt.cost_policy_valid_until
      || row.runtime_generation !== attempt.runtime_generation || row.retry_policy_digest !== attempt.retry_policy_digest
      || row.supplier_name !== attempt.supplier_name || row.destination_id !== attempt.destination_id
      || row.retention_policy_digest !== attempt.retention_policy_digest
      || row.binding_digest !== modelTrialLocalReceiptBinding(result) || row.evidence_id !== `local-model-trial:${row.receipt_id}`) return null;
    return result;
  }

  listModelTrialConditionConfirmations() {
    return this.db.prepare('SELECT * FROM workbench_model_trial_condition_confirmations ORDER BY confirmed_at DESC, id').all().map(toModelTrialConditionConfirmation);
  }

  confirmModelTrialConditions(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
      || Reflect.ownKeys(input).length !== 2 || !Object.hasOwn(input, 'preparationId') || !Object.hasOwn(input, 'expectedContractContentDigest')) {
      throw new Error('invalid-model-trial-condition-confirmation');
    }
    const preparationId = Object.getOwnPropertyDescriptor(input, 'preparationId')?.value;
    const expectedDigest = Object.getOwnPropertyDescriptor(input, 'expectedContractContentDigest')?.value;
    if (typeof preparationId !== 'string' || !preparationId.trim()
      || typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
      throw new Error('invalid-model-trial-condition-confirmation');
    }
    return this.transaction(() => {
      const preparation = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(preparationId);
      if (!preparation || preparation.status !== 'preflight_blocked' || preparation.request_sent !== 0
        || !/^[a-f0-9]{64}$/.test(preparation.request_digest ?? '')) {
        throw new Error('model-trial-preparation-not-confirmable');
      }
      if (this.db.prepare('SELECT 1 FROM workbench_model_trial_attempts WHERE preparation_id=?').get(preparationId)) throw new Error('model-trial-preparation-already-consumed');
      const draft = this.getLongTermModelContractDraft();
      if (!draft || draft.contentDigest !== expectedDigest || draft.providerId !== preparation.provider_id) throw new Error('model-trial-condition-digest-mismatch');
      const existing = activeModelTrialConditionConfirmation(this.db, preparation, expectedDigest);
      if (existing) return existing;
      const now = new Date().toISOString();
      const row = {
        id: randomUUID(), preparation_id: preparation.id, input_signature: preparation.input_signature,
        provider_id: preparation.provider_id, request_digest: preparation.request_digest,
        contract_content_digest: expectedDigest, confirmed_at: now, revoked_at: null,
      };
      this.db.prepare(`INSERT INTO workbench_model_trial_condition_confirmations
        (id,preparation_id,input_signature,provider_id,request_digest,contract_content_digest,confirmed_at,revoked_at) VALUES (?,?,?,?,?,?,?,NULL)`)
        .run(row.id, row.preparation_id, row.input_signature, row.provider_id, row.request_digest, row.contract_content_digest, row.confirmed_at);
      return toModelTrialConditionConfirmation(row);
    });
  }

  revokeModelTrialConditionConfirmation(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
      || Reflect.ownKeys(input).length !== 1 || !Object.hasOwn(input, 'confirmationId')) throw new Error('invalid-model-trial-condition-revocation');
    const confirmationId = Object.getOwnPropertyDescriptor(input, 'confirmationId')?.value;
    if (typeof confirmationId !== 'string' || !confirmationId.trim()) throw new Error('invalid-model-trial-condition-revocation');
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM workbench_model_trial_condition_confirmations WHERE id=?').get(confirmationId);
      if (!row) throw new Error('model-trial-condition-confirmation-not-found');
      if (row.revoked_at) return toModelTrialConditionConfirmation(row);
      this.db.prepare('UPDATE workbench_model_trial_condition_confirmations SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(new Date().toISOString(), confirmationId);
      return toModelTrialConditionConfirmation(this.db.prepare('SELECT * FROM workbench_model_trial_condition_confirmations WHERE id=?').get(confirmationId));
    });
  }

  listModelTrialPreparations() {
    return this.db.prepare('SELECT * FROM workbench_model_trial_preparations ORDER BY created_at DESC, id').all().map(toModelTrialPreparation);
  }
  getLongTermModelContractDraft() {
    return toLongTermModelContractDraft(this.db.prepare('SELECT * FROM workbench_long_term_model_contract_draft WHERE singleton=1').get());
  }

  materializeModelTrialRequest(preparationId, inputSignature, expectedRequestDigest, config) {
    const row = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(preparationId);
    if (!row || row.input_signature !== inputSignature || row.status !== 'preflight_blocked' || row.request_sent !== 0
      || modelTrialSignature({ providerId: row.provider_id, modelId: row.model_id, currency: row.currency,
        amountCeiling: row.amount_ceiling, billingBasis: row.billing_basis }) !== inputSignature
      || !/^[a-f0-9]{64}$/.test(expectedRequestDigest)) throw new Error('model-trial-preparation-stale');
    const currentSnapshot = toModelTrialPreparation(row);
    if (!currentSnapshot.requestPayload || config?.temperature !== currentSnapshot.config.temperature
      || config?.maxTokens !== currentSnapshot.config.maxTokens) throw new Error('model-trial-fixed-controls-changed');
    const payload = modelTrialRequestPayload(row.provider_id, row.model_id, config);
    const requestDigest = modelTrialDigest(payload);
    return this.transaction(() => {
      const current = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(preparationId);
      const currentPreparation = current ? toModelTrialPreparation(current) : null;
      if (!current || current.input_signature !== inputSignature || current.status !== 'preflight_blocked' || current.request_sent !== 0
        || currentPreparation?.requestDigest !== expectedRequestDigest
        || this.db.prepare('SELECT 1 FROM workbench_model_trial_attempts WHERE preparation_id=?').get(preparationId)) {
        throw new Error('model-trial-preparation-stale');
      }
      if (currentPreparation.requestDigest === requestDigest && currentPreparation.controlsMaterialized) return currentPreparation;
      const now = new Date().toISOString();
      if (currentPreparation.requestDigest !== requestDigest) {
        this.db.prepare(`UPDATE workbench_model_trial_condition_confirmations SET revoked_at=?
          WHERE preparation_id=? AND revoked_at IS NULL`).run(now, preparationId);
      }
      this.db.prepare(`UPDATE workbench_model_trial_preparations SET request_config_json=?,request_payload_json=?,request_digest=?,controls_materialized=1
        WHERE id=? AND input_signature=? AND request_digest=?`)
        .run(JSON.stringify(payload.config), JSON.stringify(payload), requestDigest, preparationId, inputSignature, expectedRequestDigest);
      return toModelTrialPreparation(this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(preparationId));
    });
  }

  saveLongTermModelContractDraft(input) {
    const draft = normalizeLongTermModelContractDraft(input);
    const { supplierName, providerId, chargePolicy, retentionPolicy, expectedContentDigest } = draft;
    const contentDigest = createHash('sha256').update(longTermModelContractFingerprintPayload(draft), 'utf8').digest('hex');
    return this.transaction(() => {
      const current = this.getLongTermModelContractDraft();
      if (current?.contentDigest === contentDigest) return current;
      if (Object.hasOwn(draft, 'expectedContentDigest') && (current?.contentDigest ?? null) !== expectedContentDigest) {
        throw new Error('long-term-model-contract-version-conflict');
      }
      if (current?.contentDigest !== contentDigest) {
        this.db.prepare(`UPDATE workbench_model_trial_condition_confirmations SET revoked_at=?
          WHERE revoked_at IS NULL AND contract_content_digest<>?`).run(new Date().toISOString(), contentDigest);
      }
      this.db.prepare(`INSERT INTO workbench_long_term_model_contract_draft
        (singleton,supplier_name,provider_id,charge_policy,retention_policy,updated_at)
        VALUES (1,?,?,?,?,?)
        ON CONFLICT(singleton) DO UPDATE SET supplier_name=excluded.supplier_name,
          provider_id=excluded.provider_id, charge_policy=excluded.charge_policy,
          retention_policy=excluded.retention_policy, updated_at=excluded.updated_at`)
        .run(supplierName, providerId, chargePolicy, retentionPolicy, new Date().toISOString());
      return this.getLongTermModelContractDraft();
    });
  }

  prepareArchiveDrillJournal(record) { prepareArchiveDrillJournal(this.db, record); }
  completeArchiveDrillJournal(sessionId, operation) { completeArchiveDrillJournal(this.db, sessionId, operation); }
  listPreparedArchiveDrillJournal() { return listPreparedArchiveDrillJournal(this.db); }
  getSyntheticArchiveDrill() { return this.syntheticArchiveDrill.getCurrent(); }
  startSyntheticArchiveDrill() { return this.syntheticArchiveDrill.start(); }
  reviewSyntheticArchiveDrill(input) { return this.syntheticArchiveDrill.review(input); }
  confirmSyntheticArchiveDrill(input) { return this.syntheticArchiveDrill.confirm(input); }
  rollbackSyntheticArchiveDrill(input) { return this.syntheticArchiveDrill.rollback(input); }
  getSyntheticReadMetadata() { return this.syntheticReadBroker.getMetadata(); }
  issueSyntheticReadGrant(input) { this.syntheticReadBroker.issue(input); return this.syntheticReadBroker.getMetadata(); }
  readSyntheticResource(input) {
    const approved = this.syntheticReadBroker.read(input);
    if (!this.syntheticReadSource) return approved;
    const authorization = Object.freeze({
      grantId: approved.grantId,
      projectId: approved.projectId,
      resourceId: approved.resourceId,
      action: 'read',
    });
    return this.#readSyntheticFromTrustedSource(authorization, approved);
  }

  async #readSyntheticFromTrustedSource(authorization, approved) {
    const signal = this.syntheticReadBroker.readSignal(authorization);
    let bytes;
    let onAbort = null;
    try {
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('synthetic-read-source-untrusted'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      const sourceRead = Promise.resolve().then(() => {
        this.syntheticReadBroker.read(authorization);
        return this.syntheticReadSource.read(authorization.resourceId, { signal });
      });
      bytes = await Promise.race([sourceRead, cancelled]);
    } catch {
      try { this.syntheticReadBroker.read(authorization); }
      catch (reason) { throw reason; }
      throw new Error('synthetic-read-source-untrusted');
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    const current = this.syntheticReadBroker.read(authorization);
    let content;
    try {
      if (!(bytes instanceof Uint8Array)) throw new Error();
      const buffer = Buffer.from(bytes);
      if (!buffer.equals(Buffer.from(approved.content, 'utf8'))) throw new Error();
      content = buffer.toString('utf8');
    } catch {
      throw new Error('synthetic-read-source-untrusted');
    }
    return { ...current, content };
  }
  revokeSyntheticReadGrant(input) { this.syntheticReadBroker.revoke(input); return this.syntheticReadBroker.getMetadata(); }
  getSyntheticOfflineTrial() { return this.syntheticOfflineTrial.getCurrent(); }
  runSyntheticOfflineTrial(input) { return this.syntheticOfflineTrial.run(input); }

  prepareModelTrial(input) {
    const params = prepareModelTrial(input);
    const signature = modelTrialSignature(params);
    const requestPayload = modelTrialRequestPayload(params.providerId, params.modelId);
    const requestDigest = modelTrialDigest(requestPayload);
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE input_signature=?').get(signature);
      if (existing) return toModelTrialPreparation(existing);
      const createdAt = new Date().toISOString();
      const record = createBlockedModelTrial(params, { id: randomUUID(), createdAt });
      this.db.prepare(`INSERT INTO workbench_model_trial_preparations
        (id,input_signature,provider_id,model_id,currency,amount_ceiling,billing_basis,billing_basis_status,prompt_id,prompt_text,request_config_json,request_payload_json,request_digest,route_assurance,request_count,status,blockers_json,request_sent,created_at)
        VALUES (?,?,?,?,?,?,?,'unverified',?,?,?,?,?,?,1,'preflight_blocked',?,0,?)`)
        .run(record.id, signature, record.providerId, record.modelId, record.currency, record.amountCeiling, record.billingBasis, record.promptId, record.prompt,
          JSON.stringify(requestPayload.config), JSON.stringify(requestPayload), requestDigest, requestPayload.routeAssurance, JSON.stringify(record.blockers), createdAt);
      return toModelTrialPreparation(this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(record.id));
    });
  }

  async runPreparedModelTrialOnce(preparationId) {
    if (typeof preparationId !== 'string' || !preparationId.trim()) throw new Error('invalid-model-trial-preparation-id');
    const capability = this.modelTrialCapability;
    if (!capability || typeof capability.authorize !== 'function' || typeof capability.send !== 'function') {
      throw new Error('model-trial-capability-unavailable');
    }
    if (typeof capability.isAvailable !== 'function' || capability.isAvailable() !== true) throw new Error('model-trial-capability-unavailable');
    const row = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(preparationId);
    if (!row) throw new Error('model-trial-preparation-not-found');
    const signature = modelTrialSignature({
      providerId: row.provider_id, modelId: row.model_id, currency: row.currency,
      amountCeiling: row.amount_ceiling, billingBasis: row.billing_basis,
    });
    if (signature !== row.input_signature || row.prompt_id !== MODEL_TRIAL_PROMPT_ID || row.prompt_text !== MODEL_TRIAL_PROMPT
      || !toModelTrialPreparation(row).requestPayload || row.status !== 'preflight_blocked' || row.request_count !== 1 || row.request_sent !== 0) {
      throw new Error('model-trial-preparation-invalid');
    }
    const conditionDraft = this.getLongTermModelContractDraft();
    const conditionConfirmation = activeModelTrialConditionConfirmation(this.db, row, conditionDraft?.contentDigest);
    if (!conditionDraft || conditionDraft.providerId !== row.provider_id || !conditionConfirmation) {
      throw new Error('model-trial-condition-confirmation-required');
    }
    const scope = this.getModelTrialCostScope(row.id);
    if (!scope) throw new Error('model-trial-preparation-request-unavailable');
    let approvalResult;
    try { approvalResult = capability.authorize(scope); } catch { throw new Error('model-trial-authorization-denied'); }
    const approval = snapshotModelTrialApproval(approvalResult);
    if (approval === ASYNC_MODEL_TRIAL_APPROVAL) throw new Error('model-trial-authorization-must-be-synchronous');
    if (!validModelTrialApproval(approval, scope)) throw new Error('model-trial-authorization-invalid');
    if (typeof capability.validateApproval !== 'function' || capability.validateApproval(approval, scope) !== true) throw new Error('model-trial-cost-proof-invalid');
    if (modelTrialApprovalExpired(approval)) throw new Error('model-trial-approval-expired');

    const timestamp = new Date().toISOString();
    const attemptId = randomUUID();
    try {
      const reserved = this.transaction(() => {
        if (modelTrialApprovalExpired(approval)) throw new Error('model-trial-approval-expired');
        if (capability.validateApproval(approval, scope) !== true) throw new Error('model-trial-cost-proof-changed');
        const currentPreparation = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(row.id);
        const currentDraft = this.getLongTermModelContractDraft();
        const currentConfirmation = activeModelTrialConditionConfirmation(this.db, currentPreparation, currentDraft?.contentDigest);
        if (!currentPreparation || !currentDraft || currentDraft.providerId !== row.provider_id
          || currentPreparation.input_signature !== row.input_signature || currentConfirmation?.id !== conditionConfirmation.id) {
          throw new Error('model-trial-condition-confirmation-changed');
        }
        const consumed = this.db.prepare('SELECT 1 FROM workbench_model_trial_attempts WHERE preparation_id=? OR approval_id=? LIMIT 1').get(row.id, approval.approvalId);
        if (consumed) throw new Error('model-trial-already-consumed');
        const active = this.db.prepare("SELECT 1 FROM workbench_model_trial_attempts WHERE status='reserved' LIMIT 1").get();
        if (active) throw new Error('model-trial-slot-busy');
        return this.db.prepare(`INSERT INTO workbench_model_trial_attempts
          (id,preparation_id,approval_id,quote_id,input_signature,provider_id,model_id,currency,amount_ceiling,quoted_total,
            condition_confirmation_id,contract_content_digest,request_digest,config_digest,route_assurance,cost_proof_id,cost_proof_version,cost_proof_digest,
            cost_policy_valid_until,runtime_generation,retry_policy_digest,supplier_name,destination_id,retention_policy_digest,status,sender_pid,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
          .run(attemptId, row.id, approval.approvalId, approval.quoteId, row.input_signature, row.provider_id, row.model_id,
            row.currency, row.amount_ceiling, approval.quotedTotal, conditionConfirmation.id, conditionConfirmation.contractContentDigest,
            approval.requestDigest, approval.configDigest, approval.routeAssurance, approval.costProofId, approval.costProofVersion, approval.costProofDigest,
            approval.costPolicyValidUntil, approval.runtimeGeneration, approval.retryPolicyDigest, approval.supplierName,
            approval.destinationId, approval.retentionPolicyDigest, 'reserved', process.pid, timestamp, timestamp);
      });
      if (Number(reserved.changes) !== 1) throw new Error('model-trial-already-consumed');
    } catch (error) {
      if (error?.message === 'model-trial-already-consumed' || error?.message === 'model-trial-slot-busy'
        || error?.message === 'model-trial-approval-expired' || error?.message === 'model-trial-condition-confirmation-changed') throw error;
      throw new Error('model-trial-reservation-failed');
    }

    const request = Object.freeze({
      providerId: row.provider_id, modelId: row.model_id, routeAssurance: scope.requestPayload.routeAssurance, promptId: MODEL_TRIAL_PROMPT_ID,
      prompt: MODEL_TRIAL_PROMPT, requestCount: 1,
      config: scope.config, messages: scope.messages, tools: scope.tools,
      requestDigest: scope.requestDigest, configDigest: scope.configDigest,
    });
    const attemptIdentity = modelTrialAttemptIdentity({
      attemptId, preparationId: row.id, approvalId: approval.approvalId, quoteId: approval.quoteId,
      inputSignature: row.input_signature, providerId: row.provider_id, modelId: row.model_id,
    });
    const transportPolicy = Object.freeze({
      ...attemptIdentity, currency: row.currency,
      amountCeiling: row.amount_ceiling, quotedTotal: approval.quotedTotal, requestCount: 1,
      approvalExpiresAt: approval.approvalExpiresAt, quoteExpiresAt: approval.quoteExpiresAt,
      forceSingleRequest: true, paidFallback: false, routeAssurance: approval.routeAssurance,
      conditionConfirmationId: conditionConfirmation.id, contractContentDigest: conditionConfirmation.contractContentDigest,
      requestDigest: approval.requestDigest, configDigest: approval.configDigest,
      costProofId: approval.costProofId, costProofVersion: approval.costProofVersion,
      costProofDigest: approval.costProofDigest, costPolicyValidUntil: approval.costPolicyValidUntil,
      runtimeGeneration: approval.runtimeGeneration, retryPolicyDigest: approval.retryPolicyDigest,
      supplierName: approval.supplierName, destinationId: approval.destinationId, retentionPolicyDigest: approval.retentionPolicyDigest,
    });
    const preSendGate = this.transaction(() => {
      if (modelTrialApprovalExpired(approval)) return 'approval-expired';
      const currentPreparation = this.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(row.id);
      const currentDraft = this.getLongTermModelContractDraft();
      const currentConfirmation = activeModelTrialConditionConfirmation(this.db, currentPreparation, currentDraft?.contentDigest);
      if (!currentPreparation || !currentDraft || currentDraft.providerId !== row.provider_id
        || currentPreparation.input_signature !== row.input_signature || currentConfirmation?.id !== conditionConfirmation.id) return 'condition-changed';
      return null;
    });
    if (preSendGate) {
      let removed = false;
      try {
        const result = this.transaction(() => this.db.prepare("DELETE FROM workbench_model_trial_attempts WHERE id=? AND preparation_id=? AND approval_id=? AND condition_confirmation_id=? AND contract_content_digest=? AND sender_pid=? AND status='reserved'")
          .run(attemptId, row.id, approval.approvalId, conditionConfirmation.id, conditionConfirmation.contractContentDigest, process.pid));
        removed = Number(result.changes) === 1;
      } catch {}
      if (!removed) throw new Error(preSendGate === 'approval-expired' ? 'model-trial-expired-before-send-cleanup-failed' : 'model-trial-condition-cleanup-failed');
      if (preSendGate === 'approval-expired') throw new Error('model-trial-approval-expired-before-send');
      throw new Error('model-trial-condition-changed-before-send');
    }
    pendingModelTrialAttemptIds.add(attemptId);
    let nextStatus = 'outcome_unknown';
    try {
      try {
        const receipt = await capability.send(request, transportPolicy);
        const fields = [...MODEL_TRIAL_ATTEMPT_IDENTITY_FIELDS, 'accepted'];
        const proof = plainRecord(receipt, fields);
        if (proof && Reflect.ownKeys(proof).length === fields.length && proof.accepted === true
          && MODEL_TRIAL_ATTEMPT_IDENTITY_FIELDS.every((field) => proof[field] === attemptIdentity[field])) nextStatus = 'transport_accepted';
      } catch { /* A failed transport call has an unknown outcome and is never retried. */ }
      try {
        const updated = this.db.prepare("UPDATE workbench_model_trial_attempts SET status=?,updated_at=? WHERE id=? AND status='reserved'").run(nextStatus, new Date().toISOString(), attemptId);
        if (Number(updated.changes) !== 1) {
          const current = this.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE id=?').get(attemptId);
          nextStatus = current?.status ?? 'outcome_unknown';
        }
      } catch {
        nextStatus = 'outcome_unknown';
      }
      return { preparationId: row.id, approvalId: approval.approvalId, status: nextStatus };
    } finally {
      pendingModelTrialAttemptIds.delete(attemptId);
    }
  }

  async reconcileModelTrialAttempt(preparationId) {
    if (typeof preparationId !== 'string' || !preparationId.trim()) throw new Error('invalid-model-trial-preparation-id');
    const row = this.db.prepare('SELECT * FROM workbench_model_trial_attempts WHERE preparation_id=?').get(preparationId);
    if (!row) throw new Error('model-trial-attempt-not-found');
    if (!['reserved', 'outcome_unknown'].includes(row.status)) throw new Error('model-trial-attempt-already-settled');
    if (pendingModelTrialAttemptIds.has(row.id)) return { preparationId: row.preparation_id, status: row.status };
    if (row.status === 'reserved' && row.sender_pid != null && row.sender_pid !== process.pid) {
      if (!Number.isSafeInteger(row.sender_pid) || row.sender_pid < 1) return { preparationId: row.preparation_id, status: 'reserved' };
      try { process.kill(row.sender_pid, 0); return { preparationId: row.preparation_id, status: 'reserved' }; }
      catch (error) { if (error?.code !== 'ESRCH') return { preparationId: row.preparation_id, status: 'reserved' }; }
    }
    const localReceipt = this.getModelTrialTerminalReceipt(preparationId);
    if (localReceipt) {
      const reconciledAt = new Date().toISOString();
      try {
        const status = this.transaction(() => {
          const currentReceipt = this.getModelTrialTerminalReceipt(preparationId);
          if (!currentReceipt || currentReceipt.evidenceId !== localReceipt.evidenceId || currentReceipt.bindingDigest !== localReceipt.bindingDigest
            || currentReceipt.attemptId !== row.id || currentReceipt.preparationId !== row.preparation_id
            || currentReceipt.approvalId !== row.approval_id || currentReceipt.quoteId !== row.quote_id
            || currentReceipt.inputDigest !== createHash('sha256').update(row.input_signature).digest('hex')
            || currentReceipt.providerId !== row.provider_id || currentReceipt.modelId !== row.model_id
            || currentReceipt.requestDigest !== row.request_digest || currentReceipt.configDigest !== row.config_digest
            || currentReceipt.costProofDigest !== row.cost_proof_digest || currentReceipt.runtimeGeneration !== row.runtime_generation) throw new Error('model-trial-reconciliation-conflict');
          const updated = this.db.prepare("UPDATE workbench_model_trial_attempts SET status='transport_accepted',updated_at=? WHERE id=? AND preparation_id=? AND approval_id=? AND quote_id=? AND input_signature=? AND provider_id=? AND model_id=? AND status=?")
            .run(reconciledAt, row.id, row.preparation_id, row.approval_id, row.quote_id, row.input_signature, row.provider_id, row.model_id, row.status);
          if (Number(updated.changes) !== 1) throw new Error('model-trial-reconciliation-conflict');
          this.db.prepare('INSERT INTO workbench_model_trial_reconciliation_audit (attempt_id,evidence_id,reconciled_at) VALUES (?,?,?)')
            .run(row.id, localReceipt.evidenceId, reconciledAt);
          return 'transport_accepted';
        });
        return { preparationId: row.preparation_id, status };
      } catch (error) {
        if (error?.message === 'model-trial-reconciliation-conflict') throw error;
        throw new Error('model-trial-reconciliation-storage-failed');
      }
    }
    let capability; let reconcile;
    try { capability = this.modelTrialCapability; reconcile = capability?.reconcile; } catch {}
    if (!capability || typeof reconcile !== 'function') throw new Error('model-trial-reconciliation-unavailable');
    const scope = modelTrialAttemptIdentity({
      attemptId: row.id, preparationId: row.preparation_id, approvalId: row.approval_id, quoteId: row.quote_id,
      inputSignature: row.input_signature, providerId: row.provider_id, modelId: row.model_id,
    });
    let raw;
    try { raw = await reconcile.call(capability, scope); } catch { raw = null; }
    const fields = [...MODEL_TRIAL_ATTEMPT_IDENTITY_FIELDS, 'status', 'evidenceId'];
    let proof;
    try { proof = plainRecord(raw, fields); } catch { proof = null; }
    if (!proof || Reflect.ownKeys(proof).length !== fields.length || proof.status !== 'transport_accepted'
      || MODEL_TRIAL_ATTEMPT_IDENTITY_FIELDS.some((field) => proof[field] !== scope[field])
      || typeof proof.evidenceId !== 'string' || proof.evidenceId !== proof.evidenceId.trim()
      || proof.evidenceId.length < 1 || proof.evidenceId.length > 200 || /[\u0000-\u001f\u007f]/.test(proof.evidenceId)) {
      const current = this.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE id=?').get(row.id);
      if (!current) throw new Error('model-trial-attempt-not-found');
      if (current.status !== row.status) {
        if (['outcome_unknown', 'transport_accepted'].includes(current.status)) throw new Error('model-trial-attempt-already-settled');
        throw new Error('model-trial-reconciliation-conflict');
      }
      return { preparationId: row.preparation_id, status: current.status };
    }
    const reconciledAt = new Date().toISOString();
    try {
      const status = this.transaction(() => {
        const updated = this.db.prepare("UPDATE workbench_model_trial_attempts SET status='transport_accepted',updated_at=? WHERE id=? AND preparation_id=? AND approval_id=? AND quote_id=? AND input_signature=? AND provider_id=? AND model_id=? AND status=?").run(reconciledAt, row.id, row.preparation_id, row.approval_id, row.quote_id, row.input_signature, row.provider_id, row.model_id, row.status);
        if (Number(updated.changes) !== 1) {
          const current = this.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE id=?').get(row.id);
          if (!current) throw new Error('model-trial-attempt-not-found');
          if (['outcome_unknown', 'transport_accepted'].includes(current.status)) throw new Error('model-trial-attempt-already-settled');
          throw new Error('model-trial-reconciliation-conflict');
        }
        this.db.prepare('INSERT INTO workbench_model_trial_reconciliation_audit (attempt_id,evidence_id,reconciled_at) VALUES (?,?,?)').run(row.id, proof.evidenceId, reconciledAt);
        return 'transport_accepted';
      });
      return { preparationId: row.preparation_id, status };
    } catch (error) {
      if (['model-trial-attempt-not-found', 'model-trial-attempt-already-settled', 'model-trial-reconciliation-conflict'].includes(error?.message)) throw error;
      throw new Error('model-trial-reconciliation-storage-failed');
    }
  }

  hasPublicTopicSearchCapability() {
    try {
      const capability = this.publicTopicSearchCapability;
      if (!capability || typeof capability.authorize !== 'function' || typeof capability.search !== 'function') return false;
      return typeof capability.isAvailable === 'function' ? capability.isAvailable() === true : true;
    } catch { return false; }
  }

  async searchPublicTopicOnce(input, trustedHooks = null) {
    if (this.closed) throw new Error('public-topic-store-closed');
    if (trustedHooks !== null && (!trustedHooks || typeof trustedHooks !== 'object' || Array.isArray(trustedHooks)
      || Reflect.ownKeys(trustedHooks).length !== 1 || typeof trustedHooks.assertCurrent !== 'function')) throw new Error('invalid-public-topic-search-hooks');
    let request;
    try { request = plainRecord(input, ['topic', 'approvalId']); }
    catch { throw new Error('invalid-public-topic-search-request'); }
    if (!request || (Reflect.ownKeys(request).length !== 1 && Reflect.ownKeys(request).length !== 2)
      || typeof request.topic !== 'string' || !request.topic.trim() || request.topic.trim().length > 120
      || (request.approvalId !== undefined && (typeof request.approvalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u.test(request.approvalId)))) {
      throw new Error('invalid-public-topic-search-request');
    }
    const topic = request.topic.trim();
    if (!this.hasPublicTopicSearchCapability()) throw new Error('public-topic-search-unavailable');
    const capability = this.publicTopicSearchCapability;
    let authorize; let search;
    try { authorize = capability?.authorize; search = capability?.search; }
    catch { throw new Error('public-topic-search-unavailable'); }
    if (!capability || typeof authorize !== 'function' || typeof search !== 'function') {
      throw new Error('public-topic-search-unavailable');
    }
    let approval;
    try { approval = authorize.call(capability, { topic, ...(request.approvalId ? { approvalId: request.approvalId } : {}) }); }
    catch { throw new Error('public-topic-search-not-approved'); }
    let approved;
    let authorizedHosts;
    try {
      if (isPromise(approval)) { Promise.prototype.then.call(approval, undefined, () => {}); throw new Error('not-approved'); }
      const approvalFields = ['approvalId', 'topic', 'providerId', 'allowedHosts', 'expiresAt', 'inputClass'];
      approved = plainRecord(approval, approvalFields);
      if (!approved || Reflect.ownKeys(approved).length !== approvalFields.length
        || typeof approved.approvalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(approved.approvalId)
        || !Number.isSafeInteger(approved.expiresAt)
        || approved.topic !== topic || approved.inputClass !== 'synthetic_only' || typeof approved.providerId !== 'string'
        || !/^[A-Za-z0-9._-]{1,64}$/.test(approved.providerId) || !Array.isArray(approved.allowedHosts)
        || (request.approvalId && approved.approvalId !== request.approvalId)) throw new Error('not-approved');
      const hostSnapshot = Array.from(approved.allowedHosts);
      if (hostSnapshot.length < 1 || hostSnapshot.length > 30 || !hostSnapshot.every(publicHost)
        || new Set(hostSnapshot).size !== hostSnapshot.length) throw new Error('not-approved');
      authorizedHosts = Object.freeze(hostSnapshot);
    } catch { throw new Error('public-topic-search-not-approved'); }
    try {
      this.transaction(() => {
        const inserted = this.db.prepare('INSERT INTO workbench_public_topic_search_approvals (approval_id,topic,expires_at,consumed_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING')
          .run(approved.approvalId, topic, approved.expiresAt, new Date().toISOString());
        if (Number(inserted.changes) !== 1) {
          const current = this.db.prepare('SELECT topic FROM workbench_public_topic_search_approvals WHERE approval_id=?').get(approved.approvalId);
          throw new Error(current?.topic === topic ? 'public-topic-search-approval-consumed' : 'public-topic-search-approval-scope-mismatch');
        }
      });
    } catch (error) {
      if (['public-topic-search-approval-consumed', 'public-topic-search-approval-scope-mismatch'].includes(error?.message)) throw error;
      throw new Error('public-topic-search-approval-storage-failed');
    }
    if (approved.expiresAt <= Date.now()) throw new Error('public-topic-search-approval-expired');
    let rawResults;
    try { rawResults = await search.call(capability, { approvalId: approved.approvalId, topic, providerId: approved.providerId, allowedHosts: [...authorizedHosts] }); }
    catch { throw new Error('public-topic-search-failed'); }
    if (this.closed) throw new Error('public-topic-store-closed');
    const timestamp = new Date().toISOString();
    let entries;
    try {
      if (!Array.isArray(rawResults) || rawResults.length > 20) throw new Error('invalid-result');
      entries = Array.from(rawResults, (raw) => {
        const item = publicConnectorReceipt(raw, approved.providerId, timestamp);
        if (!authorizedHosts.includes(item.host)) throw new Error('host-not-allowed');
        return { title: item.title, source: { sourceKey: item.sourceKey, sourceType: 'public_connector', submittedTitle: item.title, sourceTitle: item.sourceTitle, sourceUrl: item.sourceUrl, canonicalUrl: item.canonicalUrl, note: item.note, connectorReceipt: item.connectorReceipt } };
      });
    } catch (error) {
      if (error?.message === 'host-not-allowed') throw new Error('public-topic-search-host-not-allowed');
      throw new Error('invalid-public-topic-search-result');
    }
    if (this.closed) throw new Error('public-topic-store-closed');
    try { trustedHooks?.assertCurrent?.(); } catch { throw new Error('public-topic-search-context-changed'); }
    const persisted = this.#persistTopicEntries(topic, normalizeTopicCandidateKey(topic), 'public_connector', entries);
    const retrievals = entries.map((entry, index) => ({ candidateId: persisted.outcomes[index]?.candidateId, title: entry.title,
      sourceTitle: entry.source.sourceTitle, sourceUrl: entry.source.sourceUrl, canonicalUrl: entry.source.canonicalUrl,
      host: new URL(entry.source.canonicalUrl).hostname, approvalId: approved.approvalId }));
    return { ...persisted, retrievals };
  }

  #persistTopicEntries(topic, topicKey, mode, entries) {
    return this.transaction(() => {
      let createdCount = 0;
      let sourceAddedCount = 0;
      let duplicateCount = 0;
      const outcomes = [];
      const timestamp = new Date().toISOString();
      const savedIds = new Set();
      for (const entry of entries) {
        entry.source.registeredAt = timestamp;
        const titleKey = normalizeTopicCandidateKey(entry.title);
        let row = this.db.prepare('SELECT * FROM workbench_topic_candidates WHERE topic_key=? AND title_key=?').get(topicKey, titleKey);
        if (!row) {
          const id = randomUUID();
          this.db.prepare("INSERT INTO workbench_topic_candidates (id,topic,topic_key,title,title_key,status,sources_json,created_at,updated_at) VALUES (?,?,?,?,?,'pending_evaluation',?,?,?)").run(id, topic, topicKey, entry.title, titleKey, JSON.stringify([entry.source]), timestamp, timestamp);
          row = this.db.prepare('SELECT * FROM workbench_topic_candidates WHERE id=?').get(id);
          createdCount++;
          sourceAddedCount++;
          outcomes.push({ candidateId: id, title: row.title, result: 'created' });
        } else {
          const sources = JSON.parse(row.sources_json);
          const existingSource = sources.find((source) => publicTopicSourcesMatch(source, entry.source));
          if (existingSource && entry.source.connectorReceipt && !existingSource.connectorReceipt) {
            existingSource.connectorReceipt = entry.source.connectorReceipt;
            this.db.prepare('UPDATE workbench_topic_candidates SET sources_json=?,updated_at=? WHERE id=?').run(JSON.stringify(sources), timestamp, row.id);
            outcomes.push({ candidateId: row.id, title: row.title, result: 'receipt_added' });
          } else if (existingSource) {
            duplicateCount++;
            outcomes.push({ candidateId: row.id, title: row.title, result: 'duplicate', reason: 'same_source_already_registered' });
          } else {
            sources.push(entry.source);
            this.db.prepare('UPDATE workbench_topic_candidates SET sources_json=?,updated_at=? WHERE id=?').run(JSON.stringify(sources), timestamp, row.id);
            sourceAddedCount++;
            outcomes.push({ candidateId: row.id, title: row.title, result: 'source_added' });
          }
        }
        savedIds.add(row.id);
      }
      const candidates = [...savedIds].map((id) => toTopicCandidate(this.db.prepare('SELECT * FROM workbench_topic_candidates WHERE id=?').get(id)));
      return { topic, mode, candidates, outcomes, createdCount, sourceAddedCount, duplicateCount };
    });
  }

  exploreTopic(input) {
    const { topic, topicKey, mode, entries } = prepareTopicExploration(input);
    return this.#persistTopicEntries(topic, topicKey, mode, entries);
  }

  saveProjectProgress(input) {
    if (!input || typeof input.projectName !== 'string' || !input.projectName.trim() || input.projectName.length > 120) throw new Error('invalid-project-name');
    const { projectCardId } = input;
    if (projectCardId !== undefined && (typeof projectCardId !== 'string' || !projectCardId || projectCardId.length > 80)) throw new Error('project-not-found');
    const checkDate = projectDate(input.checkDate, 'check-date');
    const lastProgressDate = projectDate(input.lastProgressDate, 'last-progress-date');
    if (!['normal', 'paused', 'blocked', 'waiting_input'].includes(input.businessStatus)) throw new Error('invalid-business-status');
    const desired = { checkDate, lastProgressDate, lastProgressNote: lastProgressDate ? (typeof input.lastProgressNote === 'string' ? input.lastProgressNote.trim().slice(0, 240) : '') : '', businessStatus: input.businessStatus, statusReason: input.businessStatus !== 'normal' && typeof input.statusReason === 'string' ? input.statusReason.trim().slice(0, 400) : '' };
    const at = new Date().toISOString();
    return this.transaction(() => {
      const registeredIds = this.listRegisteredOperatingProjectCardIds();
      const project = projectCardId
        ? registeredIds.includes(projectCardId) && this.db.prepare(`SELECT project_name FROM workbench_cards
          WHERE id=? AND project_name IS NOT NULL AND deleted_at IS NULL AND archived_at IS NULL`).get(projectCardId)
        : this.db.prepare(`SELECT project_name FROM workbench_cards WHERE project_name=? AND deleted_at IS NULL AND archived_at IS NULL
          AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`).get(input.projectName, JSON.stringify(registeredIds));
      if (!project) throw new Error('project-not-found');
      const projectName = project.project_name;
      const table = projectCardId ? 'workbench_operating_project_progress' : 'workbench_project_progress';
      const key = projectCardId ? 'card_id' : 'project_name';
      const id = projectCardId ?? projectName;
      const row = this.db.prepare(`SELECT * FROM ${table} WHERE ${key}=?`).get(id);
      const current = row ? toProjectProgress({ ...row, project_name: projectName }) : emptyProjectProgress(projectName, projectCardId);
      const values = input.baseline ? mergeProjectProgress(input.baseline, current, desired) : { ...current, ...desired };
      if (row && sameProjectProgress(current, values)) return current;
      this.db.prepare(`INSERT INTO ${table} (${key},check_date,last_progress_date,last_progress_note,business_status,status_reason,updated_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(${key}) DO UPDATE SET check_date=excluded.check_date,last_progress_date=excluded.last_progress_date,
        last_progress_note=excluded.last_progress_note,business_status=excluded.business_status,status_reason=excluded.status_reason,updated_at=excluded.updated_at`)
        .run(id, values.checkDate, values.lastProgressDate, values.lastProgressNote, values.businessStatus, values.statusReason, at);
      return { ...values, updatedAt: at };
    });
  }
  listAgents(agents = this.org.listAgents()) {
    const enabled = agents.filter((agent) => agent.status === 'enabled');
    if (enabled.length < 2) return enabled.map((agent) => this.agentProfile(agent, { forEditing: true }));

    const scope = JSON.stringify(enabled.map(({ id }) => id));
    const profileRows = this.db.prepare(`SELECT agent_id,config_json,instructions_relative_path FROM workbench_agent_profiles
      WHERE agent_id IN (SELECT value FROM json_each(?))`).all(scope);
    const profiles = new Map(profileRows.map((row) => [row.agent_id, row]));
    const cardIds = new Map(enabled.map(({ id }) => [id, []]));
    for (const row of this.db.prepare(`SELECT id,responsible_agent_id FROM workbench_cards WHERE deleted_at IS NULL AND archived_at IS NULL
      AND responsible_agent_id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(scope)) {
      cardIds.get(row.responsible_agent_id).push(row.id);
    }
    return enabled.map((agent) => this.agentProfile(agent, { row: profiles.get(agent.id) ?? null, cardIds: cardIds.get(agent.id), forEditing: true }));
  }

  getWorkspaceOrganization(includeCatalog) {
    const agents = this.org.listAgents();
    return {
      agents: this.listAgents(agents),
      teamProposalAgents: this.listTeamProposalAgents(agents),
      ...(includeCatalog ? { organizationCatalog: this.getOrganizationCatalog({ includeSkillDetails: true }, agents) } : {}),
    };
  }

  getOrganizationCatalog({ includeSkillDetails = false } = {}, agents = this.org.listAgents()) {
    const inactiveAgents = agents.filter((agent) => agent.status !== 'enabled');
    const archiveDates = new Map((inactiveAgents.length ? this.db.prepare(`SELECT archive.agent_id, archive.created_at
      FROM workbench_agent_retirement_receipts archive
      WHERE archive.rowid IN (SELECT MAX(rowid) FROM workbench_agent_retirement_receipts GROUP BY agent_id)
        AND NOT EXISTS (SELECT 1 FROM workbench_agent_reactivation_receipts restored
          WHERE restored.agent_id = archive.agent_id AND restored.prior_retirement_receipt_id = archive.receipt_id)`).all() : [])
      .map(({ agent_id, created_at }) => [agent_id, created_at]));
    return {
      positions: this.org.listPositions(),
      skills: includeSkillDetails ? this.org.listSkillCatalog() : this.org.listActiveSkills(),
      samplePositions: SAMPLE_POSITIONS.map((item) => ({ ...item, isTemplate: true })),
      sampleSkills: SAMPLE_SKILLS.map((item) => ({ ...item, isTemplate: true })),
      inactiveAgents: inactiveAgents.map((agent) => ({
        id: agent.id, name: agent.name, projectName: agent.projectName ?? null, managerId: agent.managerId ?? null,
        positionId: agent.positionId ?? null, skillIds: agent.skillIds ?? [], status: agent.status,
        archivedAt: archiveDates.get(agent.id) ?? null,
      })),
    };
  }

  createPosition(input) { return this.org.createPosition(input); }
  updatePosition(input) { return this.org.updatePosition(input); }
  createSkill(input) {
    const skill = this.org.createSkill(input);
    return this.org.getCatalogSkill(skill.id);
  }
  updateSkill(input) {
    const skill = this.org.updateSkill(input);
    return this.org.getCatalogSkill(skill.id);
  }

  listTeamProposalAgents(agents = this.org.listAgents()) {
    const standardNames = new Set(Object.values(ROLE_SET).map((role) => role.name));
    return agents.filter((agent) => agent.projectName && agent.status !== 'enabled').map((agent) => {
      const teamRoleMarkers = !agent.roleLabel && !standardNames.has(agent.name)
        ? teamRoleMarkersFromInstructions(this.agentProfile(agent, { cardIds: [] }).instructions)
        : [];
      return {
        id: agent.id,
        name: agent.name,
        projectName: agent.projectName ?? null,
        roleLabel: agent.roleLabel ?? null,
        status: agent.status,
        teamRoleMarkers,
      };
    });
  }

  getEnabledAgent(agentId) {
    let agent;
    try { agent = this.org.getAgent(agentId); } catch { return null; }
    return agent.status === 'enabled' ? agent : null;
  }

  getEnabledAgentProfile(agentId) {
    const agent = this.getEnabledAgent(agentId);
    return agent ? this.agentProfile(agent) : null;
  }

  agentProfile(agent, {
    row = this.db.prepare('SELECT config_json,instructions_relative_path FROM workbench_agent_profiles WHERE agent_id=?').get(agent.id),
    cardIds,
    forEditing = false,
  } = {}) {
    const profile = row ? JSON.parse(row.config_json) : normalizeAgentProfile(agent);
    const instructionsPath = row?.instructions_relative_path ?? agentInstructionsRelativePath(agent.id);
    if (row) {
      const fullPath = path.resolve(this.databasePath, '..', instructionsPath);
      const profileRoot = path.resolve(this.databasePath, '..', 'agent-profiles');
      const root = profileRoot + path.sep;
      const agentDir = path.join(profileRoot, agent.id);
      if (fullPath.startsWith(root) && path.dirname(fullPath) === agentDir && fs.existsSync(fullPath)) {
        const rootStat = fs.lstatSync(profileRoot);
        const agentDirStat = fs.lstatSync(agentDir);
        const stat = fs.lstatSync(fullPath);
        if (!rootStat.isSymbolicLink() && rootStat.isDirectory()
          && !agentDirStat.isSymbolicLink() && agentDirStat.isDirectory()
          && !stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1
          && stat.size <= 80000) {
          const markdown = fs.readFileSync(fullPath, 'utf8');
          if (markdown.length <= 20000) profile.instructions = markdown;
        }
      }
    }
    const assignedCardIds = cardIds ?? this.db.prepare('SELECT id FROM workbench_cards WHERE responsible_agent_id=? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY id')
      .all(agent.id).map((item) => item.id);
    const result = { ...profile, ...agent, cardIds: assignedCardIds, instructionsPath };
    if (forEditing) {
      result.editRevision = createHash('sha256').update(JSON.stringify([
        result.id, result.status, result.updatedAt, result.instructionsPath, result.name, result.description, result.roleLabel,
        result.managerId, result.projectName, result.positionId, result.skillIds, result.deliverables, result.color,
        result.cardIds, result.archiveGrants, result.instructions,
        ...(result.templateSource ? [result.templateSource] : []),
      ])).digest('hex');
    }
    return result;
  }

  listAgentProfileVersions(agentId) {
    const id = requiredText(agentId, 'agent-id', 80);
    this.org.getAgent(id);
    return this.db.prepare(`SELECT version_id AS versionId,version_number AS versionNumber,config_json AS configJson,
        instructions_sha256 AS instructionsDigest,created_at AS createdAt
      FROM workbench_agent_profile_versions WHERE agent_id=? ORDER BY version_number DESC`).all(id).map((row) => {
      const config = JSON.parse(row.configJson);
      return { versionId: row.versionId, agentId: id, versionNumber: Number(row.versionNumber), createdAt: row.createdAt,
        name: config.name, description: config.description, instructionsDigest: row.instructionsDigest,
        ...(config.templateSource && { templateSource: config.templateSource }) };
    });
  }

  getAgentProfileVersion(agentId, versionId) {
    const id = requiredText(agentId, 'agent-id', 80);
    const version = requiredText(versionId, 'agent-profile-version-id', 80);
    this.org.getAgent(id);
    const row = this.db.prepare(`SELECT version_id AS versionId,version_number AS versionNumber,config_json AS configJson,
        instructions_relative_path AS instructionsPath,instructions_sha256 AS instructionsDigest,created_at AS createdAt
      FROM workbench_agent_profile_versions WHERE agent_id=? AND version_id=?`).get(id, version);
    if (!row) throw new Error('agent-profile-version-not-found');
    const parts = row.instructionsPath.split('/');
    if (parts.length !== 3 || parts[0] !== 'agent-profiles' || parts[1] !== id || !parts[2] || parts[2] === '.' || parts[2] === '..') {
      throw new Error('agent-profile-version-path-invalid');
    }
    const base = path.dirname(this.databasePath);
    const profileRoot = path.resolve(base, 'agent-profiles');
    const agentDir = path.resolve(profileRoot, id);
    const fullPath = path.resolve(base, ...parts);
    let fileStat; let file;
    try {
      const rootStat = fs.lstatSync(profileRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('agent-profile-version-file-invalid');
      const agentDirStat = fs.lstatSync(agentDir);
      if (agentDirStat.isSymbolicLink() || !agentDirStat.isDirectory()) throw new Error('agent-profile-version-file-invalid');
      fileStat = fs.lstatSync(fullPath);
      if (path.dirname(fullPath) !== agentDir
        || fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.nlink !== 1 || fileStat.size > 80000) {
        throw new Error('agent-profile-version-file-invalid');
      }
      file = fs.readFileSync(fullPath);
    } catch (error) {
      if (error.message === 'agent-profile-version-file-invalid') throw error;
      throw new Error('agent-profile-version-instructions-unavailable');
    }
    const instructionsDigest = createHash('sha256').update(file).digest('hex');
    if (instructionsDigest !== row.instructionsDigest) throw new Error('agent-profile-version-digest-mismatch');
    const instructions = file.toString('utf8');
    if (instructions.length > 20000) throw new Error('agent-profile-version-file-invalid');
    const config = JSON.parse(row.configJson);
    if (!config || typeof config.name !== 'string' || typeof config.description !== 'string'
      || typeof config.deliverables !== 'string' || !(config.color === null || typeof config.color === 'string')
      || !(config.positionId === null || typeof config.positionId === 'string') || !Array.isArray(config.skillIds)
      || config.skillIds.some((skillId) => typeof skillId !== 'string')
      || (config.templateSource && !validAgentTemplateSource(config.templateSource))) throw new Error('agent-profile-version-invalid');
    return { versionId: row.versionId, agentId: id, versionNumber: Number(row.versionNumber), createdAt: row.createdAt,
      instructionsDigest, profile: config, instructions };
  }

  companyAgentManagerId(id, managerId) {
    if (!this.db.prepare('SELECT 1 FROM agents WHERE id=?').get(DEFAULT_CEO_AGENT_ID)) return managerId;
    if (id === DEFAULT_CEO_AGENT_ID) {
      if (managerId !== null) throw new Error('default-ceo-cannot-have-manager');
      return null;
    }
    return managerId ?? DEFAULT_CEO_AGENT_ID;
  }

  assertCompanyAgentHierarchy(agent) {
    const ceo = this.db.prepare('SELECT manager_id FROM agents WHERE id=?').get(DEFAULT_CEO_AGENT_ID);
    if (!ceo) return;
    if (ceo.manager_id !== null) throw new Error('default-ceo-cannot-have-manager');
    const visited = new Set();
    let id = agent.id;
    while (id !== DEFAULT_CEO_AGENT_ID) {
      if (!id || visited.has(id)) throw new Error('agent-must-report-to-ceo');
      visited.add(id);
      id = this.db.prepare('SELECT manager_id FROM agents WHERE id=?').get(id)?.manager_id;
    }
  }

  resolveAgentTemplateSource(source) {
    if (source == null) return null;
    if (!validAgentTemplateSource(source)
      || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_agent_templates'").get()) {
      throw new Error('agent-template-source-invalid');
    }
    const { templateId, version, digest } = source;
    if (this.db.prepare('SELECT digest FROM workbench_agent_templates WHERE template_id=? AND version=?').get(templateId, version)?.digest !== digest) {
      throw new Error('agent-template-source-invalid');
    }
    return { templateId, version, digest };
  }

  saveAgentProfile(agent, input, generatedFiles, { recordVersion = false, historyOnly = false } = {}) {
    // Org invokes this callback inside its write transaction, before profile files are created.
    this.assertCompanyAgentHierarchy(agent);
    const profile = normalizeAgentProfile(input);
    const hasArchiveBindingTable = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='archive_workspace_location'").get());
    const currentBindingId = profile.archiveGrants.length && hasArchiveBindingTable
      ? this.db.prepare('SELECT binding_id FROM archive_workspace_location WHERE id=1').get()?.binding_id || null
      : null;
    const old = this.db.prepare('SELECT config_json FROM workbench_agent_profiles WHERE agent_id=?').get(agent.id);
    const previousGrants = old ? JSON.parse(old.config_json).archiveGrants ?? [] : [];
    for (const grant of profile.archiveGrants) {
      const unchanged = previousGrants.some((item) => item.path === grant.path && item.archiveBindingId === grant.archiveBindingId
        && JSON.stringify(item.operations) === JSON.stringify(grant.operations));
      if (!unchanged && (!currentBindingId || grant.archiveBindingId !== currentBindingId)) throw new Error('agent-archive-grant-binding-stale');
    }
    const unknownCard = profile.cardIds.find((cardId) => !this.db.prepare('SELECT 1 FROM workbench_cards WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL').get(cardId));
    if (unknownCard) throw new Error('invalid-agent-card');
    for (const cardId of profile.cardIds) {
      const card = this.db.prepare('SELECT project_name FROM workbench_cards WHERE id=?').get(cardId);
      if (profile.projectName && profile.projectName !== card.project_name) throw new Error('agent-card-project-mismatch');
    }
    const at = new Date().toISOString();
    if (!historyOnly) {
      this.db.prepare('UPDATE workbench_cards SET responsible_agent_id=NULL,updated_at=? WHERE responsible_agent_id=? AND deleted_at IS NULL AND archived_at IS NULL AND id NOT IN (' + (profile.cardIds.length ? profile.cardIds.map(() => '?').join(',') : "''") + ')')
        .run(at, agent.id, ...profile.cardIds);
      for (const cardId of profile.cardIds) this.db.prepare('UPDATE workbench_cards SET responsible_agent_id=?,updated_at=? WHERE id=?')
        .run(agent.id, at, cardId);
    }
    const root = path.join(path.dirname(this.databasePath), 'agent-profiles');
    fs.mkdirSync(root, { recursive: true });
    const rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('invalid-agent-profile-directory');
    if (Buffer.byteLength(profile.instructions, 'utf8') > 80000 || profile.instructions.length > 20000) throw new Error('agent-instructions-too-large');
    const versionPath = path.posix.join('agent-profiles', agent.id, `${randomUUID()}.md`);
    const agentDir = path.join(root, agent.id);
    fs.mkdirSync(agentDir, { recursive: true });
    const agentDirStat = fs.lstatSync(agentDir);
    if (agentDirStat.isSymbolicLink() || !agentDirStat.isDirectory()) throw new Error('invalid-agent-profile-directory');
    const target = path.join(agentDir, path.basename(versionPath));
    const temporary = `${target}.tmp`;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, profile.instructions, 'utf8'); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, target);
      const targetStat = fs.lstatSync(target);
      if (targetStat.isSymbolicLink() || targetStat.nlink !== 1) throw new Error('invalid-agent-profile-file');
      generatedFiles.push(target);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      fs.rmSync(target, { force: true });
      throw error;
    }
    const templateSource = input.templateSource;
    if (!historyOnly) this.db.prepare(`INSERT INTO workbench_agent_profiles (agent_id,config_json,instructions_relative_path,updated_at)
      VALUES (?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET config_json=excluded.config_json,
      instructions_relative_path=excluded.instructions_relative_path,updated_at=excluded.updated_at`)
      .run(agent.id, JSON.stringify({ ...profile, ...(templateSource && { templateSource }), instructions: '' }), versionPath, at);
    if (recordVersion) {
      const versionNumber = Number(this.db.prepare('SELECT COALESCE(MAX(version_number),0)+1 AS next FROM workbench_agent_profile_versions WHERE agent_id=?').get(agent.id).next);
      const safeConfig = {
        name: profile.name, description: profile.description, deliverables: profile.deliverables,
        color: profile.color, positionId: agent.positionId ?? null, skillIds: agent.skillIds ?? [],
        ...(templateSource && { templateSource }),
      };
      this.db.prepare(`INSERT INTO workbench_agent_profile_versions
        (version_id,agent_id,version_number,config_json,instructions_relative_path,instructions_sha256,owner_source,created_at)
        VALUES (?,?,?,?,?,?,'owner-create-update',?)`)
        .run(randomUUID(), agent.id, versionNumber, JSON.stringify(safeConfig), versionPath,
          createHash('sha256').update(profile.instructions, 'utf8').digest('hex'), at);
    }
  }

  getAgentCreateReceipt(requestId) {
    if(typeof requestId!=='string'||!/^[A-Za-z0-9_-]{16,100}$/.test(requestId))throw new Error('invalid-agent-create-request-id');
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='workbench_agent_create_receipts' AND type='table'").get())return null;
    const row=this.db.prepare('SELECT response_json FROM workbench_agent_create_receipts WHERE request_id=?').get(requestId);
    return row?JSON.parse(row.response_json):null;
  }

  async createAgent(input, { plannedProject } = {}) {
    const requestId=input?.requestId;
    const {requestId:ignored,...supplied}=input??{};
    if(requestId!==undefined && (typeof requestId!=='string'||!/^[A-Za-z0-9_-]{16,100}$/.test(requestId))) throw new Error('invalid-agent-create-request-id');
    const serialized=requestId===undefined?null:agentSavePayload(supplied);
    const payload=requestId===undefined?supplied:JSON.parse(serialized);
    const digest=requestId===undefined?null:createHash('sha256')
      .update(plannedProject ? JSON.stringify([serialized, plannedProject.binding]) : serialized).digest('hex');
    if(requestId!==undefined)this.db.exec(`CREATE TABLE IF NOT EXISTS workbench_agent_create_receipts (
      request_id TEXT PRIMARY KEY,payload_digest TEXT NOT NULL,response_json TEXT NOT NULL,created_at TEXT NOT NULL)`);
    const receipt=()=>{
      if(requestId===undefined)return null;
      const row=this.db.prepare('SELECT * FROM workbench_agent_create_receipts WHERE request_id=?').get(requestId);
      if(!row)return null;
      if(row.payload_digest!==digest)throw new Error('agent-create-request-conflict');
      return JSON.parse(row.response_json);
    };
    const previous=receipt();if(previous)return previous;
    const profile = normalizeAgentProfile(payload);
    profile.managerId = this.companyAgentManagerId(null, profile.managerId);
    profile.templateSource = this.resolveAgentTemplateSource(payload.templateSource);
    const generatedFiles = [];
    const duplicate=Symbol('duplicate-agent-create');let replay=null,agent;
    try {
      agent = await this.org.createAgent({ name: profile.name, description: profile.description, projectName: profile.projectName,
        positionId: payload.positionId ?? null, skillIds: payload.skillIds ?? [], managerId: profile.managerId,
        roleLabel: plannedProject?.roleLabel },
        (agent) => {
          // Org's BEGIN IMMEDIATE owns this callback. A racing duplicate rolls back its
          // temporary Agent row before any profile file is created.
          replay=receipt();if(replay)throw duplicate;
          this.saveAgentProfile(agent, profile, generatedFiles, { recordVersion: true });
          plannedProject?.onSaved?.(agent);
          if(requestId!==undefined)this.db.prepare('INSERT INTO workbench_agent_create_receipts VALUES(?,?,?,?)')
            .run(requestId,digest,JSON.stringify(this.agentProfile(agent)),new Date().toISOString());
        }, plannedProject ? (project) => {
          replay=receipt();if(replay)throw duplicate;
          plannedProject.admit(project);
        } : undefined);
    } catch (error) {
      for (const file of generatedFiles) fs.rmSync(file, { force: true });
      if(error===duplicate)return replay;
      throw error;
    }
    return this.agentProfile(agent);
  }

  updateAgent(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['id', 'name', 'description', 'managerId', 'projectName', 'positionId', 'skillIds', 'deliverables', 'color', 'cardIds', 'archiveGrants', 'instructions', 'expectedEditRevision', 'templateSource'].includes(key))) {
      throw new Error('invalid-agent-update-input');
    }
    const expected = input.expectedEditRevision;
    if (expected !== undefined && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected))) throw new Error('invalid-agent-update-input');
    const id = requiredText(input.id, 'agent-id', 80);
    const existing = this.org.getAgent(id);
    const existingProfile = this.agentProfile(existing, { forEditing: true });
    if (expected !== undefined && (existing.status !== 'enabled' || existingProfile.editRevision !== expected)) throw new Error('agent-edit-conflict');
    const profile = normalizeAgentProfile(input, existingProfile);
    profile.managerId = this.companyAgentManagerId(id, profile.managerId);
    const templateChange = Object.hasOwn(input, 'templateSource');
    if (templateChange && (!expected || id === DEFAULT_CEO_AGENT_ID)) throw new Error('agent-template-edit-confirmation-required');
    profile.templateSource = templateChange ? this.resolveAgentTemplateSource(input.templateSource) : existingProfile.templateSource;
    const positionId = Object.hasOwn(input, 'positionId') ? input.positionId : existing.positionId;
    const skillIds = Object.hasOwn(input, 'skillIds') ? input.skillIds : existing.skillIds;
    if (templateChange && JSON.stringify(normalizeAgentProfile(profile)) === JSON.stringify(normalizeAgentProfile(existingProfile))
      && JSON.stringify(profile.templateSource ?? null) === JSON.stringify(existingProfile.templateSource ?? null)
      && positionId === existing.positionId && JSON.stringify(skillIds) === JSON.stringify(existing.skillIds)) {
      return Promise.resolve(existingProfile);
    }
    const generatedFiles = [];
    let saved;
    return this.org.updateAgent({
      id,
      name: profile.name,
      description: profile.description,
      projectName: profile.projectName,
      positionId,
      skillIds,
      managerId: profile.managerId,
      roleLabel: existing.roleLabel,
    }, (agent) => {
      this.saveAgentProfile(agent, profile, generatedFiles, { recordVersion: true });
      saved = this.agentProfile(agent, { forEditing: true });
    }, (current) => {
      if (this.agentProfile(current, { forEditing: true }).editRevision !== existingProfile.editRevision) throw new Error('agent-edit-conflict');
      if (templateChange) {
        if (this.getAgentLifecycleActivity(id).blockers.length) throw new Error('agent-template-active-tasks');
        this.resolveAgentTemplateSource(input.templateSource);
        if (!this.db.prepare('SELECT 1 FROM workbench_agent_profile_versions WHERE agent_id=?').get(id)) {
          this.saveAgentProfile(current, existingProfile, generatedFiles, { recordVersion: true, historyOnly: true });
        }
      }
    }).then(
      () => saved,
      (error) => {
        for (const file of generatedFiles) fs.rmSync(file, { force: true });
        throw error;
      },
    );
  }

  deleteAgent(agentId) {
    const id = requiredText(agentId, 'agent-id', 80);
    if (id === 'dsh-workbench-default-org-v1-ceo') throw new Error('default-ceo-cannot-be-deleted');
    this.org.getAgent(id);
    throw new Error('agent-retirement-preview-required');
  }

  getAgentLifecycleActivity(agentId) {
    const executionStatusSql = `CASE
      WHEN h.execution_status='pending' AND q.state='queued' THEN 'queued'
      WHEN h.execution_status='pending' AND q.state='queued_paused' THEN 'queued_paused'
      WHEN h.execution_status='pending' AND q.state='cancelled' THEN 'cancelled'
      ELSE h.execution_status END`;
    const hasWorkflows = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflows'").get());
    const handoffs = this.db.prepare(`SELECT h.id,h.card_id AS cardId,q.handoff_id AS queuedId,${executionStatusSql} AS status${hasWorkflows ? ',w.binding_json,w.workflow_json' : ''}
      FROM workbench_handoffs h LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id
      ${hasWorkflows ? "LEFT JOIN workbench_goal_workflows w ON w.handoff_id=h.id AND h.execution_status='pending' AND q.handoff_id IS NULL" : ''}
      WHERE h.agent_id=? AND ${taskArchiveFilter(this.db, 'handoff', 'h.id')} ORDER BY h.id`).all(agentId).map((row) => {
      let workflow;
      if (row.workflow_json) {
        try { workflow = JSON.parse(row.workflow_json); } catch { workflow = null; }
      }
      const closed = hasWorkflows && row.status === 'pending' && !row.queuedId
        ? this.workflowHandoffStatusForArchive(row.id, row.cardId, workflow, row.binding_json) : null;
      return { id: row.id, status: closed ?? row.status ?? 'unknown',
        blocked: !closed && !['completed', 'failed', 'cancelled'].includes(row.status) };
    });
    const subagentRuns = this.db.prepare(`SELECT delegation_id AS delegationId,task_id AS taskId,status
      FROM workbench_agent_subagent_runs WHERE employee_id=? ORDER BY delegation_id`).all(agentId).map((run) => ({
      ...run, blocked: !['completed', 'failed', 'canceled'].includes(run.status),
    }));
    const hasContinuationReceipts = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_owner_task_continuation_receipts'").get());
    const continuationReceipts = hasContinuationReceipts
      ? this.db.prepare(`SELECT r.receipt_id AS receiptId,r.handoff_id AS handoffId,r.status,
          ${executionStatusSql} AS handoffStatus
        FROM workbench_owner_task_continuation_receipts r
        LEFT JOIN workbench_handoffs h ON h.id=r.handoff_id
        LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id
        WHERE r.employee_id=? ORDER BY r.receipt_id`).all(agentId).map((receipt) => {
        const handoffStatus = receipt.handoffStatus ?? 'unknown';
        const terminalHandoff = ['completed', 'failed', 'cancelled'].includes(handoffStatus);
        const blocked = receipt.status === 'outcome_unknown'
          || (!terminalHandoff && ['approved', 'launch_claimed', 'bound'].includes(receipt.status));
        return { ...receipt, handoffStatus, blocked };
      })
      : [];
    const blockers = [
      ...handoffs.filter((item) => item.blocked).map(({ id, status }) => ({ kind: 'handoff', id, status })),
      ...subagentRuns.filter((item) => item.blocked).map(({ delegationId, status }) => ({ kind: 'subagent-run', id: delegationId, status })),
      ...continuationReceipts.filter((item) => item.blocked).map(({ receiptId, status, handoffStatus }) => ({ kind: 'continuation', id: receiptId, status, handoffStatus })),
    ];
    return { handoffs, subagentRuns, continuationReceipts, blockers };
  }

  buildAgentRetirementPreview(agentId) {
    const id = requiredText(agentId, 'agent-id', 80);
    const agent = this.org.getAgent(id);
    if (agent.status !== 'enabled') throw new Error('agent-retirement-agent-not-enabled');
    if (id === 'dsh-workbench-default-org-v1-ceo') throw new Error('default-ceo-cannot-be-deleted');
    const cards = this.db.prepare(`SELECT id,title,project_name AS projectName,responsible_agent_id AS responsibleAgentId
      FROM workbench_cards WHERE responsible_agent_id=? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY id`).all(id);
    const reports = this.db.prepare(`SELECT id,name,project_name AS projectName,manager_id AS managerId,status
      FROM agents WHERE manager_id=? ORDER BY id`).all(id);
    const { handoffs, subagentRuns, continuationReceipts, blockers } = this.getAgentLifecycleActivity(id);
    const agents = this.org.listAgents();
    const descendants = new Set();
    const queue = [id];
    while (queue.length) {
      const parentId = queue.shift();
      for (const child of agents) if (child.managerId === parentId && !descendants.has(child.id)) {
        descendants.add(child.id); queue.push(child.id);
      }
    }
    const requiresSuccessor = cards.length > 0 || reports.length > 0;
    const successorCandidates = requiresSuccessor ? agents.filter((candidate) => candidate.status === 'enabled'
      && candidate.id !== id && !descendants.has(candidate.id)
      && (candidate.projectName === null || candidate.projectName === agent.projectName)
      && cards.every((card) => candidate.projectName === null || candidate.projectName === card.projectName))
      .map(({ id: candidateId, name, projectName }) => ({ id: candidateId, name, projectName })) : [];
    const priorRetirementReceiptId = this.db.prepare(`SELECT receipt_id AS receiptId FROM workbench_agent_retirement_receipts
      WHERE agent_id=? ORDER BY created_at DESC,receipt_id DESC LIMIT 1`).get(id)?.receiptId ?? null;
    const snapshot = {
      agent: { id: agent.id, name: agent.name, projectName: agent.projectName, managerId: agent.managerId, status: agent.status },
      priorRetirementReceiptId,
      cards, reports, successorCandidates,
      handoffs: handoffs.map(({ id: handoffId, status }) => ({ id: handoffId, status })),
      subagentRuns: subagentRuns.map(({ delegationId, taskId, status }) => ({ delegationId, taskId, status })),
      continuationReceipts: continuationReceipts.map(({ receiptId, handoffId, status, handoffStatus }) => ({ receiptId, handoffId, status, handoffStatus })),
    };
    const previewDigest = createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex');
    return {
      ...snapshot,
      previewDigest,
      requiresSuccessor,
      blockers,
      retirementAllowed: blockers.length === 0,
    };
  }

  previewAgentRetirement(agentId) {
    return this.buildAgentRetirementPreview(agentId);
  }

  buildAgentReactivationPreview(agentId) {
    const id = requiredText(agentId, 'agent-id', 80);
    const agent = this.org.getAgent(id);
    if (id === 'dsh-workbench-default-org-v1-ceo') throw new Error('default-ceo-cannot-be-reactivated');
    if (agent.status !== 'disabled') throw new Error('agent-reactivation-agent-not-disabled');
    const cards = this.db.prepare(`SELECT id,title,project_name AS projectName,responsible_agent_id AS responsibleAgentId
      FROM workbench_cards WHERE responsible_agent_id=? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY id`).all(id);
    const reports = this.db.prepare(`SELECT id,name,project_name AS projectName,manager_id AS managerId,status
      FROM agents WHERE manager_id=? ORDER BY id`).all(id);
    const activity = this.getAgentLifecycleActivity(id);
    const agents = this.org.listAgents();
    const manager = agent.managerId ? agents.find((item) => item.id === agent.managerId) : null;
    const projectNames = this.listProjectNames();
    const positions = this.org.listPositions();
    const skills = this.org.listSkills();
    const relationBlockers = [];
    if (agent.projectName && !projectNames.includes(agent.projectName)) relationBlockers.push({ kind: 'project', id: agent.projectName });
    if (agent.managerId && !manager) relationBlockers.push({ kind: 'manager', id: agent.managerId });
    if (agent.projectName !== null) for (const card of cards) {
      if (card.projectName !== agent.projectName) relationBlockers.push({ kind: 'card-project', id: card.id });
    }
    if (agent.positionId && !positions.some((item) => item.id === agent.positionId)) relationBlockers.push({ kind: 'position', id: agent.positionId });
    for (const skillId of agent.skillIds ?? []) if (!skills.some((item) => item.id === skillId)) relationBlockers.push({ kind: 'skill', id: skillId });
    const managerById = new Map(agents.map((item) => [item.id, item.managerId ?? null]));
    const seen = new Set([id]);
    let cursor = agent.managerId ?? null;
    while (cursor) {
      if (seen.has(cursor)) { relationBlockers.push({ kind: 'relationship-cycle', id: cursor }); break; }
      seen.add(cursor);
      cursor = managerById.get(cursor) ?? null;
      if (cursor && !managerById.has(cursor)) { relationBlockers.push({ kind: 'manager', id: cursor }); break; }
    }
    const priorRetirementReceiptId = this.db.prepare(`SELECT receipt_id AS receiptId FROM workbench_agent_retirement_receipts
      WHERE agent_id=? ORDER BY rowid DESC LIMIT 1`).get(id)?.receiptId ?? null;
    const priorReactivationReceiptId = this.db.prepare(`SELECT receipt_id AS receiptId FROM workbench_agent_reactivation_receipts
      WHERE agent_id=? ORDER BY rowid DESC LIMIT 1`).get(id)?.receiptId ?? null;
    const snapshot = {
      agent: { id, name: agent.name, projectName: agent.projectName, managerId: agent.managerId, status: agent.status,
        positionId: agent.positionId ?? null, skillIds: agent.skillIds ?? [] },
      cards, reports,
      activity: {
        handoffs: activity.handoffs.map(({ id: handoffId, status }) => ({ id: handoffId, status })),
        subagentRuns: activity.subagentRuns.map(({ delegationId, taskId, status }) => ({ delegationId, taskId, status })),
        continuationReceipts: activity.continuationReceipts.map(({ receiptId, handoffId, status, handoffStatus }) => ({ receiptId, handoffId, status, handoffStatus })),
      },
      priorRetirementReceiptId, priorReactivationReceiptId,
    };
    const blockers = [...activity.blockers, ...relationBlockers];
    const previewDigest = createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex');
    return { ...snapshot, previewDigest, blockers, reactivationAllowed: blockers.length === 0 };
  }

  previewAgentReactivation(agentId) {
    return this.buildAgentReactivationPreview(agentId);
  }

  getAgentLifecycleReceipt(kind, { agentId, expectedPreviewDigest, successorAgentId = null } = {}) {
    const id = requiredText(agentId, 'agent-id', 80);
    if (typeof expectedPreviewDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedPreviewDigest)) throw new Error('invalid-agent-lifecycle-preview');
    const retirement = kind === 'retirement';
    const agent = this.org.getAgent(id);
    const latestRetirement = this.db.prepare(`SELECT receipt_id AS receiptId, preview_digest AS previewDigest, successor_agent_id AS successorAgentId
      FROM workbench_agent_retirement_receipts WHERE agent_id=? ORDER BY rowid DESC LIMIT 1`).get(id);
    const latest = retirement ? latestRetirement
      : this.db.prepare(`SELECT receipt_id AS receiptId, preview_digest AS previewDigest, prior_retirement_receipt_id AS priorRetirementReceiptId
          FROM workbench_agent_reactivation_receipts WHERE agent_id=? ORDER BY rowid DESC LIMIT 1`).get(id);
    const matchesPreview = latest?.previewDigest === expectedPreviewDigest;
    const applicable = matchesPreview && (retirement ? latest.successorAgentId === successorAgentId
      : latest.priorRetirementReceiptId === (latestRetirement?.receiptId ?? null));
    if (agent.status === (retirement ? 'disabled' : 'enabled')) {
      return applicable ? { status: 'confirmed', receiptId: latest.receiptId } : { status: 'changed' };
    }
    return { status: matchesPreview ? 'changed' : 'not-recorded' };
  }

  reactivateAgent({ agentId, expectedPreviewDigest } = {}) {
    const id = requiredText(agentId, 'agent-id', 80);
    if (id === 'dsh-workbench-default-org-v1-ceo') throw new Error('default-ceo-cannot-be-reactivated');
    if (typeof expectedPreviewDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedPreviewDigest)) throw new Error('agent-reactivation-preview-required');
    return this.transaction(() => {
      const agent = this.org.getAgent(id);
      const priorRetirementReceiptId = this.db.prepare(`SELECT receipt_id AS receiptId FROM workbench_agent_retirement_receipts
        WHERE agent_id=? ORDER BY rowid DESC LIMIT 1`).get(id)?.receiptId ?? null;
      const prior = this.db.prepare(`SELECT receipt_id AS receiptId,preview_digest AS previewDigest,
          prior_retirement_receipt_id AS priorRetirementReceiptId
        FROM workbench_agent_reactivation_receipts WHERE agent_id=? ORDER BY rowid DESC LIMIT 1`).get(id);
      if (agent.status === 'enabled') {
        if (prior?.previewDigest === expectedPreviewDigest && prior.priorRetirementReceiptId === priorRetirementReceiptId) {
          return { reactivated: true, agentId: id, receiptId: prior.receiptId, previewDigest: prior.previewDigest, idempotent: true };
        }
        throw new Error('agent-reactivation-agent-not-disabled');
      }
      const preview = this.buildAgentReactivationPreview(id);
      if (preview.previewDigest !== expectedPreviewDigest) throw new Error('agent-reactivation-preview-stale');
      if (!preview.reactivationAllowed) throw new Error('agent-reactivation-blocked');
      const at = new Date().toISOString();
      const updated = this.db.prepare("UPDATE agents SET status='enabled',updated_at=? WHERE id=? AND status='disabled'").run(at, id);
      if (Number(updated.changes) !== 1) throw new Error('agent-reactivation-preview-stale');
      const receiptId = randomUUID();
      this.db.prepare(`INSERT INTO workbench_agent_reactivation_receipts
        (receipt_id,agent_id,prior_retirement_receipt_id,prior_reactivation_receipt_id,preview_digest,owner_source,created_at)
        VALUES (?,?,?,?,?,'owner-product-action',?)`).run(receiptId, id, priorRetirementReceiptId,
        preview.priorReactivationReceiptId, preview.previewDigest, at);
      return { reactivated: true, agentId: id, receiptId, previewDigest: preview.previewDigest };
    });
  }

  retireAgent({ agentId, successorAgentId = null, expectedPreviewDigest } = {}) {
    const id = requiredText(agentId, 'agent-id', 80);
    if (id === 'dsh-workbench-default-org-v1-ceo') throw new Error('default-ceo-cannot-be-deleted');
    if (typeof expectedPreviewDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedPreviewDigest)) throw new Error('agent-retirement-preview-required');
    const successorId = successorAgentId === null ? null : requiredText(successorAgentId, 'agent-successor-id', 80);
    return this.transaction(() => {
      const agent = this.org.getAgent(id);
      const prior = this.db.prepare(`SELECT receipt_id AS receiptId,successor_agent_id AS successorAgentId,preview_digest AS previewDigest
        FROM workbench_agent_retirement_receipts WHERE agent_id=? ORDER BY created_at DESC,receipt_id DESC LIMIT 1`).get(id);
      if (prior && agent.status === 'disabled') {
        if (prior.previewDigest === expectedPreviewDigest && prior.successorAgentId === successorId) {
          return { retired: true, agentId: id, successorAgentId: successorId, receiptId: prior.receiptId,
            previewDigest: prior.previewDigest, idempotent: true };
        }
        throw new Error('agent-retirement-already-completed');
      }
      const preview = this.buildAgentRetirementPreview(id);
      if (preview.previewDigest !== expectedPreviewDigest) throw new Error('agent-retirement-preview-stale');
      if (!preview.retirementAllowed) throw new Error('agent-retirement-unresolved-activity');
      if (preview.requiresSuccessor && !successorId) throw new Error('agent-retirement-successor-required');
      const cards = preview.cards;
      const reports = preview.reports;
      const agents = this.org.listAgents();
      const managerOf = new Map(agents.map((row) => [row.id, row.managerId ?? null]));
      const descendants = new Set();
      const queue = [id];
      while (queue.length) {
        const parentId = queue.shift();
        for (const child of agents) if (child.managerId === parentId && !descendants.has(child.id)) {
          descendants.add(child.id); queue.push(child.id);
        }
      }
      let successor = null;
      if (successorId) {
        successor = agents.find((row) => row.id === successorId && row.status === 'enabled') ?? null;
        if (!successor || successor.id === id || descendants.has(successor.id)) throw new Error('agent-retirement-successor-invalid');
        if (agent.projectName !== successor.projectName && successor.projectName !== null) throw new Error('agent-retirement-successor-project-mismatch');
        if (cards.some((card) => successor.projectName !== null && successor.projectName !== card.projectName)) throw new Error('agent-retirement-successor-project-mismatch');
        managerOf.set(id, null);
        for (const report of reports) managerOf.set(report.id, successor.id);
        for (const report of reports) {
          let cursor = managerOf.get(report.id);
          const seen = new Set([report.id]);
          while (cursor) {
            if (seen.has(cursor)) throw new Error('agent-retirement-successor-cycle');
            seen.add(cursor); cursor = managerOf.get(cursor) ?? null;
          }
        }
      } else if (preview.requiresSuccessor) throw new Error('agent-retirement-successor-required');
      const at = new Date().toISOString();
      const cardAssignments = cards.map((card) => ({ cardId: card.id, fromAgentId: id, toAgentId: successorId }));
      const reportAssignments = reports.map((report) => ({ agentId: report.id, fromManagerId: id, toManagerId: successorId }));
      for (const card of cards) {
        const changed = this.db.prepare(`UPDATE workbench_cards SET responsible_agent_id=?,updated_at=?
          WHERE id=? AND responsible_agent_id=? AND deleted_at IS NULL AND archived_at IS NULL`).run(successorId, at, card.id, id);
        if (Number(changed.changes) !== 1) throw new Error('agent-retirement-preview-stale');
      }
      for (const report of reports) {
        const changed = this.db.prepare(`UPDATE agents SET manager_id=?,updated_at=? WHERE id=? AND manager_id=? AND status=?`)
          .run(successorId, at, report.id, id, report.status);
        if (Number(changed.changes) !== 1) throw new Error('agent-retirement-preview-stale');
      }
      const retired = this.db.prepare("UPDATE agents SET status='disabled',updated_at=? WHERE id=? AND status='enabled'").run(at, id);
      if (Number(retired.changes) !== 1) throw new Error('agent-retirement-preview-stale');
      const receiptId = randomUUID();
      this.db.prepare(`INSERT INTO workbench_agent_retirement_receipts
        (receipt_id,agent_id,successor_agent_id,card_assignments_json,report_assignments_json,preview_digest,owner_source,created_at)
        VALUES (?,?,?,?,?,?,'owner-product-action',?)`).run(receiptId, id, successorId,
        JSON.stringify(cardAssignments), JSON.stringify(reportAssignments), preview.previewDigest, at);
      return { retired: true, agentId: id, successorAgentId: successorId, receiptId, previewDigest: preview.previewDigest };
    });
  }

  listCards() {
    const rows = this.db.prepare('SELECT * FROM workbench_cards WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY updated_at DESC, title').all();
    const metrics = this.listMetricsForCards(rows.map((row) => row.id));
    return rows.map((row) => toCard(row, metrics.get(row.id) ?? []));
  }

  listArchivedCards() {
    const rows = this.db.prepare('SELECT * FROM workbench_cards WHERE deleted_at IS NULL AND archived_at IS NOT NULL ORDER BY archived_at DESC, title').all();
    const metrics = this.listMetricsForCards(rows.map((row) => row.id));
    return rows.map((row) => toCard(row, metrics.get(row.id) ?? []));
  }

  setCardArchived({ cardId, archived, expectedUpdatedAt, restoreOwnerId }) {
    const id = requiredText(cardId, 'card-id', 80);
    if (typeof archived !== 'boolean' || typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt.trim()
        || (archived && restoreOwnerId !== undefined)) {
      throw new Error('invalid-card-archive');
    }
    if (restoreOwnerId != null) restoreOwnerId = requiredText(restoreOwnerId, 'agent-id', 80);
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM workbench_cards WHERE id=? AND deleted_at IS NULL').get(id);
      if (!existing) throw new Error('card-not-found');
      const isArchived = existing.archived_at !== null;
      if (isArchived === archived && (restoreOwnerId === undefined || restoreOwnerId === existing.responsible_agent_id)) {
        return this.getCard(id);
      }
      if (isArchived === archived || existing.updated_at !== expectedUpdatedAt) {
        const error = new Error('card-archive-conflict');
        error.code = 'card-archive-conflict';
        throw error;
      }
      if (archived) {
        const blockers = this.cardArchiveBlockers(id);
        if (blockers.length) {
          const error = new Error('card-archive-blocked');
          error.code = 'card-archive-blocked';
          error.blockers = blockers;
          throw error;
        }
      }
      const ownerId = restoreOwnerId === undefined ? existing.responsible_agent_id : restoreOwnerId;
      if (!archived && ownerId) {
        try { this.requireEligibleAgent(ownerId, existing.project_name); }
        catch (error) {
          if (!['agent-unavailable', 'agent-project-mismatch'].includes(error.message)) throw error;
          throw new Error(restoreOwnerId === undefined ? 'card-restore-owner-required' : 'card-restore-owner-unavailable');
        }
      }
      const at = new Date(Math.max(Date.now(), Date.parse(existing.updated_at) + 1)).toISOString();
      const changed = this.db.prepare('UPDATE workbench_cards SET archived_at=?,responsible_agent_id=?,updated_at=? WHERE id=? AND updated_at=? AND deleted_at IS NULL')
        .run(archived ? at : null, ownerId, at, id, expectedUpdatedAt);
      if (Number(changed.changes) !== 1) {
        const error = new Error('card-archive-conflict');
        error.code = 'card-archive-conflict';
        throw error;
      }
      return this.getCard(id);
    });
  }

  closedWorkflowStatus(root, workflow, bindingJson) {
    if (!root || workflow?.handoffId !== root.id || !['complete', 'archived'].includes(workflow.status)
      || !Array.isArray(workflow.steps) || !workflow.steps.length || workflow.steps.some(step => step?.status !== 'accepted')) return null;
    if (workflow.status === 'complete' && completedWorkflowDeliverySummary(workflow)?.acceptedSteps !== workflow.steps.length) return null;
    if (workflow.status === 'archived' && !Number.isFinite(Date.parse(workflow.archivedAt))) return null;
    if (bindingJson !== JSON.stringify(workflowRootBinding(root))) return null;
    return workflow.status === 'archived' ? 'workflow-archived' : 'workflow-completed';
  }

  workflowHandoffStatusForArchive(id, cardId, workflow, bindingJson) {
    if (workflow) {
      const root = this.getHandoff(id);
      return isIdleTaskExecution(root?.execution) ? this.closedWorkflowStatus(root, workflow, bindingJson) : null;
    }
    return cardId && this.hasAcceptedManualWorkflowDelivery(this.getHandoff(id)) ? 'workflow-manual-delivery' : null;
  }

  hasAcceptedManualWorkflowDelivery(child) {
    const execution = child?.execution;
    const waitingInQueue = ['queued', 'queued_paused'].includes(execution?.status) && execution.queue?.state === execution.status;
    const unstarted = waitingInQueue ? { ...execution, status: 'pending', queue: null } : execution;
    if (!child?.cardId || !isIdleTaskExecution(unstarted) || execution.slotPark
      || !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workbench_goal_workflows'").get()) return false;
    const { id, cardId } = child;
    const matches = this.db.prepare(`SELECT w.handoff_id,w.binding_json,w.workflow_json
      FROM workbench_goal_workflows w JOIN workbench_handoffs root ON root.id=w.handoff_id
      WHERE root.card_id=? AND instr(w.workflow_json,json_quote(?))>0 AND CASE WHEN json_valid(w.workflow_json) THEN EXISTS (
        SELECT 1 FROM json_each(w.workflow_json,'$.steps') step
        CROSS JOIN json_each(CASE WHEN step.type='object' THEN step.value END,'$.attempts') attempt
        WHERE CASE WHEN attempt.type='object' THEN json_extract(attempt.value,'$.childHandoffId') END=?) END LIMIT 2`).all(cardId, id, id);
    if (matches.length !== 1) return false;
    const saved = matches[0];
    const parent = JSON.parse(saved.workflow_json);
    let root;
    try { root = this.getHandoff(saved.handoff_id); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return false;
    }
    if (!root || parent?.handoffId !== root.id || !['active', 'complete', 'archived'].includes(parent.status)
      || !Array.isArray(parent.steps) || saved.binding_json !== JSON.stringify(workflowRootBinding(root))
      || parent.status === 'archived' && !Number.isFinite(Date.parse(parent.archivedAt))) return false;
    const attempts = parent.steps.flatMap(step => (Array.isArray(step?.attempts) ? step.attempts : [])
      .filter(attempt => attempt?.childHandoffId === id).map(attempt => ({ step, attempt })));
    if (attempts.length !== 1) return false;
    const { step, attempt } = attempts[0];
    if (!acceptedWorkflowStepReceipt(step)) return false;
    const acceptedAttempt = step.attempts.at(-1);
    if (attempt !== acceptedAttempt
      && acceptedAttempt.resultDigest !== createHash('sha256').update(JSON.stringify(acceptedAttempt.result)).digest('hex')) return false;
    const latest = attempt === acceptedAttempt;
    const expectedStatus = latest ? 'accepted' : 'rework';
    const result = attempt.result;
    if (attempt.assigneeId !== child.agentId || attempt.status !== expectedStatus
      || attempt.review?.decision !== (latest ? 'accept' : 'rework')
      || (latest && (step.childHandoffId !== id || step.assigneeId !== child.agentId || JSON.stringify(step.result) !== JSON.stringify(result)))
      || !Number.isSafeInteger(attempt.attempt) || attempt.attempt < 1 || attempt.attempt > step.attempt
      || child.requestId !== goalWorkflowRequestIdFor(parent.handoffId, step.id, attempt.attempt)
      || result?.source !== 'owner' || result.actorId !== null || result.recoveredFiles
      || typeof result.summary !== 'string' || !result.summary.trim()
      || attempt.resultDigest !== createHash('sha256').update(JSON.stringify(result)).digest('hex')) return false;
    return true;
  }

  cardArchiveBlockers(cardId) {
    const blockers = [];
    const hasWorkflows = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflows'").get());
    const workflows = new Map();
    if (hasWorkflows) {
      for (const row of this.db.prepare(`SELECT w.handoff_id AS id,w.workflow_json,w.binding_json FROM workbench_goal_workflows w
        JOIN workbench_handoffs h ON h.id=w.handoff_id WHERE h.card_id=? AND ${taskArchiveFilter(this.db, 'handoff', 'h.id')} ORDER BY w.updated_at,w.handoff_id`).all(cardId)) {
        try { workflows.set(row.id, { workflow: JSON.parse(row.workflow_json), binding: row.binding_json }); }
        catch { workflows.set(row.id, {}); }
      }
    }
    for (const row of this.db.prepare(`SELECT h.id,h.execution_status AS status,q.state AS queueState FROM workbench_handoffs h
      LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id
      WHERE h.card_id=? AND ${taskArchiveFilter(this.db, 'handoff', 'h.id')}
        AND h.execution_status IN ('pending','starting','running','interrupted') ORDER BY h.created_at,h.id`).all(cardId)) {
      if (row.status === 'pending' && row.queueState === 'cancelled') continue;
      const saved = workflows.get(row.id);
      if (hasWorkflows && row.status === 'pending' && row.queueState === null
        && this.workflowHandoffStatusForArchive(row.id, cardId, saved?.workflow, saved?.binding)) continue;
      blockers.push({ kind: 'unfinished-handoff', id: row.id, status: row.status });
    }
    for (const row of this.db.prepare(`SELECT target.id,target.status FROM workbench_unassigned_targets target
      WHERE target.card_id=? AND ${taskArchiveFilter(this.db, 'target', 'target.id')} ORDER BY target.created_at,target.id`).all(cardId)) blockers.push({ kind: 'pending-target', id: row.id, status: row.status });
    for (const row of this.db.prepare(`SELECT r.id,r.status FROM workbench_review_requests r
      JOIN workbench_handoffs h ON h.id=r.handoff_id WHERE h.card_id=? AND ${taskArchiveFilter(this.db, 'handoff', 'h.id')} AND r.status IN ('pending_review','pending_user')
      ORDER BY r.created_at,r.id`).all(cardId)) blockers.push({ kind: 'pending-acceptance', id: row.id, status: row.status });
    if (hasWorkflows) {
      for (const [id, { workflow }] of workflows) {
        if (!workflow) { blockers.push({ kind: 'workflow-state-unreadable', id }); continue; }
        if (workflow.status === 'active') blockers.push({ kind: 'active-workflow', id, status: workflow.status });
        for (const acceptance of pendingWorkflowDeliveryAcceptances(workflow)) {
          blockers.push({ kind: 'pending-delivery-acceptance', id: `${acceptance.handoffId}:${acceptance.stepId}:${acceptance.attempt}` });
        }
      }
    }
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_decisions'").get()) {
      for (const row of this.db.prepare(`SELECT d.decision_id AS id,d.status FROM workbench_goal_workflow_decisions d
        JOIN workbench_handoffs h ON h.id=d.root_handoff_id WHERE h.card_id=? AND ${taskArchiveFilter(this.db, 'handoff', 'h.id')} AND d.status='pending_user'
        ORDER BY d.updated_at,d.decision_id`).all(cardId)) blockers.push({ kind: 'pending-workflow-decision', id: row.id, status: row.status });
    }
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuations'").get()) {
      for (const row of this.db.prepare(`SELECT g.grant_id AS id,g.status FROM workbench_goal_workflow_continuations g
        JOIN workbench_handoffs h ON h.id=g.root_handoff_id WHERE h.card_id=? AND g.status IN ('active','paused')
        AND EXISTS (SELECT 1 FROM workbench_goal_workflow_continuation_tasks t WHERE t.root_handoff_id=g.root_handoff_id
          AND t.status IN ('launch_claimed','queued','running')) ORDER BY g.created_at,g.grant_id`).all(cardId)) {
        blockers.push({ kind: 'active-workflow', id: row.id, status: row.status });
      }
    }
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()) {
      for (const row of this.db.prepare(`SELECT t.request_id AS id,t.status FROM workbench_goal_workflow_continuation_tasks t
        JOIN workbench_handoffs h ON h.id=t.root_handoff_id WHERE h.card_id=? AND t.status IN ('launch_claimed','queued','running')
        ORDER BY t.request_id`).all(cardId)) blockers.push({ kind: 'active-workflow-task', id: row.id, status: row.status });
    }
    return blockers;
  }

  requireActiveCard(cardId) {
    const row = this.db.prepare('SELECT deleted_at,archived_at FROM workbench_cards WHERE id=?').get(cardId);
    if (!row || row.deleted_at !== null) throw new Error('card-not-found');
    if (row.archived_at !== null) throw new Error('card-archived');
  }

  getCard(id) {
    const row = this.db.prepare('SELECT * FROM workbench_cards WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!row) return null;
    return toCard(row, this.listMetrics(id));
  }

  listCardLinks(cardId) {
    if (!this.db.prepare('SELECT id FROM workbench_cards WHERE id=? AND deleted_at IS NULL').get(cardId)) throw new Error('card-not-found');
    return this.db.prepare(`SELECT card_id AS cardId, related_card_id AS relatedCardId
      FROM workbench_card_links WHERE card_id=? OR related_card_id=? ORDER BY card_id, related_card_id`).all(cardId, cardId);
  }

  addCardLink(cardId, relatedCardId) {
    if (typeof cardId !== 'string' || !cardId || typeof relatedCardId !== 'string' || !relatedCardId) throw new Error('invalid-card-id');
    if (cardId === relatedCardId) throw new Error('card-link-self');
    const [first, second] = normalizeCardLink(cardId, relatedCardId);
    return this.transaction(() => {
      this.requireActiveCard(first);
      this.requireActiveCard(second);
      this.db.prepare('INSERT INTO workbench_card_links (card_id, related_card_id, created_at) VALUES (?,?,?) ON CONFLICT(card_id, related_card_id) DO NOTHING')
        .run(first, second, new Date().toISOString());
      return { cardId: first, relatedCardId: second };
    });
  }

  removeCardLink(cardId, relatedCardId) {
    if (typeof cardId !== 'string' || !cardId || typeof relatedCardId !== 'string' || !relatedCardId) throw new Error('invalid-card-id');
    const [first, second] = normalizeCardLink(cardId, relatedCardId);
    return this.transaction(() => {
      this.requireActiveCard(first);
      this.requireActiveCard(second);
      const result = this.db.prepare('DELETE FROM workbench_card_links WHERE card_id=? AND related_card_id=?').run(first, second);
      return { removed: Number(result.changes) };
    });
  }

  listMetrics(cardId) {
    return this.db.prepare('SELECT * FROM workbench_metrics WHERE card_id = ? ORDER BY updated_at DESC, name').all(cardId).map(toMetric);
  }

  listMetricsForCards(cardIds) {
    const metrics = new Map(cardIds.map((id) => [id, []]));
    for (let start = 0; start < cardIds.length; start += 500) {
      const ids = cardIds.slice(start, start + 500);
      const placeholders = ids.map(() => '?').join(',');
      const rows = this.db.prepare(`SELECT * FROM workbench_metrics WHERE card_id IN (${placeholders}) ORDER BY updated_at DESC, name`).all(...ids);
      for (const row of rows) metrics.get(row.card_id).push(toMetric(row));
    }
    return metrics;
  }

  listMetricHistory(cardId, metricId) {
    if (!this.db.prepare('SELECT id FROM workbench_cards WHERE id=? AND deleted_at IS NULL').get(cardId)) throw new Error('card-not-found');
    if (!this.db.prepare('SELECT id FROM workbench_metrics WHERE id=? AND card_id=?').get(metricId, cardId)) throw new Error('metric-not-found');
    return this.db.prepare('SELECT * FROM workbench_metric_history WHERE card_id=? AND metric_id=? ORDER BY history_id DESC').all(cardId, metricId).map((row) => ({
      id: Number(row.history_id), cardId: row.card_id, metricId: row.metric_id, name: row.name, value: row.value == null ? null : Number(row.value),
      unit: row.unit, period: row.period, source: row.source, sourceLabel: row.source_label, updatedAt: row.updated_at, capturedAt: row.captured_at,
    }));
  }

  saveCard(input) {
    const title = requiredText(input.title, 'title', 120);
    const projectName = optionalText(input.projectName, 'project-name', 120);
    const groupName = input.groupName === undefined ? undefined : optionalText(input.groupName, 'group-name', 80);
    const description = typeof input.description === 'string' ? input.description.trim().slice(0, 4000) : '';
    const responsibleAgentId = optionalText(input.responsibleAgentId, 'agent-id', 80);
    const createOnly = input.createOnly === true;
    const hasExpectedBaseline = Object.hasOwn(input, 'expectedBaseline');
    if ((Object.hasOwn(input, 'createOnly') && !createOnly)
      || (createOnly && (typeof input.id !== 'string' || !input.id.trim() || hasExpectedBaseline))) throw new Error('invalid-card-create-only');
    if (hasExpectedBaseline && (typeof input.id !== 'string' || !input.id.trim())) throw new Error('invalid-card-expected-baseline');
    const expectedBaseline = hasExpectedBaseline ? normalizeCardBaseline(input.expectedBaseline) : null;
    const id = input.id ?? randomUUID();
    const at = new Date().toISOString();
    this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM workbench_cards WHERE id = ?').get(id);
      if (existing && existing.deleted_at !== null) {
        if (createOnly || expectedBaseline) throw cardVersionConflict();
        throw new Error('card-not-found');
      }
      const content = {
        title,
        projectName,
        groupName: groupName === undefined
          ? (createOnly ? null : expectedBaseline ? expectedBaseline.groupName : existing?.group_name ?? null)
          : groupName,
        responsibleAgentId,
        description,
      };
      if (createOnly && existing) {
        if (!cardContentMatchesRow(existing, content)) throw cardVersionConflict();
        return;
      }
      if (expectedBaseline) {
        if (!existing) throw cardVersionConflict();
        const same = cardContentMatchesRow(existing, content);
        if (!matchesCardBaseline(existing, expectedBaseline)) {
          if (same) return;
          throw cardVersionConflict();
        }
        if (same) return;
      }
      if (existing?.archived_at !== null && existing?.archived_at !== undefined) throw new Error('card-archived');
      if (responsibleAgentId) this.requireEligibleAgent(responsibleAgentId, projectName);
      if (existing) {
        this.db.prepare(`UPDATE workbench_cards SET title=?, project_name=?, group_name=?, responsible_agent_id=?, description=?, updated_at=? WHERE id=?`)
          .run(content.title, content.projectName, content.groupName, content.responsibleAgentId, content.description, at, id);
      } else {
        this.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,group_name,responsible_agent_id,description,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(id, content.title, content.projectName, content.groupName, content.responsibleAgentId, content.description, at, at);
      }
    });
    return this.getCard(id);
  }

  deleteCard(cardId) {
    const id = requiredText(cardId, 'card-id', 80);
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT deleted_at,archived_at FROM workbench_cards WHERE id=?').get(id);
      if (!existing) throw new Error('card-not-found');
      if (existing.deleted_at !== null) return { deleted: true };
      if (existing.archived_at !== null) throw new Error('card-archived');
      const at = new Date().toISOString();
      this.db.prepare('UPDATE workbench_cards SET deleted_at=?,updated_at=? WHERE id=?').run(at, at, id);
      this.db.prepare('DELETE FROM workbench_card_links WHERE card_id=? OR related_card_id=?').run(id, id);
      this.db.prepare(`UPDATE workbench_unassigned_targets SET card_id=NULL,status='pending_attribution',revision=revision+1,attribution_question=NULL
        WHERE card_id=?`).run(id);
      return { deleted: true };
    });
  }

  saveMetric(input) {
    const cardId = requiredText(input.cardId, 'card-id', 80);
    const name = requiredText(input.name, 'metric-name', 120);
    const unit = typeof input.unit === 'string' ? input.unit.trim().slice(0, 40) : '';
    const period = typeof input.period === 'string' ? input.period.trim().slice(0, 120) : '';
    const sourceLabel = typeof input.sourceLabel === 'string' ? input.sourceLabel.trim().slice(0, 120) : '';
    const value = input.value === '' || input.value == null ? null : Number(input.value);
    if (!isValidMetricValue(value)) throw new Error('invalid-metric-value');
    if (input.source !== undefined && input.source !== 'manual') throw new Error('unsupported-metric-source');
    const createOnly = input.createOnly === true;
    if ((input.createOnly !== undefined && !createOnly)
      || (createOnly && (typeof input.id !== 'string' || !input.id.trim() || Object.hasOwn(input, 'expectedBaseline')))) throw new Error('invalid-metric-create-only');
    const expectedBaseline = input.expectedBaseline ?? null;
    const id = input.id ?? randomUUID();
    const at = new Date().toISOString();
    this.transaction(() => {
      const existing = createOnly
        ? this.db.prepare('SELECT * FROM workbench_metrics WHERE id = ?').get(id)
        : this.db.prepare('SELECT * FROM workbench_metrics WHERE id = ? AND card_id = ?').get(id, cardId);
      const same = Boolean(existing && existing.card_id === cardId && existing.name === name && (existing.value == null ? null : Number(existing.value)) === value
        && existing.unit === unit && existing.period === period && existing.source === 'manual' && existing.source_label === sourceLabel);
      if (createOnly && existing) {
        if (!same) {
          const error = new Error('metric-version-conflict');
          error.code = 'metric-version-conflict';
          throw error;
        }
        return;
      }
      if (existing) {
        if (expectedBaseline && !matchesMetricBaseline(existing, expectedBaseline)) {
          if (same) return;
          const error = new Error('metric-version-conflict');
          error.code = 'metric-version-conflict';
          throw error;
        }
        if (same) return;
        this.requireActiveCard(cardId);
        appendMetricHistory(this.db, existing, at);
        this.db.prepare("UPDATE workbench_metrics SET name=?,value=?,unit=?,period=?,source='manual',source_label=?,updated_at=? WHERE id=? AND card_id=?")
          .run(name, value, unit, period, sourceLabel, at, id, cardId);
      } else {
        if (expectedBaseline) {
          const error = new Error('metric-version-conflict');
          error.code = 'metric-version-conflict';
          throw error;
        }
        this.requireActiveCard(cardId);
        this.db.prepare("INSERT INTO workbench_metrics (id,card_id,name,value,unit,period,source,source_label,updated_at) VALUES (?,?,?,?,?,?,'manual',?,?)").run(id, cardId, name, value, unit, period, sourceLabel, at);
      }
    });
    return this.getCard(cardId);
  }

  saveUnassignedTarget(input) {
    const saved = this.#insertUnassignedTarget(input);
    return this.getUnassignedTarget(saved.id);
  }

  async saveUnassignedTargetWithAttribution(input) {
    const saved = this.#insertUnassignedTarget(input);
    if (saved.created) {
      let capability;
      let evaluate;
      let capabilityReadFailed = false;
      try {
        capability = this.unassignedTargetAttributionCapability;
        evaluate = capability?.evaluate;
        if (capability?.syntheticOnly !== true || typeof evaluate !== 'function') evaluate = null;
      } catch { evaluate = null; capabilityReadFailed = true; }
      if (evaluate) await this.#evaluateUnassignedTarget(saved.id, 0, capability, evaluate);
      else if (capability == null && !capabilityReadFailed) this.#applyLocalExactTitleAttribution(saved.id, 0);
    }
    return this.getUnassignedTarget(saved.id);
  }

  #insertUnassignedTarget(input) {
    const record = plainRecord(input, ['requestId', 'goal', 'intent']);
    if (!record || !Object.hasOwn(record, 'requestId') || !Object.hasOwn(record, 'goal')) throw new Error('invalid-unassigned-target-request');
    const intent = normalizeHandoffIntent(record.intent);
    if (Object.keys(record).length !== (intent ? 3 : 2)) throw new Error('invalid-unassigned-target-request');
    const goal = requiredText(record.goal, 'goal', 500);
    const requestId = requiredText(record.requestId, 'request-id', 80);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) throw new Error('invalid-request-id');
    const signature = JSON.stringify(intent ? [goal, { intent }] : [goal]);
    return this.transaction(() => {
      const prior = this.db.prepare('SELECT * FROM workbench_unassigned_targets WHERE request_id=?').get(requestId);
      if (prior) {
        if (prior.request_signature !== signature) throw new Error('request-id-conflict');
        if (taskIsHidden(this.db, 'target', prior.id)) throw new Error('task-lifecycle-hidden');
        return { id: prior.id, created: false };
      }
      const target = { id: randomUUID(), requestId, request_signature: signature, goal, status: 'pending_attribution', created_at: new Date().toISOString() };
      this.db.prepare(`INSERT INTO workbench_unassigned_targets (id,request_id,request_signature,goal,status,intent_json,created_at)
        VALUES (?,?,?,?,?,?,?)`).run(target.id, target.requestId, target.request_signature, target.goal, target.status,
        intent ? JSON.stringify(intent) : null, target.created_at);
      return { id: target.id, created: true };
    });
  }

  hasOperatingVideoTask(handoffId, cardId) {
    return Boolean(this.db.prepare(`SELECT 1 ${OPERATING_VIDEO_LINKS} AND link.handoff_id=? AND target.card_id=?`).get(handoffId, cardId));
  }

  listOperatingVideoTaskLinks() {
    return this.db.prepare(`SELECT link.handoff_id AS handoffId, target.card_id AS cardId ${OPERATING_VIDEO_LINKS}`).all();
  }

  listUnassignedTargets({ includeHandoffIds = false } = {}) {
    const hasContinuations = includeHandoffIds && this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuations'").get();
    const projection = includeHandoffIds ? `, link.handoff_id, (
      SELECT json_group_array(attribution.handoff_id ORDER BY attribution.target_revision DESC)
      FROM workbench_unassigned_target_attribution_handoffs attribution WHERE attribution.target_id=target.id
    ) AS attribution_handoff_ids, EXISTS(
      SELECT 1 FROM workbench_ceo_goal_plans plan WHERE plan.target_id=target.id AND plan.receipt_json IS NOT NULL
    ) AS ceo_plan_applied, ${OPERATING_VIDEO_TASK} AS operating_video, (
      SELECT CASE
        WHEN staffing.execution_status IN ('queued','starting','running') THEN 'staffing'
        WHEN planner.execution_status IN ('queued','starting','running') THEN 'planning'
      END FROM workbench_ceo_goal_automation automation
      JOIN workbench_ceo_goal_plans plan ON plan.target_id=automation.target_id AND plan.handoff_id=automation.plan_handoff_id
      JOIN workbench_handoffs planner ON planner.id=plan.handoff_id
      LEFT JOIN workbench_handoffs staffing ON staffing.id=automation.staff_handoff_id
      WHERE automation.target_id=target.id AND plan.target_revision=target.revision
        AND plan.receipt_json IS NULL AND automation.pause_reason IS NULL AND link.handoff_id IS NULL
    ) AS ceo_active_stage, (
      SELECT automation.pause_reason FROM workbench_ceo_goal_automation automation
      JOIN workbench_ceo_goal_plans plan ON plan.target_id=automation.target_id AND plan.handoff_id=automation.plan_handoff_id
      WHERE plan.target_id=target.id AND (
        plan.receipt_json IS NOT NULL AND automation.pause_reason IN ('needs-file-workspace','execution-budget')
        OR plan.receipt_json IS NULL AND automation.pause_reason='owner-declined'
      )
    ) AS ceo_pause_reason${hasContinuations ? `, EXISTS (
      SELECT 1 FROM workbench_goal_workflow_continuations grant_record WHERE grant_record.root_handoff_id=link.handoff_id
    ) AS ceo_continuation_issued` : ''}` : '';
    const join = includeHandoffIds ? 'LEFT JOIN workbench_unassigned_target_handoffs link ON link.target_id=target.id' : '';
    const visible = taskArchiveFilter(this.db, 'target', 'target.id');
    return this.db.prepare(`SELECT target.*${projection} FROM workbench_unassigned_targets target
      ${join} WHERE ${visible} ORDER BY target.created_at DESC`).all()
      .map((row) => {
        const target = this.toUnassignedTarget(row);
        if (!includeHandoffIds) return target;
        const attributionHandoffIds = JSON.parse(row.attribution_handoff_ids);
        return { ...target, handoffId: row.handoff_id, attributionHandoffId: attributionHandoffIds[0] ?? null, attributionHandoffIds,
          ...(row.ceo_plan_applied && { ceoPlanApplied: true }),
          ...(row.operating_video && { operatingVideo: true }),
          ...(row.ceo_active_stage && { ceoActiveStage: row.ceo_active_stage }),
          ...(row.ceo_pause_reason === 'needs-file-workspace' && { ceoWorkspaceRequired: true }),
          ...(row.ceo_pause_reason === 'execution-budget' && { ceoBudgetRequired: true }),
          ...(row.ceo_pause_reason === 'owner-declined' && { ceoDecisionDeclined: true }),
          ...(row.ceo_pause_reason && row.ceo_continuation_issued && { ceoContinuationIssued: true }) };
      });
  }

  toUnassignedTarget(row) {
    const cardId = row.card_id ?? row.cardId ?? null;
    return { id: row.id, requestId: row.request_id ?? row.requestId, goal: row.goal, status: cardId ? 'associated' : 'pending_attribution', cardId,
      attributionQuestion: row.attribution_question ?? row.attributionQuestion ?? null,
      intent: row.intent_json ? JSON.parse(row.intent_json) : null, createdAt: row.created_at ?? row.createdAt };
  }

  getUnassignedTarget(id) {
    if (taskIsHidden(this.db, 'target', id)) return null;
    const row = this.db.prepare('SELECT * FROM workbench_unassigned_targets WHERE id=?').get(id);
    return row ? this.toUnassignedTarget(row) : null;
  }

  async #evaluateUnassignedTarget(targetId, expectedRevision, capability, evaluate) {
    if (this.closed || taskIsHidden(this.db, 'target', targetId)) return;
    const row = this.db.prepare('SELECT id,goal,revision,card_id FROM workbench_unassigned_targets WHERE id=?').get(targetId);
    if (!row || row.revision !== expectedRevision || row.card_id !== null) return;
    const cards = this.db.prepare('SELECT id,title,project_name FROM workbench_cards WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY title COLLATE BINARY,id').all()
      .map((card) => Object.freeze({ id: card.id, title: card.title, projectName: card.project_name }));
    const knownCardIds = new Set(cards.map((card) => card.id));
    const input = Object.freeze({ target: Object.freeze({ id: row.id, goal: row.goal }), cards: Object.freeze(cards) });
    let result;
    try { result = unassignedAttributionResult(await evaluate.call(capability, input)); } catch { return; }
    if (!result || this.closed) return;
    try {
      this.transaction(() => {
        const current = this.db.prepare('SELECT * FROM workbench_unassigned_targets WHERE id=?').get(targetId);
        if (!current || current.revision !== row.revision || current.card_id !== null || taskIsHidden(this.db, 'target', targetId)) return;
        if (result.kind === 'existing_card') {
          if (!knownCardIds.has(result.cardId) || !this.db.prepare('SELECT id FROM workbench_cards WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL').get(result.cardId)) return;
          this.db.prepare('UPDATE workbench_unassigned_targets SET card_id=?,revision=revision+1 WHERE id=? AND revision=? AND card_id IS NULL')
            .run(result.cardId, targetId, row.revision);
        } else if (result.kind === 'create_card') {
          const cardId = randomUUID();
          const at = new Date().toISOString();
          this.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
            VALUES (?,?,?,NULL,?,?,?)`).run(cardId, result.title, result.projectName, result.description, at, at);
          this.db.prepare('UPDATE workbench_unassigned_targets SET card_id=?,revision=revision+1 WHERE id=? AND revision=? AND card_id IS NULL')
            .run(cardId, targetId, row.revision);
        } else if (result.kind === 'question') {
          this.db.prepare('UPDATE workbench_unassigned_targets SET attribution_question=? WHERE id=? AND revision=? AND card_id IS NULL')
            .run(result.question, targetId, row.revision);
        }
      });
    } catch { /* Invalid or conflicting evaluator outcomes leave the saved target available for manual handling. */ }
  }

  #applyLocalExactTitleAttribution(targetId, expectedRevision) {
    this.transaction(() => {
      const target = this.db.prepare('SELECT id,goal,revision,card_id FROM workbench_unassigned_targets WHERE id=?').get(targetId);
      if (!target || target.revision !== expectedRevision || target.card_id !== null || taskIsHidden(this.db, 'target', targetId)) return;
      const matches = this.db.prepare('SELECT id FROM workbench_cards WHERE title=? COLLATE BINARY AND deleted_at IS NULL AND archived_at IS NULL').all(target.goal);
      if (matches.length === 1) {
        this.db.prepare('UPDATE workbench_unassigned_targets SET card_id=?,revision=revision+1,attribution_question=NULL WHERE id=? AND revision=? AND card_id IS NULL')
          .run(matches[0].id, targetId, expectedRevision);
      } else {
        const question = matches.length > 1
          ? `有 ${matches.length} 张业务卡片标题完全相同，请手动选择归属。`
          : '没有标题完全一致的现有业务卡片，请手动选择归属。';
        this.db.prepare('UPDATE workbench_unassigned_targets SET attribution_question=? WHERE id=? AND revision=? AND card_id IS NULL')
          .run(question, targetId, expectedRevision);
      }
    });
  }

  updateUnassignedTargetCard(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
      || Reflect.ownKeys(input).length !== 3 || !['targetId', 'cardId', 'expectedCardId'].every((key) => Reflect.ownKeys(input).includes(key))
      || ['targetId', 'cardId', 'expectedCardId'].some((key) => !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key) ?? {}, 'value'))) throw new Error('invalid-unassigned-target-update');
    const targetId = requiredText(input.targetId, 'target-id', 80);
    const cardId = input.cardId === null ? null : requiredText(input.cardId, 'card-id', 80);
    const expectedCardId = input.expectedCardId === null ? null : requiredText(input.expectedCardId, 'expected-card-id', 80);
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM workbench_unassigned_targets WHERE id=?').get(targetId);
      if (!row || taskIsHidden(this.db, 'target', targetId)) throw new Error('unassigned-target-not-found');
      if ((row.card_id ?? null) === cardId) return this.toUnassignedTarget(row);
      if ((row.card_id ?? null) !== expectedCardId) throw new Error('unassigned-target-version-conflict');
      if (cardId !== null) this.requireActiveCard(cardId);
      this.db.prepare('UPDATE workbench_unassigned_targets SET card_id=?,revision=revision+1 WHERE id=?').run(cardId, targetId);
      return this.toUnassignedTarget(this.db.prepare('SELECT * FROM workbench_unassigned_targets WHERE id=?').get(targetId));
    });
  }

  restoreArchiveHandoff({ originalTaskId, cardId, agentId, goal, sourceBindingId, sourceManifestDigest,
    evidenceDigest, createdAt, checkpoint, operatingVideo = false, unstarted = false } = {}) {
    if (typeof originalTaskId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(originalTaskId)
      || typeof sourceBindingId !== 'string' || !sourceBindingId.trim() || sourceBindingId.length > 120
      || ![sourceManifestDigest, evidenceDigest].every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))
      || typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))
      || typeof operatingVideo !== 'boolean' || typeof unstarted !== 'boolean'
      || !checkpoint || Object.keys(checkpoint).some(key => !['stage', 'nextStep', 'progress', 'blockers', 'verifiedReferences'].includes(key))
      || checkpoint.blockers !== undefined && (!Array.isArray(checkpoint.blockers) || checkpoint.blockers.length > 30
        || checkpoint.blockers.some(text => typeof text !== 'string' || text.length > 1000))
      || checkpoint.verifiedReferences !== undefined && (!Array.isArray(checkpoint.verifiedReferences) || checkpoint.verifiedReferences.length > 50
        || checkpoint.verifiedReferences.some(reference => !reference || Object.keys(reference).length !== 2
          || typeof reference.path !== 'string' || !reference.path || reference.path.length > 500
          || /[:\u0000-\u001f\u007f]/.test(reference.path) || /^[\\/]/.test(reference.path) || reference.path.split(/[\\/]/).includes('..')
          || typeof reference.digest !== 'string' || !/^[0-9a-f]{64}$/.test(reference.digest)))) {
      throw new Error('archive-recovery-continuation-invalid');
    }
    const taskGoal = requiredText(goal, 'goal', 500);
    const recovery = { sourceBindingId, sourceManifestDigest, evidenceDigest,
      ...(operatingVideo ? { operatingVideo: true } : {}),
      ...(unstarted ? { unstarted: true } : {}),
      checkpoint: { stage: requiredText(checkpoint.stage, 'recovery-stage', 4000),
        progress: typeof checkpoint.progress === 'string' ? checkpoint.progress.slice(0, 4000) : '',
        nextStep: requiredText(checkpoint.nextStep, 'recovery-next-step', 1000),
        ...(checkpoint.blockers?.length ? { blockers: [...checkpoint.blockers] } : {}),
        ...(checkpoint.verifiedReferences?.length ? { verifiedReferences: checkpoint.verifiedReferences.map(({ path, digest }) => ({ path, digest })) } : {}) } };
    return this.transaction(() => {
      if (taskIsHidden(this.db, 'handoff', originalTaskId) || taskIsHidden(this.db, 'target', originalTaskId)
        || this.db.prepare('SELECT 1 FROM workbench_unassigned_targets WHERE id=?').get(originalTaskId)) {
        throw new Error('archive-recovery-local-task-conflict');
      }
      const current = this.getHandoff(originalTaskId);
      if (current) {
        if (current.cardId !== cardId || current.goal !== taskGoal || current.createdAt !== createdAt
          || JSON.stringify(current.snapshot.archiveRecovery) !== JSON.stringify(recovery)) throw new Error('archive-recovery-local-task-conflict');
        return current;
      }
      return this.createHandoff({ requestId: randomUUID(), cardId, agentId, goal: taskGoal, requireCardAssignee: true },
        null, { archiveRecovery: { id: originalTaskId, createdAt, recovery } });
    });
  }

  createHandoff(input, onCreated = null, { requireNew = false, ceoPlanScope = null, ceoStaffingScope = null, workflowContext = null, archiveRecovery = null, douyinObservation = null } = {}) {
    if (typeof requireNew !== 'boolean') throw new Error('invalid-handoff-require-new');
    if (onCreated !== null && typeof onCreated !== 'function') throw new Error('invalid-handoff-callback');
    if (workflowContext !== null && (!workflowContext || workflowContext.version !== 1
      || typeof workflowContext.rootGoal !== 'string' || workflowContext.rootGoal.length > 500
      || typeof workflowContext.rootHandoffId !== 'string' || workflowContext.rootHandoffId.length > 80
      || typeof workflowContext.stepId !== 'string' || workflowContext.stepId.length > 80
      || !Number.isSafeInteger(workflowContext.attempt) || workflowContext.attempt < 1
      || workflowContext.douyinObservationDigest !== undefined && !/^[a-f0-9]{64}$/.test(workflowContext.douyinObservationDigest)
      || workflowContext.precedingStep !== null && (!workflowContext.precedingStep
        || typeof workflowContext.precedingStep.id !== 'string' || workflowContext.precedingStep.id.length > 80
        || !Number.isSafeInteger(workflowContext.precedingStep.attempt) || workflowContext.precedingStep.attempt < 1
        || workflowContext.precedingStep.status !== 'accepted'
        || typeof workflowContext.precedingStep.resultDigest !== 'string' || !/^[a-f0-9]{64}$/.test(workflowContext.precedingStep.resultDigest)
        || workflowContext.precedingStep.summary !== undefined && (typeof workflowContext.precedingStep.summary !== 'string'
          || workflowContext.precedingStep.summary.length > GOAL_WORKFLOW_RESULT_SUMMARY_LIMIT
          || typeof workflowContext.precedingStep.sourceAuthorizationId !== 'string'
          || workflowContext.precedingStep.sourceAuthorizationId.length > 120)))) {
      throw new Error('invalid-workflow-handoff-context');
    }
    if (Object.hasOwn(input ?? {}, 'purpose') || input?.query !== undefined && input.query !== true) throw new Error('invalid-handoff-query');
    const query = input?.query === true;
    const intent = normalizeHandoffIntent(input?.intent);
    if (query && (input?.temporaryReason !== undefined || intent !== null)) throw new Error('handoff-query-temporary-assignment-unsupported');
    const goal = requiredText(input.goal, 'goal', 500);
    const cardId = input.cardId === null && query ? null : requiredText(input.cardId, 'card-id', 80);
    if (douyinObservation && (query || douyinObservation.cardId !== cardId)) throw new Error('douyin-observation-card-mismatch');
    const queryScope = input.queryScope ?? null;
    if (ceoPlanScope && (!query || cardId !== null || input.agentId !== DEFAULT_CEO_AGENT_ID)) throw new Error('ceo-plan-query-scope-required');
    if (ceoStaffingScope && (!query || cardId !== null || ceoPlanScope)) throw new Error('ceo-staffing-query-scope-required');
    if (query && cardId === null && (!queryScope || queryScope.version !== 1 || queryScope.kind !== 'question-only'
      || Object.keys(queryScope).some((key) => !['version', 'kind'].includes(key)))) throw new Error('query-question-only-scope-required');
    if ((!query || cardId !== null) && queryScope !== null) throw new Error('invalid-handoff-query-scope');
    const agentId = requiredText(input.agentId, 'agent-id', 80);
    const temporaryReason = input.temporaryReason === undefined ? null : requiredText(input.temporaryReason, 'temporary-reason', 240);
    if (input.requireCardAssignee !== undefined && (input.requireCardAssignee !== true || cardId === null || temporaryReason !== null)) {
      throw new Error('invalid-handoff-card-assignee-check');
    }
    const requestId = requiredText(input.requestId, 'request-id', 80);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) throw new Error('invalid-request-id');
    const signature = temporaryReason === null
      ? handoffSignature({ goal, cardId, agentId, ...(query ? { query: true, ...(queryScope ? { queryScope } : {}) } : {}), ...(intent ? { intent } : {}), ...(workflowContext ? { workflowContext } : {}) })
      : JSON.stringify([goal, cardId, agentId, temporaryReason, ...(intent ? [{ intent }] : []), ...(workflowContext ? [{ workflowContext }] : [])]);
    return this.transaction(() => {
      if (workflowContext && taskIsHidden(this.db, 'handoff', workflowContext.rootHandoffId)) throw new Error('task-lifecycle-hidden');
      const prior = this.db.prepare('SELECT * FROM workbench_handoffs WHERE request_id = ?').get(requestId);
      if (prior) {
        if (requireNew) throw new Error('handoff-request-already-exists');
        if (prior.request_signature !== signature) throw new Error('request-id-conflict');
        const handoff = this.getHandoff(prior.id);
        if (!handoff) throw new Error('task-lifecycle-hidden');
        if (onCreated) onCreated(handoff);
        return handoff;
      }
      const card = cardId === null ? null : this.getCard(cardId);
      if (cardId !== null && !card) throw new Error('card-not-found');
      if (cardId !== null) this.requireActiveCard(cardId);
      if (cardId === null && !query) throw new Error('handoff-card-required');
      if (input.requireCardAssignee && card.responsibleAgentId !== agentId) throw new Error('handoff-card-owner-changed');
      const isTemporary = temporaryReason !== null;
      let agent;
      if (isTemporary) {
        if (agentId === card.responsibleAgentId) throw new Error('temporary-agent-must-differ');
        if (typeof card.projectName !== 'string' || !card.projectName.trim()) throw new Error('temporary-agent-project-required');
        agent = this.requireEligibleAgent(agentId, card.projectName);
        if (agent.projectName !== card.projectName) throw new Error('temporary-agent-must-belong-to-project');
      } else {
        agent = this.requireEligibleAgent(agentId, card?.projectName ?? null);
      }
      const queryThreadId = query ? randomUUID() : null;
      const snapshot = {
        version: 1,
        capturedAt: new Date().toISOString(),
        goal,
        ...(query ? { purpose: 'query' } : {}),
        card: card ?? null,
        ...(queryScope ? { queryScope } : {}),
        ...(ceoPlanScope && { ceoPlanScope }),
        ...(ceoStaffingScope && { ceoStaffingScope }),
        ...(workflowContext ? { workflowContext: structuredClone(workflowContext) } : {}),
        ...(douyinObservation ? { douyinObservation: structuredClone(douyinObservation) } : {}),
        ...(archiveRecovery ? { archiveRecovery: archiveRecovery.recovery } : {}),
        ...(query ? { queryThread: { threadId: queryThreadId, turnNumber: 1 }, queryHistory: [] } : {}),
        ...(intent ? { intent } : {}),
        agent: {
          id: agent.id,
          name: agent.name,
          description: agent.description,
          projectName: agent.projectName,
          roleLabel: agent.roleLabel,
          position: this.org.listPositions().find((row) => row.id === agent.positionId) ?? null,
          skills: this.org.listActiveSkills().filter((row) => agent.skillIds.includes(row.id)),
        },
        ...(isTemporary ? { temporaryAssignment: { reason: temporaryReason, scope: 'this_handoff_only' } } : {}),
      };
      const id = archiveRecovery?.id ?? randomUUID();
      const createdAt = archiveRecovery?.createdAt ?? new Date().toISOString();
      this.db.prepare(`INSERT INTO workbench_handoffs (id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(id, requestId, signature, goal, cardId, agentId, JSON.stringify(snapshot), HANDOFF_STATUS, createdAt);
      if (query) {
        this.db.prepare(`INSERT INTO workbench_query_threads
          (thread_id,root_handoff_id,agent_id,scope_digest,status,created_at) VALUES(?,?,?,?, 'open',?)`)
          .run(queryThreadId, id, agentId, queryThreadScopeDigest(snapshot), createdAt);
        this.db.prepare(`INSERT INTO workbench_query_turns(thread_id,turn_number,handoff_id,parent_handoff_id,created_at)
          VALUES(?,1,?,NULL,?)`).run(queryThreadId, id, createdAt);
      }
      const handoff = this.getHandoff(id);
      if (onCreated) onCreated(handoff);
      return handoff;
    });
  }

  getQueryThread(threadId) {
    const thread = this.db.prepare('SELECT * FROM workbench_query_threads WHERE thread_id=?').get(threadId);
    if (!thread) return null;
    const turns = this.db.prepare(`SELECT t.turn_number AS turnNumber,t.handoff_id AS handoffId,t.parent_handoff_id AS parentHandoffId,
      h.goal,h.execution_status AS status,h.execution_session_id AS sessionId,h.execution_request_id AS requestId,
      h.execution_result_json AS result,h.execution_error AS error,h.execution_completed_at AS completedAt
      FROM workbench_query_turns t JOIN workbench_handoffs h ON h.id=t.handoff_id
      WHERE t.thread_id=? ORDER BY t.turn_number`).all(threadId).map((turn) => ({ ...turn,
      result: turn.result ? JSON.parse(turn.result) : null }));
    return { threadId: thread.thread_id, rootHandoffId: thread.root_handoff_id, agentId: thread.agent_id,
      scopeDigest: thread.scope_digest, nativeAuthorizationId: thread.native_authorization_id,
      status: thread.status, createdAt: thread.created_at, turns };
  }

  isCurrentCeoGoalPlanHandoff(handoffId) {
    return Boolean(this.db.prepare(`SELECT 1 FROM workbench_ceo_goal_plans p
      JOIN workbench_unassigned_targets t ON t.id=p.target_id AND t.revision=p.target_revision
      WHERE p.handoff_id=? AND p.receipt_json IS NULL AND NOT EXISTS (
        SELECT 1 FROM workbench_unassigned_target_handoffs link WHERE link.target_id=t.id
      )`).get(handoffId));
  }

  createQueryFollowup({ threadId, goal, requestId, expectedParentHandoffId }) {
    const threadKey = requiredText(threadId, 'query-thread-id', 80);
    const question = requiredText(goal, 'goal', 500);
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      throw new Error('invalid-request-id');
    }
    return this.transaction(() => {
      const thread = this.db.prepare('SELECT * FROM workbench_query_threads WHERE thread_id=?').get(threadKey);
      if (!thread || taskIsHidden(this.db, 'handoff', thread.root_handoff_id)) throw new Error('query-thread-unavailable');
      const existing = this.db.prepare(`SELECT h.*,t.thread_id AS query_thread_id,t.parent_handoff_id AS query_parent_handoff_id FROM workbench_handoffs h
        LEFT JOIN workbench_query_turns t ON t.handoff_id=h.id WHERE h.request_id=?`).get(requestId);
      if (existing) {
        if (existing.query_thread_id !== threadKey || existing.goal !== question) throw new Error('query-thread-request-id-conflict');
        if (expectedParentHandoffId !== undefined && existing.query_parent_handoff_id !== expectedParentHandoffId) {
          throw new Error('query-thread-request-id-conflict');
        }
        return this.getHandoff(existing.id);
      }
      const rootCardId = this.db.prepare('SELECT card_id FROM workbench_handoffs WHERE id=?').get(thread.root_handoff_id)?.card_id;
      if (rootCardId) this.requireActiveCard(rootCardId);
      if (thread.status !== 'open' || !thread.native_authorization_id) throw new Error('query-thread-unavailable');
      const latestTurn = this.db.prepare(`SELECT t.handoff_id FROM workbench_query_turns t
        WHERE t.thread_id=? ORDER BY t.turn_number DESC LIMIT 1`).get(threadKey);
      if (expectedParentHandoffId !== undefined && latestTurn?.handoff_id !== expectedParentHandoffId) {
        throw new Error('query-thread-parent-changed');
      }
      const latest = latestTurn && this.getHandoff(latestTurn.handoff_id);
      if (!latest || latest.execution.status !== 'completed' || !latest.execution.result?.summary) {
        throw new Error('query-thread-latest-turn-not-completed');
      }
      if (latest.cardId) this.requireActiveCard(latest.cardId);
      const grantRow = this.db.prepare('SELECT * FROM workbench_native_text_authorizations WHERE authorization_id=?')
        .get(thread.native_authorization_id);
      const root = this.getHandoff(thread.root_handoff_id);
      if (root?.snapshot?.ceoPlanScope || root?.snapshot?.ceoStaffingScope) throw new Error('ceo-plan-use-clarification');
      const employee = root && this.getEnabledAgentProfile(root.agentId);
      if (!employee) throw new Error('query-thread-agent-inactive');
      const authorizationHandoff = grantRow && this.getHandoff(grantRow.handoff_id);
      const selected = root && this.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(root.agentId);
      const selection = selected ? { source: 'agent', selection: { provider: selected.provider, model: selected.model } }
        : { source: 'dsh-default', selection: null };
      const authorizationStatus = grantRow?.revoked_at ? 'revoked' : grantRow?.expires_at <= Date.now() ? 'expired'
        : grantRow?.model_requests >= grantRow?.max_model_requests ? 'exhausted' : 'active';
      if (!grantRow || !authorizationHandoff || grantRow.employee_id !== thread.agent_id
        || grantRow.snapshot_digest !== createHash('sha256').update(JSON.stringify(authorizationHandoff.snapshot), 'utf8').digest('hex')
        || grantRow.instructions_digest !== createHash('sha256').update(employee?.instructions ?? '', 'utf8').digest('hex')
        || grantRow.model_selection_json !== JSON.stringify(selection)
        || !['active', 'revoked', 'expired', 'exhausted'].includes(authorizationStatus)) {
        throw new Error('query-thread-authorization-unavailable');
      }
      if (!root || root.agentId !== thread.agent_id || root.snapshot.purpose !== 'query'
        || queryThreadScopeDigest(root.snapshot) !== thread.scope_digest
        || latest.snapshot.queryThread?.threadId !== threadKey) throw new Error('query-thread-scope-changed');
      const priorTurns = this.db.prepare(`SELECT h.goal,h.execution_result_json AS result
        FROM workbench_query_turns t JOIN workbench_handoffs h ON h.id=t.handoff_id
        WHERE t.thread_id=? ORDER BY t.turn_number`).all(threadKey).map((turn) => ({ question: turn.goal,
        summary: turn.result ? JSON.parse(turn.result).summary : '' }));
      const contextLimit = 6;
      const queryHistory = priorTurns.slice(-contextLimit);
      const snapshot = structuredClone(root.snapshot);
      const turnNumber = priorTurns.length + 1;
      snapshot.goal = question;
      snapshot.capturedAt = new Date().toISOString();
      snapshot.queryThread = { threadId: threadKey, turnNumber };
      snapshot.queryHistory = queryHistory;
      snapshot.queryHistoryOmitted = Math.max(0, priorTurns.length - queryHistory.length);
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const signature = JSON.stringify([question, root.cardId, root.agentId,
        { purpose: 'query', queryThreadId: threadKey, turnNumber }]);
      this.db.prepare(`INSERT INTO workbench_handoffs (id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(id, requestId, signature, question, root.cardId, root.agentId, JSON.stringify(snapshot), HANDOFF_STATUS, createdAt);
      this.db.prepare(`INSERT INTO workbench_query_turns(thread_id,turn_number,handoff_id,parent_handoff_id,created_at)
        VALUES(?,?,?,?,?)`).run(threadKey, turnNumber, id, latest.id, createdAt);
      return this.getHandoff(id);
    });
  }

  getHandoff(id, { includeSessionUsage = false, includeHidden = false } = {}) {
    if (!includeHidden && taskIsHidden(this.db, 'handoff', id ?? null)) return null;
    const row = this.db.prepare(`${HANDOFF_SELECT} WHERE h.id = ?`).get(id);
    if (!row) return null;
    const handoff = toHandoff(row);
    if (includeSessionUsage) {
      const { sessionId, requestId, startedAt, modelSelection } = handoff.execution;
      handoff.agentSessionUsage = sessionId !== null && requestId !== null && row.execution_source_id === null
        ? { employeeId: handoff.agentId, taskId: handoff.id, sessionId, requestId, modelSelection,
          status: row.execution_status, startedAt, sessionStatus: row.execution_model_selection_json ? 'created' : 'assigned_unverified' }
        : null;
    }
    return this.attachNativeModelUsage([handoff])[0];
  }

  getHandoffCreateReceipt(requestId) {
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      throw new Error('invalid-handoff-create-request-id');
    }
    const row = this.db.prepare('SELECT id FROM workbench_handoffs WHERE request_id=?').get(requestId);
    return row ? this.getHandoff(row.id) : null;
  }

  inspectTaskExecutionHost(id, requestId) {
    const row = typeof requestId === 'string' && this.db.prepare(
      'SELECT execution_host_json FROM workbench_handoffs WHERE id=? AND execution_request_id=?',
    ).get(id, requestId);
    return compareTaskExecutionHost(row?.execution_host_json, requestId, captureTaskExecutionHost(requestId));
  }

  attachNativeModelUsage(handoffs) {
    const targets = handoffs.filter((handoff) => handoff.execution.promptIntentAuthorizationId
      && handoff.execution.sessionId && handoff.execution.requestId);
    if (!targets.length) return handoffs;
    const summaries = new Map(targets.map((handoff) => [handoff.id, null]));
    try {
      const currentRows = [];
      for (let start = 0; start < targets.length; start += 200) {
        const batch = targets.slice(start, start + 200);
        const placeholders = batch.map(() => '?').join(',');
        currentRows.push(...this.db.prepare(`SELECT r.receipt_seq,r.handoff_id,r.model_request,r.provider_id,r.model_id,
          r.usage_status,r.finish_status,r.usage_json,r.observed_stream_ms,r.model_queue_ms
          FROM workbench_native_model_usage_receipts r JOIN workbench_handoffs h ON h.id=r.handoff_id
          WHERE h.id IN (${placeholders}) AND h.execution_session_id=r.session_id AND h.execution_request_id=r.request_id
            AND h.execution_prompt_intent_authorization_id=r.authorization_id
          ORDER BY r.receipt_seq`).all(...batch.map((handoff) => handoff.id)));
      }
      const authorizationIds = [...new Set(targets.map((handoff) => handoff.execution.promptIntentAuthorizationId))];
      const coverageByAuthorization = new Map();
      for (let start = 0; start < authorizationIds.length; start += 200) {
        const batch = authorizationIds.slice(start, start + 200);
        const placeholders = batch.map(() => '?').join(',');
        const historyRows = this.db.prepare(`SELECT n.authorization_id,n.model_requests,n.max_model_requests,
          COUNT(r.model_request) AS recorded, MIN(r.model_request) AS first_request, MAX(r.model_request) AS last_request
          FROM workbench_native_text_authorizations n LEFT JOIN workbench_native_model_usage_receipts r
            ON n.authorization_id=r.authorization_id
          WHERE n.authorization_id IN (${placeholders}) GROUP BY n.authorization_id`).all(...batch);
        for (const row of historyRows) {
          const { model_requests: usedRequests, max_model_requests: maxRequests, recorded: recordedReceipts } = row;
          if (Number.isSafeInteger(usedRequests) && usedRequests >= 0 && Number.isSafeInteger(maxRequests)
            && maxRequests >= usedRequests && recordedReceipts <= usedRequests
            && (recordedReceipts === 0 || (row.first_request >= 1 && row.last_request <= usedRequests))) {
            coverageByAuthorization.set(row.authorization_id, { usedRequests, maxRequests, recordedReceipts });
          }
        }
      }
      const grouped = new Map();
      for (const row of currentRows) {
        const list = grouped.get(row.handoff_id) ?? [];
        list.push(row);
        grouped.set(row.handoff_id, list);
      }
      for (const handoff of targets) summaries.set(handoff.id,
        this.summarizeNativeModelUsage(grouped.get(handoff.id) ?? [], coverageByAuthorization.get(handoff.execution.promptIntentAuthorizationId)));
    } catch {
      // Usage is observational; a read failure must not fail the task/workspace read.
    }
    return handoffs.map((handoff) => {
      if (!summaries.has(handoff.id)) return handoff;
      const { sessionId, requestId } = handoff.execution;
      const telemetry = handoff.execution.telemetry ?? { version: 1, sessionId, requestId,
        requestStartedAt: null, firstVisibleAt: null, tokenUsage: null };
      handoff.execution.telemetry = { ...telemetry,
        nativeModelUsage: summaries.get(handoff.id) ?? unknownNativeModelUsage() };
      return handoff;
    });
  }

  summarizeNativeModelUsage(rows, authorizationCoverage) {
    const attempts = rows.map((row, index) => {
      const usage = readNativeUsageReceipt(row);
      const attempt = { attemptIndex: index + 1, modelRequest: Number(row.model_request),
        provider: row.provider_id, model: row.model_id,
        status: row.usage_status === 'reported' && !usage ? 'invalid' : row.usage_status, finish: row.finish_status, usage };
      if (usage && row.finish_status === 'completed'
        && validObservedStreamMilliseconds(row.observed_stream_ms)) attempt.observedMilliseconds = row.observed_stream_ms;
      if (Number.isFinite(row.model_queue_ms) && row.model_queue_ms >= 0 && row.model_queue_ms <= Number.MAX_SAFE_INTEGER) {
        attempt.modelQueueMilliseconds = row.model_queue_ms;
      }
      return attempt;
    });
    const known = attempts.filter((attempt) => attempt.usage !== null);
    const sum = (key) => {
      let total = 0;
      for (const row of known) {
        if (!Object.hasOwn(row.usage, key)) return null;
        total += row.usage[key];
        if (!Number.isSafeInteger(total)) return null;
      }
      return total;
    };
    let usage = null;
    let aggregateOverflow = false;
    if (known.length) {
      const inputTokens = sum('inputTokens');
      const outputTokens = sum('outputTokens');
      if (inputTokens === null || outputTokens === null) aggregateOverflow = true;
      else {
        usage = { inputTokens, outputTokens };
        for (const key of ['totalTokens','cacheReadTokens','cacheWriteTokens','reasoningTokens']) {
          const value = sum(key);
          if (value !== null) usage[key] = value;
        }
      }
    }
    const complete = rows.length > 0 && authorizationCoverage != null
      && authorizationCoverage.usedRequests === authorizationCoverage.recordedReceipts && known.length === rows.length && usage !== null
      && rows.every((row) => row.finish_status === 'completed');
    const status = complete ? 'complete' : known.length || aggregateOverflow ? 'partial' : 'unknown';
    const summary = { version: 1, source: 'dsh-native-llm-stream', scope: 'current-execution-recorded-native-dispatches', status,
      attemptCount: rows.length, knownAttemptCount: known.length, usage, attempts,
      ...(authorizationCoverage ? { authorizationCoverage } : {}) };
    const timed = known.filter((attempt) => attempt.observedMilliseconds !== undefined);
    if (usage && timed.length) {
      let outputTokens = 0;
      let observedMilliseconds = 0;
      let validTotals = true;
      for (const attempt of timed) {
        outputTokens += attempt.usage.outputTokens;
        observedMilliseconds += attempt.observedMilliseconds;
        if (!Number.isSafeInteger(outputTokens) || !Number.isFinite(observedMilliseconds)
          || observedMilliseconds > Number.MAX_SAFE_INTEGER) {
          validTotals = false;
          break;
        }
      }
      if (validTotals) {
        const outputRate = nativeObservedOutputRate({ ...summary, outputRate: {
          basis: 'dispatch-to-finish-observed', status: complete && timed.length === rows.length ? 'complete' : 'partial',
          attemptCount: rows.length, timedAttemptCount: timed.length, outputTokens, observedMilliseconds,
        } });
        if (outputRate) summary.outputRate = outputRate;
      }
    }
    return summary;
  }

  getNativeTaskTokenUsage(handoffIds) {
    const binding = JSON.stringify([...new Set(handoffIds)]);
    const rows = this.db.prepare(`SELECT r.handoff_id,r.model_request,r.provider_id,r.model_id,r.usage_status,r.finish_status,r.usage_json
      FROM workbench_native_model_usage_receipts r WHERE r.handoff_id IN (SELECT value FROM json_each(?))
      ORDER BY r.receipt_seq`).all(binding);
    const dispatched = this.db.prepare(`SELECT handoff_id,SUM(model_requests) AS count FROM workbench_native_text_authorizations
      WHERE handoff_id IN (SELECT value FROM json_each(?)) GROUP BY handoff_id`).all(binding);
    const rowsByTask = new Map();
    for (const row of rows) {
      const group = rowsByTask.get(row.handoff_id) ?? [];
      group.push(row);
      rowsByTask.set(row.handoff_id, group);
    }
    const dispatchedByTask = new Map(dispatched.map(row => [row.handoff_id, row.count]));
    const project = (receipts, usedRequests) => {
      const { knownAttemptCount, status, usage } = this.summarizeNativeModelUsage(receipts, {
        usedRequests, recordedReceipts: receipts.length,
      });
      return { requests: Math.max(usedRequests, receipts.length), knownRequests: knownAttemptCount, status, usage };
    };
    return {
      total: project(rows, dispatched.reduce((sum, row) => sum + row.count, 0)),
      byTask: new Map(handoffIds.map(id => [id, project(rowsByTask.get(id) ?? [], dispatchedByTask.get(id) ?? 0)])),
    };
  }

  isWorkbenchSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    return Boolean(this.workbenchSessionLookup.get(sessionId, sessionId, sessionId));
  }

  executionAssignmentBinding(handoff) {
    if (!handoff.snapshot.temporaryAssignment) return null;
    const { snapshot } = handoff;
    const temporary = snapshot.temporaryAssignment;
    const card = this.getCard(handoff.cardId);
    const agent = this.requireEligibleAgent(handoff.agentId, card?.projectName);
    if (!card || card.id !== snapshot.card?.id || card.projectName !== snapshot.card.projectName
      || agent.id !== snapshot.agent?.id || agent.id !== handoff.agentId || agent.projectName !== card.projectName
      || snapshot.agent.projectName !== card.projectName || card.responsibleAgentId !== snapshot.card.responsibleAgentId
      || temporary.scope !== 'this_handoff_only') {
      throw new Error('temporary-assignment-binding-changed');
    }
    if (snapshot.goal !== handoff.goal) throw new Error('temporary-assignment-binding-changed');
    const assignment = { handoffId: handoff.id, goal: snapshot.goal, cardId: snapshot.card.id, projectName: snapshot.card.projectName, agentId: snapshot.agent.id, duty: typeof snapshot.agent.description === 'string' ? snapshot.agent.description : '', reason: temporary.reason, scope: temporary.scope };
    if (typeof assignment.reason !== 'string' || !assignment.reason.trim()) throw new Error('temporary-assignment-binding-invalid');
    return { assignment, assignmentDigest: createHash('sha256').update(JSON.stringify(assignment), 'utf8').digest('hex') };
  }

  managedSessionReuseExecutionProof(handoff, native, context) {
    const row = this.db.prepare(`SELECT a.*,g.source_project_name,g.source_route_json,g.lineage_json,g.history_boundary_json AS grant_boundary_json,
      g.expires_at AS grant_expires_at,g.revoked_at AS grant_revoked_at,g.target_native_authorization_id AS grant_native_authorization_id,
      g.recovery_source_json
      FROM workbench_managed_session_reuse_assignments a JOIN workbench_managed_session_history_grants g ON g.grant_id=a.grant_id
      WHERE a.target_handoff_id=?`).get(handoff.id);
    if (!row) return null;
    const queue = this.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(handoff.id);
    const source = this.db.prepare(`SELECT r.employee_id,r.task_id,r.stage,c.project_name AS project_name
      FROM workbench_agent_session_records r JOIN workbench_handoffs h ON h.id=r.task_id
      JOIN workbench_cards c ON c.id=h.card_id WHERE r.session_id=?`).get(row.source_session_id);
    const route = JSON.parse(row.source_route_json);
    const boundary = JSON.parse(row.history_boundary_json);
    const recoverySource = row.recovery_source_json ? JSON.parse(row.recovery_source_json) : null;
    const targetScopeDigest = handoff && native ? createHash('sha256').update(JSON.stringify({
      handoffId: handoff.id, agentId: handoff.agentId, snapshot: handoff.snapshot, modelSelection: native.modelSelection,
    }), 'utf8').digest('hex') : null;
    const expectedStatus = context.phase === 'queue' || context.phase === 'claim' ? 'reserved'
      : ['route','model'].includes(context.phase) && handoff.execution.status === 'running' ? 'running' : 'starting';
    const executionMatches = context.phase === 'queue'
      ? handoff.execution.status === 'pending'
      : context.phase === 'claim'
        ? ['pending','queued'].includes(handoff.execution.status) && queue?.state === 'queued' && context.sessionId === row.source_session_id
        : ['create','prompt'].includes(context.phase) && handoff.execution.status === 'starting'
          && queue?.state === 'claimed' && handoff.execution.sessionId === row.source_session_id
          && context.sessionId === row.source_session_id && row.status === expectedStatus
        || context.phase === 'route' && ['starting','running'].includes(handoff.execution.status) && queue?.state === 'claimed'
          && handoff.execution.sessionId === row.source_session_id && context.sessionId === row.source_session_id
          && row.status === expectedStatus
        || context.phase === 'model' && ['starting','running'].includes(handoff.execution.status)
          && queue?.state === 'claimed' && handoff.execution.sessionId === row.source_session_id
          && context.sessionId === row.source_session_id && row.status === expectedStatus;
    if (!executionMatches || row.status !== expectedStatus || row.target_employee_id !== handoff.agentId
      || row.source_employee_id !== handoff.agentId || row.source_task_id === handoff.id
      || row.target_scope_digest !== targetScopeDigest
      || row.target_native_authorization_id !== native.authorizationId || row.grant_native_authorization_id !== native.authorizationId
      || row.grant_revoked_at || row.grant_expires_at <= Date.now() || row.grant_expires_at > native.expiresAt
      || !source || source.employee_id !== handoff.agentId || source.task_id !== row.source_task_id
      || source.project_name !== row.source_project_name || source.project_name !== handoff.snapshot?.card?.projectName
      || route.provider !== native.provider || route.model !== native.model
      || JSON.stringify(route.modelSelection) !== JSON.stringify(native.modelSelection)
      || recoverySource && (recoverySource.handoffId !== handoff.id || recoverySource.employeeId !== handoff.agentId
        || recoverySource.sessionId !== row.source_session_id || recoverySource.sourceEvidenceDigest?.length !== 64
        || recoverySource.originalTurnDigest?.length !== 64 || recoverySource.snapshotCursor !== boundary.lastSeq
        || boundary.requestIds?.at(-1) !== recoverySource.requestId || recoverySource.requestId === handoff.execution.requestId)
      || row.history_boundary_json !== row.grant_boundary_json || !Array.isArray(JSON.parse(row.lineage_json))) {
      throw new Error('managed-session-reuse-binding-invalid');
    }
    const digest = createHash('sha256').update(JSON.stringify([row.assignment_id,row.grant_id,row.source_session_id,
      row.target_handoff_id,row.target_native_authorization_id,row.history_boundary_json,row.lineage_json,row.grant_expires_at,
      row.recovery_source_json ?? null]), 'utf8').digest('hex');
    return { managedSessionReuseDigest: digest, managedSessionReuse: { assignmentId: row.assignment_id,
      grantId: row.grant_id, sessionId: row.source_session_id, targetNativeAuthorizationId: row.target_native_authorization_id,
      targetScopeDigest: row.target_scope_digest, boundary, expiresAt: row.grant_expires_at, recoverySource } };
  }

  managedSessionGovernedRecoveryExecutionProof(handoff, native, context) {
    if (!handoff || !native || !context || !['create','prompt','route','model'].includes(context.phase)) return null;
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_owner_task_continuation_receipts'").get()) return null;
    const receipt = this.db.prepare(`SELECT * FROM workbench_owner_task_continuation_receipts WHERE handoff_id=?
      AND status IN ('bound','started') AND target_session_id=? AND target_request_id=? ORDER BY updated_at DESC LIMIT 1`)
      .get(handoff.id, context.sessionId, context.requestId);
    if (!receipt) return null;
    let authorization;
    try { authorization = JSON.parse(receipt.authorization_json); }
    catch { throw new Error('managed-session-governed-recovery-receipt-invalid'); }
    const recovery = authorization?.managedSessionRotation;
    if (!recovery) return null;
    if (recovery.sessionMode !== 'governed-new-session') throw new Error('managed-session-governed-recovery-receipt-invalid');
    const assignment = this.db.prepare('SELECT * FROM workbench_managed_session_reuse_assignments WHERE assignment_id=?')
      .get(recovery.assignmentId);
    const choice = this.getManagedSessionExecutionChoice(handoff.id);
    const history = this.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?')
      .get(recovery.previousGrantId);
    const session = this.db.prepare('SELECT * FROM workbench_agent_session_records WHERE session_id=? AND employee_id=? AND task_id=?')
      .get(context.sessionId, handoff.agentId, handoff.id);
    const binding = this.db.prepare('SELECT session_id FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?')
      .get(handoff.agentId, handoff.id);
    const queue = this.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(handoff.id);
    const intentStatuses = context.phase === 'create' || context.phase === 'prompt' ? ['draining'] : ['draining','completed'];
    const switchIntents = this.db.prepare(`SELECT * FROM workbench_agent_session_switch_intents
      WHERE employee_id=? AND task_id=? AND from_session_id=? AND target_session_id=? AND target_request_id=?
        AND status IN (${intentStatuses.map(() => '?').join(',')})`)
      .all(handoff.agentId, handoff.id, recovery.sessionId, context.sessionId, context.requestId, ...intentStatuses);
    const switchIntent = switchIntents.length === 1 ? switchIntents[0] : null;
    let intentPacket = null;
    let receiptPacket = null;
    try {
      intentPacket = switchIntent && JSON.parse(switchIntent.resume_packet_json);
      receiptPacket = JSON.parse(receipt.packet_json);
    } catch {}
    const intentPacketDigest = switchIntent && createHash('sha256').update(JSON.stringify(intentPacket), 'utf8').digest('hex');
    const receiptPacketDigest = receipt && createHash('sha256').update(JSON.stringify(receiptPacket), 'utf8').digest('hex');
    const switchIntentValid = Boolean(switchIntent && intentPacket?.status === 'ready'
      && intentPacket.handoffId === handoff.id && intentPacket.packetVersion === recovery.packetVersion
      && intentPacket.checkpointVersion === recovery.checkpointVersion && intentPacket.summaryDigest === recovery.summaryDigest
      && intentPacket.executionBinding?.sessionId === recovery.sessionId
      && intentPacket.executionBinding?.requestId === recovery.sourceRequestId
      && intentPacket.executionBinding?.status === 'interrupted'
      && intentPacketDigest === receiptPacketDigest);
    const previousChoice = recovery.previousChoice;
    const expectedChoiceDigest = previousChoice && createHash('sha256').update(JSON.stringify([previousChoice.handoffId,
      previousChoice.employeeId,previousChoice.mode,previousChoice.choiceSource ?? null,previousChoice.assignmentId,
      previousChoice.nativeAuthorizationId,previousChoice.chosenAt]), 'utf8').digest('hex');
    const targetScopeDigest = createHash('sha256').update(JSON.stringify({ handoffId: handoff.id, agentId: handoff.agentId,
      snapshot: handoff.snapshot, modelSelection: native.modelSelection }), 'utf8').digest('hex');
    const expectedStatus = context.phase === 'route' || context.phase === 'model'
      ? ['starting','running'].includes(handoff.execution.status) : handoff.execution.status === 'starting';
    const currentSource = receipt.from_session_id === recovery.sessionId && receipt.from_request_id === recovery.sourceRequestId
      && receipt.employee_id === recovery.employeeId && receipt.handoff_id === recovery.handoffId
      && receipt.terminal_seq === recovery.terminalSeq && receipt.terminal_reason === recovery.terminalReason
      && receipt.terminal_turn_json === JSON.stringify(recovery.terminalTurn) && receipt.snapshot_cursor === recovery.snapshotCursor
      && receipt.source_evidence_digest === recovery.sourceEvidenceDigest
      && receipt.checkpoint_version === recovery.checkpointVersion && receipt.packet_version === recovery.packetVersion
      && receipt.summary_digest === recovery.summaryDigest
      && JSON.parse(receipt.packet_json)?.summaryDigest === recovery.summaryDigest;
    const valid = previousChoice && expectedChoiceDigest === recovery.choiceDigest
      && previousChoice.handoffId === handoff.id && previousChoice.employeeId === handoff.agentId
      && previousChoice.mode === 'reuse' && previousChoice.assignmentId === recovery.assignmentId
      && previousChoice.nativeAuthorizationId === recovery.previousNativeAuthorizationId
      && choice?.handoffId === handoff.id && choice.employeeId === handoff.agentId && choice.mode === 'new'
      && choice.assignmentId === null && choice.nativeAuthorizationId === native.authorizationId
      && choice.choiceSource === 'owner' && choice.chosenAt === recovery.ownerDecisionAt
      && assignment?.assignment_id === recovery.assignmentId && assignment.target_handoff_id === handoff.id
      && assignment.target_employee_id === handoff.agentId && assignment.source_employee_id === handoff.agentId
      && assignment.source_session_id === recovery.sessionId && assignment.source_task_id === recovery.sourceTaskId
      && assignment.grant_id === recovery.previousGrantId
      && assignment.target_native_authorization_id === recovery.previousNativeAuthorizationId && assignment.status === 'revoked'
      && history?.target_handoff_id === handoff.id && history.source_session_id === recovery.sessionId
      && history.source_task_id === recovery.sourceTaskId && history.target_employee_id === handoff.agentId
      && history.target_native_authorization_id === recovery.previousNativeAuthorizationId && history.revoked_at == null
      && createHash('sha256').update(JSON.stringify(JSON.parse(history.history_boundary_json)), 'utf8').digest('hex') === recovery.oldHistoryBoundaryDigest
      && createHash('sha256').update(JSON.stringify(JSON.parse(history.lineage_json)), 'utf8').digest('hex') === recovery.lineageDigest
      && JSON.stringify(JSON.parse(history.source_route_json)) === JSON.stringify(recovery.sourceRoute)
      && native.authorizationId === authorization.authorizationId && receipt.authorization_id === native.authorizationId
      && native.status === 'active' && native.provider === recovery.provider && native.model === recovery.model
      && JSON.stringify(native.modelSelection) === JSON.stringify(recovery.modelSelection)
      && native.expiresAt === recovery.expiresAt && native.allowArchiveExcerpts === recovery.allowArchiveExcerpts
      && native.archiveScopeDigest === recovery.archiveScopeDigest
      && native.snapshotDigest === createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex')
      && session && session.stage === 'active' && session.scope_digest === targetScopeDigest
      && session.model_selection_json === JSON.stringify(native.modelSelection) && binding?.session_id === context.sessionId
      && handoff.execution.sessionId === context.sessionId && handoff.execution.requestId === context.requestId
      && expectedStatus && queue?.state === 'claimed' && currentSource && switchIntentValid
      && context.requestId !== recovery.sourceRequestId && recovery.sourceEvidenceDigest === receipt.source_evidence_digest;
    if (!valid) throw new Error('managed-session-governed-recovery-proof-invalid');
    return { managedSessionGovernedRecoveryDigest: createHash('sha256').update(JSON.stringify([
      receipt.receipt_id, receipt.authorization_json, receipt.target_session_id, receipt.target_request_id,
      assignment.assignment_id, assignment.status, history.grant_id, history.history_boundary_json, history.lineage_json,
      previousChoice, choice.mode, choice.choiceSource, choice.assignmentId, choice.nativeAuthorizationId, choice.chosenAt,
      native.authorizationId, switchIntent.intent_id,
      switchIntent.from_session_id, switchIntent.target_session_id, switchIntent.target_request_id, intentPacketDigest,
    ]), 'utf8').digest('hex') };
  }

  getManagedSessionGovernedRecoveryExecutionProof(handoffId, sessionId, requestId, phase = 'model') {
    const handoff = this.getHandoff(handoffId);
    return Boolean(this.managedSessionGovernedRecoveryExecutionProof(handoff, this.getNativeTextAuthorization(handoffId),
      { handoffId, sessionId, requestId, phase }));
  }

  hasUndispatchedRetryReceipt(handoffId) {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workbench_native_undispatched_retry_receipts'").get()
      && this.db.prepare('SELECT 1 FROM workbench_native_undispatched_retry_receipts WHERE handoff_id=? LIMIT 1').get(handoffId));
  }

  managedSessionChoiceExecutionProof(handoff, native, context) {
    const choice = this.getManagedSessionExecutionChoice(handoff.id);
    if (['queue', 'claim'].includes(context.phase) && (choice?.mode !== 'new' || choice.choiceSource !== 'owner')
      && this.hasUndispatchedRetryReceipt(handoff.id)) throw new Error('native-retry-new-session-choice-required');
    const reuseRow = this.getManagedSessionReuseForHandoff(handoff.id);
    if (!choice) {
      if (reuseRow) throw new Error('managed-session-reuse-selection-required');
      return null;
    }
    if (choice.employeeId !== handoff.agentId) {
      throw new Error('managed-session-choice-native-binding-changed');
    }
    const governedRecovery = this.managedSessionGovernedRecoveryExecutionProof(handoff, native, context);
    if (governedRecovery) {
      const digest = createHash('sha256').update(JSON.stringify([choice.handoffId,choice.employeeId,choice.mode,
        choice.choiceSource ?? null,choice.assignmentId,choice.nativeAuthorizationId,choice.chosenAt,
        governedRecovery.managedSessionGovernedRecoveryDigest]), 'utf8').digest('hex');
      return { ...governedRecovery, managedSessionChoiceDigest: digest };
    }
    if (choice.nativeAuthorizationId !== native.authorizationId) throw new Error('managed-session-choice-native-binding-changed');
    if (choice.nativeSessionSettingsInvalid) throw new Error('managed-session-native-settings-invalid');
    if (choice.nativeSessionSettings && choice.nativeSessionSettings.nativeAuthorizationId !== choice.nativeAuthorizationId) {
      throw new Error('managed-session-native-settings-authorization-stale');
    }
    if (choice.choiceSource === 'agent' && choice.mode === 'reuse' && reuseRow
      && ['starting', 'running'].includes(handoff.execution.status)
      && handoff.execution.sessionId !== reuseRow.sourceSessionId
      && context?.sessionId === handoff.execution.sessionId
      && ['create', 'prompt', 'route', 'model'].includes(context?.phase)
      && ['reserved', 'revoked', 'unknown', 'completed', 'failed', 'cancelled'].includes(reuseRow.status)) return null;
    if (choice.mode === 'new') {
      if (choice.assignmentId !== null || reuseRow && !['cancelled','revoked'].includes(reuseRow.status)) {
        throw new Error('managed-session-new-choice-conflict');
      }
      if (['claim','create','prompt'].includes(context.phase) && handoff.execution.sessionId
        && reuseRow?.sourceSessionId === handoff.execution.sessionId) throw new Error('managed-session-new-choice-session-conflict');
      const digest = createHash('sha256').update(JSON.stringify([choice.handoffId,choice.employeeId,choice.mode,
        choice.choiceSource ?? null,choice.nativeAuthorizationId,choice.nativeSessionSettings ?? null,choice.chosenAt]), 'utf8').digest('hex');
      return { managedSessionChoiceDigest: digest };
    }
    if (choice.mode !== 'reuse' || !reuseRow || choice.assignmentId !== reuseRow.assignmentId) {
      throw new Error('managed-session-reuse-choice-conflict');
    }
    const reuseProof = this.managedSessionReuseExecutionProof(handoff, native, context);
    const digest = createHash('sha256').update(JSON.stringify([choice.handoffId,choice.employeeId,choice.mode,
      choice.choiceSource ?? null,choice.assignmentId,choice.nativeAuthorizationId,choice.chosenAt]), 'utf8').digest('hex');
    return { ...reuseProof, managedSessionChoiceDigest: digest };
  }

  createRecoveredReworkRuntime(options) { return buildRecoveredReworkRuntime(this,options); }

  validateRecoveredReworkTask({handoffId,phase='tool',sessionId,requestId,toolName}) {
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(REWORK_TASKS)
      || !this.db.prepare(`SELECT 1 FROM ${REWORK_TASKS} WHERE handoff_id=?`).get(handoffId)) return null;
    const runtime=recoveredReworkRuntimeRegistry.get(this);
    if(!runtime || phase!=='tool' || typeof sessionId!=='string' || typeof requestId!=='string') throw new Error('rework-runtime-proof-unavailable');
    const {activation,task}=runtime.validateTask({handoffId,phase,sessionId,requestId});
    if(toolName!==undefined && !(task.role==='reviewer' ? toolName==='read' : ['read','write','edit'].includes(toolName))) throw new Error('rework-file-tool-role-denied');
    return {activationId:activation.activationId,role:task.role,rootHandoffId:activation.binding.target.rootHandoffId,
      stepId:activation.binding.target.stepId,attempt:activation.binding.target.targetAttempt,resultDigest:task.resultDigest,
      handoffId,sessionId,requestId,authorizationId:task.nativeId,workspaceSelection:activation.binding.workspaceSelection,
      fileBaseline:task.fileBaseline};
  }


  stopRecoveredReworkActivation(receiptId, reason = 'revoked') {
    if (!['revoked','blocked'].includes(reason)) throw new Error('rework-stop-reason-invalid');
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(REWORK_ACTIVATIONS)) return null;
    const stop=()=>{
      const row=this.db.prepare(`SELECT activation_id,status FROM ${REWORK_ACTIVATIONS} WHERE receipt_id=?`).get(receiptId);
      if(!row) return null;
      this.db.prepare(`UPDATE ${REWORK_ACTIVATIONS} SET status=? WHERE activation_id=? AND status='active'`).run(reason,row.activation_id);
      for(const task of this.db.prepare(`SELECT * FROM ${REWORK_TASKS} WHERE activation_id=?`).all(row.activation_id)) {
        if(task.native_id) this.revokeNativeTextAuthorization(task.handoff_id,task.native_id);
        this.db.prepare(`UPDATE workbench_execution_queue SET state='cancelled',pause_reason=NULL WHERE handoff_id=? AND state IN ('queued','queued_paused')`).run(task.handoff_id);
      }
      return row.activation_id;
    };
    return this.db.isTransaction ? stop() : this.transaction(stop);
  }

  // An immutable reservation is not an execution grant, even after revocation.
  isReservedReviewReworkHandoff(handoffId) {
    if (typeof handoffId !== 'string') return false;
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(REWORK_TASKS)
      && this.db.prepare(`SELECT 1 FROM ${REWORK_TASKS} WHERE handoff_id=?`).get(handoffId)) return true;
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_recovered_review_rework_scopes'").get()) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM workbench_recovered_review_rework_scopes WHERE handoff_id=?').get(handoffId));
  }

  assertNotReservedReviewReworkHandoff(handoffId) {
    if (this.isReservedReviewReworkHandoff(handoffId)) throw new Error('recovered-review-rework-reservation-not-executable');
  }

  queueHandoffExecution(id, { consumeAssignedGoalTask = null } = {}) {
    this.assertNotReservedReviewReworkHandoff(id);
    if (consumeAssignedGoalTask !== null && typeof consumeAssignedGoalTask !== 'function') {
      throw new Error('assigned-task-queue-consumer-invalid');
    }
    return this.transaction(() => {
      const handoff = this.getHandoff(id);
      if (!handoff) throw new Error('handoff-not-found');
      if (!handoff.cardId && !(handoff.snapshot?.purpose === 'query' && handoff.snapshot?.queryScope?.kind === 'question-only')) throw new Error('card-not-found');
      if (handoff.cardId) this.requireActiveCard(handoff.cardId);
      if (this.hasAcceptedManualWorkflowDelivery(handoff)) throw new Error('workflow-manual-delivery-already-accepted');
      if (handoff.snapshot.temporaryAssignment && !this.executionScopeProofAdapter) throw new Error('temporary-assignment-isolation-required');
      if (handoff.execution.queue?.state === 'queued_paused') {
        if (consumeAssignedGoalTask) throw new Error('assigned-task-queue-already-exists');
        const approval = this.assertExecutionIsolation({ handoffId: id, phase: 'queue' });
        const binding = executionScopeBindingDigest(approval);
        this.db.prepare(`UPDATE workbench_execution_queue SET state='queued', pause_reason=NULL, scope_binding_sha256=? WHERE handoff_id=? AND state='queued_paused'`).run(binding, id);
        return this.getHandoff(id);
      }
      if (handoff.execution.queue || handoff.execution.status !== 'pending') {
        if (consumeAssignedGoalTask) throw new Error('assigned-task-queue-already-exists');
        return handoff;
      }
      const approval = this.assertExecutionIsolation({ handoffId: id, phase: 'queue' });
      const binding = executionScopeBindingDigest(approval);
      if (consumeAssignedGoalTask) {
        const consumed = consumeAssignedGoalTask();
        if (consumed && typeof consumed.then === 'function') {
          Promise.prototype.then.call(consumed, undefined, () => {});
          throw new Error('assigned-task-queue-consumer-must-be-synchronous');
        }
        const choice = this.getManagedSessionExecutionChoice(id);
        const consumedChoiceDigest = consumed?.choice && typeof consumed.choice === 'object'
          ? createHash('sha256').update(JSON.stringify(consumed.choice), 'utf8').digest('hex') : null;
        if (!consumed || consumed.handoffId !== id || consumed.childNativeAuthorizationId !== approval.authorizationId
          || !choice || JSON.stringify(choice) !== JSON.stringify(consumed.choice?.selection)
          || consumed.choiceDigest !== consumedChoiceDigest) {
          throw new Error('assigned-task-queue-consumer-binding-invalid');
        }
      }
      this.db.prepare(`INSERT INTO workbench_execution_queue (handoff_id,state,requested_at,scope_binding_sha256) VALUES (?,'queued',?,?)`)
        .run(id, new Date().toISOString(), binding);
      return this.getHandoff(id);
    });
  }

  getNativeTextAuthorizationRow(handoffId) {
    return getNativeTextAuthorizationRow(this.db, handoffId);
  }

  getWorkflowFileRecoverySelection(handoffId, recovery, authorizationId) {
    if (recovery?.role !== 'executor' || recovery.handoffId !== handoffId || recovery.controlledWait
      || recovery.fileTools?.version !== 1 || !recovery.fileTools.selection) return null;
    const parent = this.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(recovery.grantId);
    const policy = parent && JSON.parse(parent.policy_json);
    const fileTools = policy?.fileTools;
    const selection = recovery.fileTools.selection;
    const choice = this.getManagedSessionExecutionChoice(handoffId);
    const settings = choice?.nativeSessionSettings;
    return fileTools?.digest === createHash('sha256').update(JSON.stringify(selection), 'utf8').digest('hex')
      && JSON.stringify(fileTools) === JSON.stringify(recovery.fileTools)
      && choice?.mode === 'new' && choice.choiceSource === 'owner' && !choice.nativeSessionSettingsInvalid
      && choice.nativeAuthorizationId === authorizationId && settings?.nativeAuthorizationId === authorizationId
      && settings.workspaceId === selection.workspaceId && settings.workspacePath === selection.workspacePath
      && settings.workspaceCanonicalPath === selection.workspaceCanonicalPath && settings.permissionPreset === selection.permissionPreset
      && JSON.stringify(settings.presetSpec) === JSON.stringify(selection.presetSpec)
      ? selection : null;
  }

  getOfflineWorkflowFileScope(handoff) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()) return null;
    const task = this.db.prepare(`SELECT t.role,t.grant_id AS grantId,t.step_id AS stepId,w.policy_json
      FROM workbench_goal_workflow_continuation_tasks t JOIN workbench_goal_workflow_continuations w
        ON w.grant_id=t.grant_id AND w.root_handoff_id=t.root_handoff_id
      WHERE t.handoff_id=?`).get(handoff.id);
    if (!task) return null;
    const policy = JSON.parse(task.policy_json);
    const step = policy.plan?.find(item => item.id === task.stepId);
    const current = this.getNativeTextAuthorization(handoff.id);
    const source = this.db.prepare(`SELECT a.authorization_id FROM workbench_handoffs h
      JOIN workbench_native_text_authorizations a ON a.authorization_id=h.execution_prompt_intent_authorization_id
        AND a.handoff_id=h.id AND a.employee_id=h.agent_id AND a.allow_dsh_file_tools=1
      WHERE h.id=? AND h.execution_status='interrupted' AND h.execution_prompt_intent_at IS NOT NULL
        AND h.execution_session_id=? AND h.execution_request_id=?
        AND h.execution_prompt_intent_session_id=h.execution_session_id AND h.execution_prompt_intent_request_id=h.execution_request_id`)
      .get(handoff.id, handoff.execution.sessionId, handoff.execution.requestId);
    const selection = this.getWorkflowFileRecoverySelection(handoff.id,
      { ...task, handoffId: handoff.id, fileTools: policy.fileTools }, current?.authorizationId);
    if (step?.executionKind !== 'file_write' || !current?.allowDshFileTools || !selection || !source) {
      throw new Error('continuation-native-file-scope-reselection-unavailable');
    }
    return { settings: selection, sourceAuthorizationId: source.authorization_id, archiveScopeDigest: null, workflow: true };
  }

  listNativeTextAuthorizations(handoffIds, detailHandoffIds) {
    return listNativeTextAuthorizations(this.db, handoffIds, detailHandoffIds);
  }

  getNativeTextAuthorization(handoffId) {
    const authorization = toNativeTextAuthorization(this.getNativeTextAuthorizationRow(handoffId), handoffId);
    if (!authorization) return null;
    try {
      const task = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
      if (task?.authorization_id === authorization.authorizationId) {
        // Do not fall back to a non-workflow file grant when the stage cannot be reconstructed.
        authorization.goalWorkflowStage = { invalidWriteScope: true };
        const parent = this.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(task.grant_id);
        const policy = parent && JSON.parse(parent.policy_json);
        const step = policy?.plan?.find((item) => item.id === task.step_id);
        const roleAgent = task.role === 'executor' ? step?.assigneeId : step?.reviewerAgentId;
        if (policy?.rootHandoffId === task.root_handoff_id && roleAgent === task.agent_id) {
          const plannedWriteFile = task.role === 'executor' && authorization.allowDshFileTools && policy.fileTools
            ? step.onlyWriteFile ?? null : null;
          const scopeEvent = task.role === 'executor' && authorization.allowDshFileTools ? this.db.prepare(
            "SELECT event_json FROM workbench_goal_workflow_continuation_events WHERE event_key=? AND root_handoff_id=? AND grant_id=? AND task_handoff_id=? AND task_request_id=? AND authorization_id=? AND event_type='single-file-native-scope'"
          ).get(`native-single-file:${authorization.authorizationId}`, task.root_handoff_id, task.grant_id, handoffId, task.request_id, authorization.authorizationId) : null;
          const issuedWriteFile = scopeEvent ? JSON.parse(scopeEvent.event_json)?.file ?? null : null;
          const invalidWriteScope = Boolean(scopeEvent && (typeof issuedWriteFile !== 'string' || !issuedWriteFile))
            || plannedWriteFile !== issuedWriteFile || Boolean(issuedWriteFile
            && (step.requiredFiles?.length !== 1 || step.requiredFiles[0] !== issuedWriteFile));
          authorization.goalWorkflowStage = { grantId: task.grant_id, rootHandoffId: task.root_handoff_id,
            requestId: task.request_id, handoffId, stepId: task.step_id, attempt: task.attempt, role: task.role,
            agentId: task.agent_id, ...(authorization.allowDshFileTools && policy.fileTools ? { fileTools: policy.fileTools } : {}),
            ...(invalidWriteScope ? { invalidWriteScope: true } : issuedWriteFile ? { onlyWriteFile: issuedWriteFile } : {}),
            ...(task.role === 'reviewer' && (policy.finalTextReview === true || policy.routineRework?.finalTextReview === true) && !policy.fileTools
              && !authorization.allowDshFileTools && !authorization.allowArchiveExcerpts ? { finalTextReview: true } : {}),
            ...(task.role === 'executor' && (policy.toolFreeExecutor === true || policy.routineRework?.toolFreeExecutor === true)
              && step.executionKind === 'local_text'
              && !step.requiredFiles?.length && !policy.fileTools && !authorization.allowDshFileTools
              && !authorization.allowArchiveExcerpts ? { toolFreeExecutor: true } : {}),
            ...(task.role === 'executor' && !policy.fileTools && (policy.recoveredTextRework?.stepId === task.step_id
              || policy.ownerReturnedTextSteps?.includes(task.step_id))
              && policy.reworkBindings?.some(binding => binding.stepId === task.step_id && task.attempt === binding.sourceAttempt + 1)
              && !authorization.allowDshFileTools && !authorization.allowArchiveExcerpts ? { recoveredTextRework: true } : {}) };
        }
      }
    } catch { /* Legacy or partial workflow rows remain without stage context. */ }
    return authorization;
  }

  getNativeTextAuthorizationPreflight(handoffId) {
    if (this.isReservedReviewReworkHandoff(handoffId)) return { current: false, status: 'reserved-not-executable' };
    const grant = this.getNativeTextAuthorization(handoffId);
    const native = this.getNativeTextAuthorizationRow(handoffId);
    const handoff = this.getHandoff(handoffId);
    if (!grant || !native || !handoff) return { current: false, status: grant?.status ?? 'not-authorized' };
    try {
      const employee = this.getEnabledAgentProfile(handoff.agentId);
      const authorizationHandoff = this.getHandoff(native.handoff_id);
      const currentSelection = this.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(handoff.agentId);
      const selection = currentSelection ? { source: 'agent', selection: { provider: currentSelection.provider, model: currentSelection.model } }
        : { source: 'dsh-default', selection: null };
      const queryThread = handoff.snapshot?.purpose === 'query' && handoff.snapshot.queryThread?.threadId
        ? this.getQueryThread(handoff.snapshot.queryThread.threadId) : null;
      const assignmentBinding = this.executionAssignmentBinding(handoff);
      const valid = grant.status === 'active' && employee && authorizationHandoff && !assignmentBinding
        && native.employee_id === handoff.agentId && !native.revoked_at && native.expires_at > Date.now()
        && native.model_requests < native.max_model_requests && !handoff.snapshot.temporaryAssignment
        && native.snapshot_digest === createHash('sha256').update(JSON.stringify(authorizationHandoff.snapshot), 'utf8').digest('hex')
        && native.instructions_digest === createHash('sha256').update(employee.instructions ?? '', 'utf8').digest('hex')
        && native.model_selection_json === JSON.stringify(selection)
        && !(handoff.snapshot?.purpose === 'query' && handoff.snapshot.queryThread?.threadId
          && (!queryThread || queryThread.nativeAuthorizationId !== native.authorization_id
            || queryThread.agentId !== handoff.agentId || queryThread.scopeDigest !== queryThreadScopeDigest(handoff.snapshot)));
      return { current: Boolean(valid), status: valid ? 'active' : grant.status === 'active' ? 'changed' : grant.status };
    } catch {
      return { current: false, status: 'changed' };
    }
  }

  getNativeModelRequestBinding(sessionId) {
    const rows = this.db.prepare(`SELECT h.id AS handoff_id,h.execution_request_id AS request_id
      FROM workbench_handoffs h
      WHERE h.execution_session_id=? AND h.execution_status IN ('starting','running')
      ORDER BY h.execution_started_at DESC,h.id`).all(sessionId);
    if (rows.length !== 1) return null;
    const authorization = this.getNativeTextAuthorization(rows[0].handoff_id);
    return authorization ? { handoffId: rows[0].handoff_id, requestId: rows[0].request_id,
      authorizationId: authorization.authorizationId } : null;
  }

  isNativeTextControlledSession(sessionId) {
    let current = sessionId;
    const seen = new Set();
    while (typeof current === 'string' && current && !seen.has(current)) {
      seen.add(current);
      if (this.db.prepare(`SELECT 1 FROM workbench_agent_session_records s JOIN workbench_native_text_authorizations n
        ON n.handoff_id=s.task_id WHERE s.session_id=? LIMIT 1`).get(current)
        || this.db.prepare(`SELECT 1 FROM workbench_handoffs h JOIN workbench_native_text_authorizations n
          ON n.handoff_id=h.id WHERE h.execution_session_id=? LIMIT 1`).get(current)) return true;
      const parent = this.db.prepare(`SELECT parent_session_id FROM workbench_agent_subagent_runs WHERE child_session_id=?
        ORDER BY created_at DESC LIMIT 1`).get(current)?.parent_session_id;
      current = parent ?? null;
    }
    return false;
  }

  getTargetAttributionScopeForHandoff(handoffId) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_unassigned_target_attribution_handoffs'").get()) return null;
    const mapping = this.db.prepare(`SELECT target_id,target_revision FROM workbench_unassigned_target_attribution_handoffs
      WHERE handoff_id=?`).get(handoffId);
    if (!mapping) return null;
    const row = this.db.prepare(`SELECT id,goal,revision,card_id,attribution_question FROM workbench_unassigned_targets
      WHERE id=?`).get(mapping.target_id);
    if (!row || row.revision !== mapping.target_revision || row.card_id !== null) {
      throw new Error('target-attribution-scope-stale');
    }
    const totalCandidateCards = Number(this.db.prepare('SELECT COUNT(*) AS count FROM workbench_cards WHERE deleted_at IS NULL').get().count);
    const candidateCards = this.db.prepare(`SELECT id,title,project_name AS projectName,responsible_agent_id AS responsibleAgentId
      FROM workbench_cards WHERE deleted_at IS NULL ORDER BY project_name COLLATE BINARY,title COLLATE BINARY,id LIMIT 501`).all().slice(0, 500);
    const scope = { version: 1, handoffId,
      target: { id: row.id, goal: row.goal, revision: row.revision,
        status: row.attribution_question ? 'needs_clarification' : 'pending_attribution', attributionQuestion: row.attribution_question ?? null },
      candidateCards, totalCandidateCards, truncated: totalCandidateCards > candidateCards.length,
      allowedDecisions: ['existing_card', 'create_card', 'question'] };
    const digest = createHash('sha256').update(JSON.stringify(scope), 'utf8').digest('hex');
    return { scope, digest };
  }

  getNativeFileContinuationScope(handoff) {
    const sourceAuthorizationId = this.db.prepare(`SELECT execution_prompt_intent_authorization_id AS id
      FROM workbench_handoffs WHERE id=? AND execution_prompt_intent_at IS NOT NULL
        AND execution_prompt_intent_session_id=execution_session_id AND execution_prompt_intent_request_id=execution_request_id`)
      .get(handoff.id)?.id;
    if (!sourceAuthorizationId) return null;
    const grant = this.db.prepare(`SELECT allow_dsh_file_tools,allow_archive_excerpts,archive_scope_digest,revoked_at,employee_id
      FROM workbench_native_text_authorizations WHERE authorization_id=? AND handoff_id=?`).get(sourceAuthorizationId, handoff.id);
    if (!grant?.allow_dsh_file_tools) return null;
    if (grant.revoked_at) throw new Error('continuation-native-file-authorization-revoked');
    const source = this.getManagedSessionExecutionChoice(handoff.id);
    const settings = source?.nativeSessionSettings;
    if (grant.employee_id !== handoff.agentId || source?.employeeId !== handoff.agentId || source.mode !== 'new'
      || source.choiceSource !== 'owner' || source.nativeAuthorizationId !== sourceAuthorizationId || source.nativeSessionSettingsInvalid
      || settings?.nativeAuthorizationId !== source.nativeAuthorizationId || !withinNativeFileContinuationScope(settings, settings)) {
      throw new Error('continuation-native-file-scope-reselection-unavailable');
    }
    return { sourceAuthorizationId, settings, archiveScopeDigest: grant.allow_archive_excerpts ? grant.archive_scope_digest : null };
  }

  previewNativeTextAuthorization({ handoffId, provider, model, archiveBindingId = null, forContinuation = false, allowDshFileTools = false,
    targetAttributionScopeDigest = null, goalWorkflowRecovery = null, goalWorkflowStage = null }) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    if (this.db.prepare('SELECT 1 FROM workbench_os_action_proposals WHERE child_handoff_id=?').get(handoffId)) {
      throw new Error('os-action-child-native-authorization-forbidden');
    }
    if (this.hasCurrentOsExecutionGrant(handoffId)) throw new Error('os-execution-native-authorization-conflict');
    const handoff = this.getHandoff(handoffId);
    const employee = handoff && this.getEnabledAgentProfile(handoff.agentId);
    const continuationQueue = handoff?.execution?.queue?.state === 'claimed';
    const decision = forContinuation && goalWorkflowRecovery?.controlledWait
      ? this.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(goalWorkflowRecovery.controlledWait.decisionId) : null;
    let waitReceipt = null;
    try { waitReceipt = decision?.controlled_wait_json ? JSON.parse(decision.controlled_wait_json) : null; } catch {}
    const controlledWaitEligible = Boolean(forContinuation && goalWorkflowRecovery?.controlledWait && decision
      && decision.status === 'answered' && JSON.parse(decision.answer_json ?? 'null')?.effect === 'continue'
      && decision.version === goalWorkflowRecovery.controlledWait.decisionVersion
      && createHash('sha256').update(JSON.stringify(waitReceipt), 'utf8').digest('hex') === goalWorkflowRecovery.controlledWait.receiptDigest
      && waitReceipt?.hostReceipt?.kind === 'native-finalizer-limit-v1'
      && waitReceipt.sourceExecutionRequestId === handoff?.execution?.requestId
      && waitReceipt.sessionId === handoff?.execution?.sessionId && waitReceipt.terminalReason === 'error'
      && handoff?.execution?.status === 'failed' && handoff.execution.result == null
      && handoff.execution.queue?.state === 'done'
      && this.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=? AND request_id=?
        AND status='failed' AND grant_id=?`).get(handoffId, goalWorkflowRecovery.taskRequestId, goalWorkflowRecovery.grantId));
    const continuationEligible = forContinuation === true && (handoff?.execution?.status === 'interrupted'
      && handoff.execution.result == null && continuationQueue && handoff.execution.sessionId && handoff.execution.requestId
      && this.getExecutionSourceId(handoffId, handoff.execution.requestId, handoff.execution.sessionId) === null || controlledWaitEligible);
    const pendingEligible = handoff?.execution?.status === 'pending' && !handoff.execution.queue;
    const queryTurn = handoff?.snapshot?.purpose === 'query'
      ? this.db.prepare('SELECT thread_id AS threadId,turn_number AS turnNumber FROM workbench_query_turns WHERE handoff_id=?').get(handoffId) : null;
    let queryThread = null;
    if (handoff?.snapshot?.queryThread?.threadId) {
      queryThread = this.db.prepare('SELECT * FROM workbench_query_threads WHERE thread_id=?').get(handoff.snapshot.queryThread.threadId);
      const latestTurn = queryThread && this.db.prepare(`SELECT handoff_id AS handoffId FROM workbench_query_turns
        WHERE thread_id=? ORDER BY turn_number DESC LIMIT 1`).get(queryThread.thread_id);
      const currentGrant = queryThread?.native_authorization_id && this.db.prepare('SELECT revoked_at,expires_at,model_requests,max_model_requests FROM workbench_native_text_authorizations WHERE authorization_id=?')
        .get(queryThread.native_authorization_id);
      const initialIssue = queryTurn?.turnNumber === 1 && queryThread?.native_authorization_id == null;
      const currentAuthorizationActive = queryThread?.status === 'open' && queryTurn?.threadId === queryThread.thread_id
        && latestTurn?.handoffId === handoffId && currentGrant && !currentGrant.revoked_at
        && currentGrant.expires_at > Date.now() && currentGrant.model_requests < currentGrant.max_model_requests;
      const renewal = queryThread?.status === 'open' && queryTurn?.threadId === queryThread.thread_id
        && latestTurn?.handoffId === handoffId && currentGrant
        && (currentGrant.revoked_at || currentGrant.expires_at <= Date.now() || currentGrant.model_requests >= currentGrant.max_model_requests);
      if (!initialIssue && !currentAuthorizationActive && !renewal && !continuationEligible) throw new Error('query-thread-authorization-unavailable');
    }
    if (!handoff || !employee || (!pendingEligible && !continuationEligible)
      || handoff.snapshot?.purpose === 'query' && queryTurn && !handoff.snapshot?.queryThread
      || handoff.snapshot.temporaryAssignment
      || !handoff.cardId && (handoff.snapshot?.purpose !== 'query' || handoff.snapshot?.queryScope?.version !== 1
        || handoff.snapshot?.queryScope?.kind !== 'question-only')) {
      throw new Error('native-text-authorization-unavailable');
    }
    const selected = this.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(handoff.agentId);
    const modelSelection = selected ? { source: 'agent', selection: { provider: selected.provider, model: selected.model } }
      : { source: 'dsh-default', selection: null };
    const archiveScopeDigest = handoff.cardId ? this.getNativeTextArchiveScopeDigest(handoffId, archiveBindingId)
      : createHash('sha256').update(JSON.stringify({ kind: 'question-only', handoffId, employeeId: handoff.agentId }), 'utf8').digest('hex');
    const previous = this.getNativeTextAuthorization(handoffId);
    const snapshotDigest = createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex');
    const instructionsDigest = createHash('sha256').update(employee.instructions ?? '', 'utf8').digest('hex');
    const hasWorkflowContinuationTasks = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get());
    const isWorkflowContinuationTask = hasWorkflowContinuationTasks
      && Boolean(this.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=? LIMIT 1').get(handoffId));
    const hasControlledOccurrences = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get());
    const isControlledTask = hasControlledOccurrences
      && Boolean(this.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(handoffId));
    let workflowStageFileTools = null;
    if (goalWorkflowStage && isWorkflowContinuationTask) {
      try {
        const parent = this.db.prepare('SELECT policy_json,status,expires_at FROM workbench_goal_workflow_continuations WHERE grant_id=?')
          .get(goalWorkflowStage.grantId);
        const policy = parent && JSON.parse(parent.policy_json);
        const stage = policy?.plan?.find((item) => item.id === goalWorkflowStage.stepId);
        const task = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
        if (parent?.status === 'active' && parent.expires_at > Date.now() && parent.policy_json === goalWorkflowStage.parentPolicyJson
          && task?.request_id === goalWorkflowStage.requestId && task?.grant_id === goalWorkflowStage.grantId
          && task?.role === goalWorkflowStage.role && task?.step_id === goalWorkflowStage.stepId
          && (task.role === 'executor' ? stage?.assigneeId : stage?.reviewerAgentId) === task.agent_id
          && policy?.fileTools?.version === 1 && policy.fileTools.digest === createHash('sha256')
            .update(JSON.stringify(policy.fileTools.selection), 'utf8').digest('hex')) workflowStageFileTools = policy.fileTools;
      } catch {}
    }
    const fileRecoverySelection = forContinuation && isWorkflowContinuationTask && previous?.allowDshFileTools
      ? this.getWorkflowFileRecoverySelection(handoffId, goalWorkflowRecovery, previous.authorizationId) : null;
    const fileContinuationScope = continuationEligible && !goalWorkflowRecovery && !isWorkflowContinuationTask && !isControlledTask
      ? this.getNativeFileContinuationScope(handoff) : null;
    const dshFileToolsAvailable = Boolean(handoff.cardId && handoff.snapshot?.purpose !== 'query' && !handoff.snapshot.temporaryAssignment
      && !handoff.snapshot.archiveRecovery
      && !isControlledTask && (fileRecoverySelection || fileContinuationScope
        || !forContinuation && !goalWorkflowRecovery && (!isWorkflowContinuationTask || workflowStageFileTools)));
    if (allowDshFileTools && !dshFileToolsAvailable) throw new Error('native-dsh-file-tools-unavailable');
    const previewDigest = ({ allowArchiveExcerpts, allowDshFileTools = false }) => createHash('sha256').update(JSON.stringify({ handoffId,
      employeeId: handoff.agentId, snapshotDigest, instructionsDigest, modelSelection, provider, model,
      archiveScopeDigest: allowArchiveExcerpts ? archiveScopeDigest : null,
      allowDshFileTools: allowDshFileTools === true,
      ...(fileContinuationScope ? { fileContinuationScope } : {}),
      targetAttributionScopeDigest,
      ...(goalWorkflowStage ? { goalWorkflowStage: { grantId: goalWorkflowStage.grantId, requestId: goalWorkflowStage.requestId,
        role: goalWorkflowStage.role, stepId: goalWorkflowStage.stepId, fileToolsDigest: workflowStageFileTools?.digest ?? null,
        ...(goalWorkflowStage.onlyWriteFile ? { onlyWriteFile: goalWorkflowStage.onlyWriteFile } : {}) } } : {}),
      ...(fileRecoverySelection ? { fileRecoveryDigest: goalWorkflowRecovery.fileTools.digest,
        ...(previous.goalWorkflowStage?.onlyWriteFile ? { onlyWriteFile: previous.goalWorkflowStage.onlyWriteFile } : {}) } : {}),
      ...(forContinuation ? { continuationBinding: { sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
        bindingVersion: this.db.prepare('SELECT binding_version AS bindingVersion FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?')
          .get(handoff.agentId, handoffId)?.bindingVersion ?? null } } : {}),
      previous: previous ? { authorizationId: previous.authorizationId, revision: previous.revision,
        issuedAt: previous.issuedAt, modelRequests: previous.modelRequests, status: previous.status } : null }), 'utf8').digest('hex');
    return { handoffId, employeeId: handoff.agentId, snapshotDigest, instructionsDigest, modelSelection, provider, model,
      archiveScopeDigest, targetAttributionScopeDigest, previousAuthorization: previous, dshFileToolsAvailable,
      ...(fileContinuationScope ? { preserveDshFileTools: true,
        fileContinuationArchiveAvailable: Boolean(archiveScopeDigest && archiveScopeDigest === fileContinuationScope.archiveScopeDigest) } : {}), previewDigest };
  }

  getNativeTextArchiveScopeForCard({ cardId, agentId, archiveBindingId }) {
    const card = this.getCard(cardId);
    const employee = this.getEnabledAgentProfile(agentId);
    if (!card || !employee) throw new Error('native-text-archive-scope-unavailable');
    const linkedPaths = this.db.prepare('SELECT rel_path FROM archive_workspace_card_links WHERE card_id=? ORDER BY rel_path').all(cardId).map((item) => item.rel_path);
    const readGrants = Array.isArray(employee.archiveGrants) ? employee.archiveGrants.filter((grant) => grant?.operations?.includes?.('read'))
      .map((grant) => ({ archiveBindingId: grant.archiveBindingId, path: grant.path })).sort((a, b) => `${a.archiveBindingId}:${a.path}`.localeCompare(`${b.archiveBindingId}:${b.path}`)) : [];
    return { archiveScopeDigest: createHash('sha256').update(JSON.stringify({ cardId, archiveBindingId, linkedPaths, readGrants }), 'utf8').digest('hex'),
      linkedPaths, readGrants };
  }

  getNativeTextArchiveScopeDigest(handoffId, archiveBindingId) {
    const handoff = this.getHandoff(handoffId);
    if (!handoff) throw new Error('native-text-archive-scope-unavailable');
    return this.getNativeTextArchiveScopeForCard({ cardId: handoff.cardId, agentId: handoff.agentId, archiveBindingId }).archiveScopeDigest;
  }

  issueNativeTextAuthorization(input) {
    this.assertNotReservedReviewReworkHandoff(input?.handoffId);
    if (typeof input?.handoffId === 'string'
      && this.db.prepare('SELECT 1 FROM workbench_os_action_proposals WHERE child_handoff_id=?').get(input.handoffId)) {
      throw new Error('os-action-child-native-authorization-forbidden');
    }
    if (typeof input?.handoffId === 'string' && this.hasCurrentOsExecutionGrant(input.handoffId)) {
      throw new Error('os-execution-native-authorization-conflict');
    }
    const handoffId = requiredText(input?.handoffId, 'handoff-id', 120);
    const authorizationId = requiredText(input?.authorizationId, 'authorization-id', 120);
    const provider = requiredText(input?.provider, 'provider', 240);
    const model = requiredText(input?.model, 'model', 240);
    if (!Number.isSafeInteger(input?.expiresAt) || input.expiresAt <= Date.now() || input.expiresAt > Date.now() + 30 * 86400000
      || !Number.isSafeInteger(input?.maxModelRequests) || input.maxModelRequests < 1 || input.maxModelRequests > 100
      || typeof input?.allowArchiveExcerpts !== 'boolean'
      || input?.allowDshFileTools !== undefined && typeof input.allowDshFileTools !== 'boolean' || !input.modelSelection
      || !['agent', 'dsh-default'].includes(input.modelSelection.source)) throw new Error('native-text-authorization-invalid');
    const workflowStage = input.goalWorkflowStage ?? null;
    const workflowRecovery = input.goalWorkflowRecovery ?? null;
    const managedSessionRecovery = input.managedSessionRecovery ?? null;
    if (workflowRecovery && (Object.keys(workflowRecovery).some((key) => !['version','rootHandoffId','grantId','handoffId','taskRequestId',
      'stepId','attempt','role','agentId','sessionId','sourceRequestId','terminalSeq','terminalReason','terminalTurn','snapshotCursor',
      'sourceEvidenceDigest','originalTurnDigest','checkpointVersion','packetVersion','summaryDigest','planDigest','rootSnapshotDigest',
      'policyDigest','parentExpiresAt','parentMaxDispatches','parentDispatches','parentMaxModelRequests','parentModelRequests',
      'previousAuthorizationId','authorizationId','participantDigest','provider','model','modelSelection','controlledWait','fileTools'].includes(key))
      || workflowRecovery.version !== 1 || workflowRecovery.handoffId !== handoffId || !workflowRecovery.rootHandoffId
      || !workflowRecovery.grantId || !workflowRecovery.taskRequestId || !workflowRecovery.stepId
      || !Number.isSafeInteger(workflowRecovery.attempt) || !['executor','reviewer'].includes(workflowRecovery.role)
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.originalTurnDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.policyDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.rootSnapshotDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.participantDigest ?? '')
      || workflowRecovery.controlledWait && (Object.keys(workflowRecovery.controlledWait).some((key) => !['decisionId','decisionVersion','receiptDigest'].includes(key))
        || !workflowRecovery.controlledWait.decisionId || !Number.isSafeInteger(workflowRecovery.controlledWait.decisionVersion)
        || !/^[a-f0-9]{64}$/.test(workflowRecovery.controlledWait.receiptDigest ?? '')))) throw new Error('goal-workflow-continuation-owner-recovery-binding-invalid');
    if (workflowStage && (Object.keys(workflowStage).some((key) => !['grantId','rootHandoffId','parentStatus','parentExpiresAt',
      'parentMaxDispatches','parentDispatches','parentMaxModelRequests','parentModelRequests','parentPolicyJson','parentUpdatedAt',
      'requestId','handoffId','stepId','attempt','role','agentId','taskStatus','priorAuthorizationId','participant','onlyWriteFile'].includes(key))
      || typeof workflowStage.grantId !== 'string' || typeof workflowStage.rootHandoffId !== 'string'
      || typeof workflowStage.requestId !== 'string' || typeof workflowStage.handoffId !== 'string'
      || typeof workflowStage.stepId !== 'string' || !Number.isSafeInteger(workflowStage.attempt)
      || !['executor','reviewer'].includes(workflowStage.role) || typeof workflowStage.agentId !== 'string'
      || typeof workflowStage.parentPolicyJson !== 'string' || !workflowStage.participant)) {
      throw new Error('goal-workflow-continuation-native-binding-invalid');
    }
    return this.transaction(() => {
      const handoff = this.getHandoff(handoffId);
      const employee = handoff && this.getEnabledAgentProfile(handoff.agentId);
      const currentSelection = this.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(handoff?.agentId);
      const modelSelection = currentSelection ? { source: 'agent', selection: { provider: currentSelection.provider, model: currentSelection.model } }
        : { source: 'dsh-default', selection: null };
      if (workflowStage) {
        const parent = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(workflowStage.grantId);
        const task = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(workflowStage.requestId);
        const root = this.getHandoff(workflowStage.rootHandoffId);
        const queue = this.db.prepare('SELECT 1 FROM workbench_execution_queue WHERE handoff_id=?').get(handoffId);
        let policy = null;
        try { policy = parent && JSON.parse(parent.policy_json); } catch {}
        if (policy?.failedReviewRecovery && (workflowStage.role !== 'reviewer' || policy.failedReviewRecovery.handoffId !== handoffId
          || input.maxModelRequests !== policy.failedReviewRecovery.additionalModelRequests)) throw new Error('failed-review-recovery-scope-invalid');
        const step = policy?.plan?.find((item) => item.id === workflowStage.stepId);
        const authorizedAgentId = workflowStage.role === 'executor' ? step?.assigneeId : step?.reviewerAgentId;
        const participant = policy?.participants?.[workflowStage.agentId];
        const currentSnapshotDigest = root && createHash('sha256').update(JSON.stringify(root.snapshot), 'utf8').digest('hex');
        if (!parent || parent.grant_id !== workflowStage.grantId || parent.root_handoff_id !== workflowStage.rootHandoffId
          || workflowStage.parentStatus !== 'active' || parent.status !== 'active'
          || parent.expires_at <= Date.now() || parent.expires_at !== workflowStage.parentExpiresAt
          || parent.max_dispatches !== workflowStage.parentMaxDispatches || parent.dispatches !== workflowStage.parentDispatches
          || parent.max_model_requests !== workflowStage.parentMaxModelRequests || parent.model_requests !== workflowStage.parentModelRequests
          || parent.policy_json !== workflowStage.parentPolicyJson || parent.updated_at !== workflowStage.parentUpdatedAt
          || parent.model_requests >= parent.max_model_requests || parent.dispatches > parent.max_dispatches
          || !task || task.request_id !== workflowStage.requestId || task.root_handoff_id !== workflowStage.rootHandoffId
          || task.grant_id !== workflowStage.grantId || task.handoff_id !== handoffId || task.step_id !== workflowStage.stepId
          || task.attempt !== workflowStage.attempt || task.role !== workflowStage.role || task.agent_id !== workflowStage.agentId
          || task.status !== workflowStage.taskStatus || !['launch_claimed','queued'].includes(task.status)
          || (task.authorization_id ?? null) !== workflowStage.priorAuthorizationId
          || !handoff || handoff.agentId !== workflowStage.agentId || handoff.execution.status !== 'pending'
          || handoff.execution.sessionId || handoff.execution.requestId || handoff.execution.promptIntentAt || handoff.execution.queue || queue
          || !root || root.id !== workflowStage.rootHandoffId || root.cardId !== policy?.cardId
          || root.goal !== policy?.goal || currentSnapshotDigest !== policy?.snapshotDigest
          || !participant || !participant.roles?.includes(workflowStage.role)
          || authorizedAgentId !== workflowStage.agentId
          || (workflowStage.onlyWriteFile ?? null) !== (workflowStage.role === 'executor' ? step?.onlyWriteFile ?? null : null)
          || workflowStage.onlyWriteFile && (!input.allowDshFileTools || step.requiredFiles?.length !== 1
            || step.requiredFiles[0] !== workflowStage.onlyWriteFile)
          || JSON.stringify(participant) !== JSON.stringify(workflowStage.participant)
          || participant.provider !== input.provider || participant.model !== input.model
          || JSON.stringify(participant.modelSelection) !== JSON.stringify(input.modelSelection)) {
          throw new Error('goal-workflow-continuation-native-binding-invalid');
        }
      }
      const targetAttributionScope = input.targetAttributionScope ?? null;
      const targetAttributionScopeDigest = input.targetAttributionScopeDigest ?? null;
      const allowDshFileTools = input.allowDshFileTools === true;
      if (handoff?.snapshot?.archiveRecovery && (input.allowArchiveExcerpts || allowDshFileTools || workflowStage || workflowRecovery)) {
        throw new Error('archive-recovery-text-scope-required');
      }
      const previousAuthorization = this.getNativeTextAuthorization(handoffId);
      const fileRecoverySelection = workflowRecovery?.fileTools && input.forContinuation === true && previousAuthorization?.allowDshFileTools
        ? this.getWorkflowFileRecoverySelection(handoffId, workflowRecovery, previousAuthorization.authorizationId) : null;
      if (workflowRecovery?.fileTools && (!fileRecoverySelection || !allowDshFileTools || previousAuthorization?.goalWorkflowStage?.invalidWriteScope)) {
        throw new Error('goal-workflow-continuation-file-recovery-scope-changed');
      }
      const workflowFileToolsAuthorized = Boolean(workflowStage && (() => {
        try {
          const parent = this.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(workflowStage.grantId);
          const policy = parent && JSON.parse(parent.policy_json);
          return parent?.policy_json === workflowStage.parentPolicyJson && policy?.fileTools?.version === 1
            && policy.fileTools.digest === createHash('sha256').update(JSON.stringify(policy.fileTools.selection), 'utf8').digest('hex');
        } catch { return false; }
      })());
      if (allowDshFileTools && (!handoff.cardId || handoff.snapshot?.purpose === 'query' || handoff.snapshot.temporaryAssignment
        || managedSessionRecovery || (!fileRecoverySelection && (workflowRecovery
        || (workflowStage ? !workflowFileToolsAuthorized
          : this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()
            && this.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=? LIMIT 1').get(handoffId))))
        || this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get()
          && this.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(handoffId))) {
        throw new Error('native-dsh-file-tools-unavailable');
      }
      if (handoff && !handoff.cardId && input.allowArchiveExcerpts) throw new Error('query-question-only-archive-forbidden');
      if (targetAttributionScope) {
        const currentScope = this.getTargetAttributionScopeForHandoff(handoffId);
        if (!currentScope || currentScope.digest !== targetAttributionScopeDigest
          || JSON.stringify(currentScope.scope) !== JSON.stringify(targetAttributionScope)) throw new Error('target-attribution-scope-stale');
      } else if (targetAttributionScopeDigest !== null) throw new Error('target-attribution-scope-invalid');
      const preview = this.previewNativeTextAuthorization({ handoffId, provider, model, archiveBindingId: input.archiveBindingId ?? null,
        forContinuation: input.forContinuation === true, allowDshFileTools,
        goalWorkflowRecovery: input.goalWorkflowRecovery ?? null, goalWorkflowStage: workflowStage, targetAttributionScopeDigest });
      if (preview.preserveDshFileTools && !allowDshFileTools) throw new Error('continuation-native-file-authorization-required');
      if (preview.preserveDshFileTools && input.allowArchiveExcerpts && !preview.fileContinuationArchiveAvailable) {
        throw new Error('continuation-native-file-selection-outside-scope');
      }
      const controlledWaitEligible = Boolean(input.forContinuation === true && input.goalWorkflowRecovery?.controlledWait
        && handoff?.execution.status === 'failed' && handoff.execution.result == null && handoff.execution.queue?.state === 'done'
        && input.goalWorkflowRecovery.handoffId === handoffId
        && input.goalWorkflowRecovery.sourceRequestId === handoff.execution.requestId
        && input.goalWorkflowRecovery.sessionId === handoff.execution.sessionId
        && this.previewNativeTextAuthorization({ handoffId, provider, model, forContinuation: true,
          goalWorkflowRecovery: input.goalWorkflowRecovery }).previewDigest({ allowArchiveExcerpts: false }) !== null);
      const continuationEligible = input.forContinuation === true && (handoff?.execution.status === 'interrupted'
        && handoff.execution.result == null && handoff.execution.queue?.state === 'claimed'
        && handoff.execution.sessionId && handoff.execution.requestId
        && this.getExecutionSourceId(handoffId, handoff.execution.requestId, handoff.execution.sessionId) === null || controlledWaitEligible);
      const pendingEligible = handoff?.execution.status === 'pending' && !handoff.execution.queue;
      const controlledContinuation = input.ceoControlledContinuation ?? null;
      let controlledOccurrence = null;
      if (controlledContinuation) {
        controlledOccurrence = this.db.prepare(`SELECT occurrence_id AS occurrenceId,grant_id AS grantId,
          project_name AS projectName,schedule_id AS scheduleId,scheduled_at AS scheduledAt,handoff_id AS handoffId,native_authorization_id AS nativeAuthorizationId,status
          FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get(controlledContinuation.occurrenceId);
        const parent = controlledOccurrence && this.db.prepare(`SELECT * FROM workbench_ceo_controlled_grants WHERE grant_id=?`)
          .get(controlledOccurrence.grantId);
        if (!controlledOccurrence || controlledOccurrence.status !== 'outcome_unknown'
          || controlledOccurrence.handoffId !== handoffId || controlledOccurrence.grantId !== controlledContinuation.grantId
          || controlledOccurrence.nativeAuthorizationId !== controlledContinuation.expectedNativeAuthorizationId
          || controlledOccurrence.projectName !== controlledContinuation.projectName
          || controlledOccurrence.scheduleId !== controlledContinuation.scheduleId
          || controlledOccurrence.scheduledAt !== controlledContinuation.scheduledAt
          || controlledContinuation.handoffId !== handoffId
          || controlledOccurrence.projectName !== handoff.snapshot?.card?.projectName || !parent || parent.revoked_at
          || parent.expires_at <= Date.now() || parent.model_requests >= parent.max_model_requests
          || parent.model_requests !== controlledContinuation.modelRequests
          || parent.max_model_requests !== controlledContinuation.maxModelRequests
          || parent.expires_at !== controlledContinuation.expiresAt
          || parent.data_scope_digest !== controlledContinuation.dataScopeDigest
          || parent.provider_id !== provider || parent.model_id !== model
          || parent.model_selection_json !== JSON.stringify(modelSelection)
          || input.expiresAt > parent.expires_at || input.maxModelRequests > parent.max_model_requests - parent.model_requests
          || input.allowArchiveExcerpts !== (JSON.parse(parent.data_scope_json).allowArchiveExcerpts === true)
          || (input.allowArchiveExcerpts && input.archiveScopeDigest !== JSON.parse(parent.data_scope_json).archiveScopeDigest)) {
          throw new Error('ceo-controlled-interrupted-recovery-authorization-stale');
        }
      }
      if (!handoff || (!pendingEligible && !continuationEligible)
        || handoff.snapshot.temporaryAssignment || !employee || handoff.snapshot.agent?.id !== employee.id
        || JSON.stringify(input.modelSelection) !== JSON.stringify(modelSelection)
        || input.expectedPreviewDigest !== preview.previewDigest({ allowArchiveExcerpts: input.allowArchiveExcerpts, allowDshFileTools })
        || (input.allowArchiveExcerpts && input.archiveScopeDigest !== preview.archiveScopeDigest)
        || !/^[a-f0-9]{64}$/.test(input.snapshotDigest ?? '') || !/^[a-f0-9]{64}$/.test(input.instructionsDigest ?? '')
        || input.snapshotDigest !== createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex')
        || input.instructionsDigest !== createHash('sha256').update(employee.instructions ?? '', 'utf8').digest('hex')) {
        throw new Error('native-text-authorization-binding-invalid');
      }
      let managedRecoverySourceRow = null;
      if (managedSessionRecovery) {
        const assignment = this.db.prepare(`SELECT * FROM workbench_managed_session_reuse_assignments WHERE target_handoff_id=?`).get(handoffId);
        managedRecoverySourceRow = this.db.prepare(`SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?
          AND target_handoff_id=?`).get(managedSessionRecovery.previousGrantId, handoffId);
        const executionChoice = this.getManagedSessionExecutionChoice(handoffId);
        const source = managedSessionRecovery.recoverySource ?? {};
        const boundary = managedSessionRecovery.historyBoundary;
        if (Object.keys(managedSessionRecovery).some((key) => !['version','assignmentId','previousGrantId','previousNativeAuthorizationId',
          'handoffId','employeeId','sessionId','sourceProjectName','sourceRoute','lineage','historyBoundary','recoverySource','disclosure','digest'].includes(key))
          || managedSessionRecovery.version !== 1 || !/^[a-f0-9]{64}$/.test(managedSessionRecovery.digest ?? '')
          || createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(managedSessionRecovery).filter(([key]) => key !== 'digest'))), 'utf8').digest('hex') !== managedSessionRecovery.digest
          || !assignment || assignment.assignment_id !== managedSessionRecovery.assignmentId || assignment.status !== 'unknown'
          || assignment.target_employee_id !== handoff?.agentId || assignment.source_session_id !== managedSessionRecovery.sessionId
          || assignment.target_native_authorization_id !== managedSessionRecovery.previousNativeAuthorizationId
          || assignment.grant_id !== managedSessionRecovery.previousGrantId
          || !managedRecoverySourceRow || managedRecoverySourceRow.target_native_authorization_id !== managedSessionRecovery.previousNativeAuthorizationId
          || managedRecoverySourceRow.source_session_id !== managedSessionRecovery.sessionId
          || managedRecoverySourceRow.target_employee_id !== handoff?.agentId
          || managedRecoverySourceRow.source_project_name !== managedSessionRecovery.sourceProjectName
          || managedRecoverySourceRow.lineage_json !== JSON.stringify(managedSessionRecovery.lineage)
          || !boundary || source.handoffId !== handoffId || source.employeeId !== handoff?.agentId
          || source.sessionId !== handoff?.execution.sessionId || source.requestId !== handoff?.execution.requestId
          || source.snapshotCursor !== boundary.lastSeq || boundary.requestIds?.at(-1) !== source.requestId
          || boundary.requestIds?.length !== JSON.parse(managedRecoverySourceRow.history_boundary_json).requestIds?.length + 1
          || JSON.stringify(boundary.requestIds?.slice(0, -1)) !== JSON.stringify(JSON.parse(managedRecoverySourceRow.history_boundary_json).requestIds)
          || boundary.unattributedUserMessageCount !== JSON.parse(managedRecoverySourceRow.history_boundary_json).unattributedUserMessageCount
          || !/^[a-f0-9]{64}$/.test(source.sourceEvidenceDigest ?? '') || !/^[a-f0-9]{64}$/.test(source.originalTurnDigest ?? '')
          || !handoff || !continuationEligible || previousAuthorization?.authorizationId !== managedSessionRecovery.previousNativeAuthorizationId
          || executionChoice?.mode !== 'reuse' || executionChoice.assignmentId !== assignment.assignment_id
          || executionChoice.nativeAuthorizationId !== managedSessionRecovery.previousNativeAuthorizationId
          || JSON.stringify(JSON.parse(managedRecoverySourceRow.source_route_json)) !== JSON.stringify(managedSessionRecovery.sourceRoute)
          || managedRecoverySourceRow.history_boundary_json !== JSON.stringify(assignment.history_boundary_json
            ? JSON.parse(assignment.history_boundary_json) : null)
          || input.expiresAt > 30 * 86400000 + Date.now()) {
          throw new Error('managed-session-recovery-native-binding-stale');
        }
      }
      if (workflowRecovery) {
        const task = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?')
          .get(workflowRecovery.taskRequestId);
        const taskQueue = this.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(input.handoffId);
        const decision = workflowRecovery.controlledWait
          ? this.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(workflowRecovery.controlledWait.decisionId) : null;
        let controlledWaitReceipt = null;
        try { controlledWaitReceipt = decision?.controlled_wait_json ? JSON.parse(decision.controlled_wait_json) : null; } catch {}
        const controlledWaitValid = Boolean(workflowRecovery.controlledWait && decision && controlledWaitReceipt
          && decision.status === 'answered' && JSON.parse(decision.answer_json ?? 'null')?.effect === 'continue'
          && decision.version === workflowRecovery.controlledWait.decisionVersion
          && createHash('sha256').update(JSON.stringify(controlledWaitReceipt), 'utf8').digest('hex') === workflowRecovery.controlledWait.receiptDigest
          && controlledWaitReceipt.hostReceipt?.kind === 'native-finalizer-limit-v1'
          && controlledWaitReceipt.decisionId === decision.decision_id && controlledWaitReceipt.decisionVersion === decision.version
          && controlledWaitReceipt.rootHandoffId === workflowRecovery.rootHandoffId
          && controlledWaitReceipt.taskRequestId === workflowRecovery.taskRequestId
          && controlledWaitReceipt.handoffId === input.handoffId
          && controlledWaitReceipt.sourceExecutionRequestId === workflowRecovery.sourceRequestId
          && controlledWaitReceipt.sessionId === workflowRecovery.sessionId
          && controlledWaitReceipt.authorizationId === decision.source_authorization_id
          && controlledWaitReceipt.planDigest === workflowRecovery.planDigest
          && controlledWaitReceipt.rootSnapshotDigest === workflowRecovery.rootSnapshotDigest
          && controlledWaitReceipt.terminalReason === 'error' && controlledWaitReceipt.terminalSeq === workflowRecovery.terminalSeq
          && controlledWaitReceipt.sourceEvidenceDigest === workflowRecovery.sourceEvidenceDigest
          && task?.status === 'failed' && taskQueue?.state === 'done' && handoff.execution.status === 'failed'
          && handoff.execution.result == null);
        const parent = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?')
          .get(workflowRecovery.grantId);
        const root = parent && this.getHandoff(parent.root_handoff_id);
        const policy = parent && JSON.parse(parent.policy_json);
        const participant = policy?.participants?.[workflowRecovery.agentId];
        const step = policy?.plan?.find((item) => item.id === workflowRecovery.stepId);
        const assignee = workflowRecovery.role === 'executor' ? step?.assigneeId : step?.reviewerAgentId;
        const currentSourceDigestValid = (workflowRecovery.controlledWait ? handoff.execution.status === 'failed' : handoff.execution.status === 'interrupted')
          && handoff.execution.result === null
          && handoff.execution.sessionId === workflowRecovery.sessionId && handoff.execution.requestId === workflowRecovery.sourceRequestId
          && this.getExecutionSourceId(handoffId, workflowRecovery.sourceRequestId, workflowRecovery.sessionId) === null;
        if (!task || !parent || !root || !participant || !step || previousAuthorization?.authorizationId !== workflowRecovery.authorizationId
          || previousAuthorization.revokedAt === null && previousAuthorization.status === 'active'
          || task.request_id !== workflowRecovery.taskRequestId || task.root_handoff_id !== workflowRecovery.rootHandoffId
          || task.grant_id !== workflowRecovery.grantId || task.handoff_id !== handoffId || task.step_id !== workflowRecovery.stepId
          || task.attempt !== workflowRecovery.attempt || task.role !== workflowRecovery.role || task.agent_id !== workflowRecovery.agentId
          || !(task.status === 'unknown' || controlledWaitValid) || (task.authorization_id ?? null) !== workflowRecovery.previousAuthorizationId
          || !['paused','active'].includes(parent.status) || parent.root_handoff_id !== workflowRecovery.rootHandoffId
          || parent.expires_at !== workflowRecovery.parentExpiresAt || parent.expires_at <= Date.now()
          || parent.max_dispatches !== workflowRecovery.parentMaxDispatches || parent.dispatches !== workflowRecovery.parentDispatches
          || parent.max_model_requests !== workflowRecovery.parentMaxModelRequests || parent.model_requests !== workflowRecovery.parentModelRequests
          || parent.model_requests >= parent.max_model_requests || input.maxModelRequests > parent.max_model_requests - parent.model_requests
          || input.expiresAt > parent.expires_at || !currentSourceDigestValid || assignee !== workflowRecovery.agentId
          || (fileRecoverySelection ? step.executionKind !== 'file_write' : step.executionKind !== 'local_text')
          || createHash('sha256').update(JSON.stringify(policy), 'utf8').digest('hex') !== workflowRecovery.policyDigest
          || createHash('sha256').update(JSON.stringify(root.snapshot), 'utf8').digest('hex') !== workflowRecovery.rootSnapshotDigest
          || createHash('sha256').update(JSON.stringify(participant), 'utf8').digest('hex') !== workflowRecovery.participantDigest
          || participant.provider !== provider || participant.model !== model
          || JSON.stringify(participant.modelSelection) !== JSON.stringify(modelSelection)
          || input.allowArchiveExcerpts || input.archiveScopeDigest !== null) {
          throw new Error('goal-workflow-continuation-owner-recovery-binding-stale');
        }
      }
      if (previousAuthorization?.status === 'active') throw new Error('native-text-authorization-already-active');
      this.db.prepare(`INSERT INTO workbench_native_text_authorizations
        (authorization_id,handoff_id,employee_id,snapshot_digest,instructions_digest,model_selection_json,provider_id,model_id,
         archive_scope_digest,allow_archive_excerpts,allow_dsh_file_tools,target_attribution_scope_digest,target_attribution_scope_json,
         max_model_requests,expires_at,issued_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(authorizationId, handoffId, employee.id, input.snapshotDigest, input.instructionsDigest,
          JSON.stringify(modelSelection), provider, model, input.allowArchiveExcerpts ? preview.archiveScopeDigest : null,
          input.allowArchiveExcerpts ? 1 : 0, allowDshFileTools ? 1 : 0, targetAttributionScopeDigest,
          targetAttributionScope ? JSON.stringify(targetAttributionScope) : null,
          input.maxModelRequests, input.expiresAt, new Date().toISOString());
      const onlyWriteFile = workflowStage?.onlyWriteFile ?? (fileRecoverySelection ? previousAuthorization.goalWorkflowStage?.onlyWriteFile : null);
      if (onlyWriteFile) {
        const binding = workflowStage ?? workflowRecovery;
        this.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_events
          (event_key,root_handoff_id,grant_id,task_handoff_id,task_request_id,authorization_id,event_type,event_json,created_at)
          VALUES(?,?,?,?,?,?,'single-file-native-scope',?,?)`)
          .run(`native-single-file:${authorizationId}`, binding.rootHandoffId, binding.grantId, handoffId,
            workflowStage?.requestId ?? workflowRecovery.taskRequestId, authorizationId, JSON.stringify({ file: onlyWriteFile }), new Date().toISOString());
      }
      if (managedRecoverySourceRow) {
        const newGrantId = randomUUID();
        const recoverySource = managedSessionRecovery.recoverySource;
        this.db.prepare(`INSERT INTO workbench_managed_session_history_grants
          (grant_id,source_session_id,source_employee_id,source_task_id,source_project_name,source_route_json,lineage_json,
            history_boundary_json,target_employee_id,target_handoff_id,target_project_name,target_native_authorization_id,
            expires_at,recovery_source_json,revoked_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`)
          .run(newGrantId, managedRecoverySourceRow.source_session_id, managedRecoverySourceRow.source_employee_id,
            managedRecoverySourceRow.source_task_id, managedRecoverySourceRow.source_project_name, managedRecoverySourceRow.source_route_json,
            managedRecoverySourceRow.lineage_json, JSON.stringify(managedSessionRecovery.historyBoundary), handoff.agentId, handoffId,
            handoff.snapshot.card.projectName, authorizationId, input.expiresAt, JSON.stringify(recoverySource), new Date().toISOString());
      }
      if (handoff.snapshot?.purpose === 'query' && handoff.snapshot?.queryThread?.threadId) {
        const thread = this.db.prepare('SELECT * FROM workbench_query_threads WHERE thread_id=?')
          .get(handoff.snapshot.queryThread.threadId);
        const latestTurn = thread && this.db.prepare(`SELECT handoff_id AS handoffId FROM workbench_query_turns
          WHERE thread_id=? ORDER BY turn_number DESC LIMIT 1`).get(thread.thread_id);
        const previousId = thread?.native_authorization_id ?? null;
        const previousRow = previousId && this.db.prepare('SELECT revoked_at,expires_at,model_requests,max_model_requests FROM workbench_native_text_authorizations WHERE authorization_id=?').get(previousId);
        const initialIssue = handoff.snapshot.queryThread.turnNumber === 1 && previousId === null;
        const renewed = previousId && previousRow && (previousRow.revoked_at || previousRow.expires_at <= Date.now()
          || previousRow.model_requests >= previousRow.max_model_requests)
          && (latestTurn?.handoffId === handoffId || continuationEligible);
        if (!thread || thread.status !== 'open' || latestTurn?.handoffId !== handoffId || (!initialIssue && !renewed)) {
          throw new Error('query-thread-authorization-binding-stale');
        }
        const boundThread = this.db.prepare(`UPDATE workbench_query_threads SET native_authorization_id=?
          WHERE thread_id=? AND native_authorization_id IS ? AND status='open'`)
          .run(authorizationId, thread.thread_id, previousId);
        if (Number(boundThread.changes) !== 1) throw new Error('query-thread-authorization-binding-stale');
      }
      if (controlledOccurrence) {
        const rebound = this.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET native_authorization_id=?,
          continuation_receipt_id=NULL,reason='owner-renewed-native-authorization',updated_at=?
          WHERE occurrence_id=? AND grant_id=? AND handoff_id=? AND native_authorization_id=? AND status='outcome_unknown'`)
          .run(authorizationId, new Date().toISOString(), controlledOccurrence.occurrenceId, controlledOccurrence.grantId,
            handoffId, controlledOccurrence.nativeAuthorizationId);
        if (Number(rebound.changes) !== 1) throw new Error('ceo-controlled-interrupted-recovery-authorization-raced');
      }
      // A file renewal keeps the source choice and queue proof until the Owner starts the continuation.
      if (controlledOccurrence || continuationEligible && !preview.preserveDshFileTools) {
        const proof = { mode: 'native-text-proof', authorizationId, handoffId, employeeId: employee.id,
          snapshotDigest: input.snapshotDigest, instructionsDigest: input.instructionsDigest, modelSelection,
          provider, model, archiveScopeDigest: input.allowArchiveExcerpts ? preview.archiveScopeDigest : null,
          allowArchiveExcerpts: input.allowArchiveExcerpts, allowDshFileTools, maxModelRequests: input.maxModelRequests, expiresAt: input.expiresAt };
        const choice = this.getManagedSessionExecutionChoice(handoffId);
        if (choice?.mode === 'new') {
          const settings = choice.nativeSessionSettings;
          if (choice.nativeSessionSettingsInvalid || settings && settings.nativeAuthorizationId !== choice.nativeAuthorizationId) {
            throw new Error('managed-session-native-settings-authorization-stale');
          }
          const settingsJson = settings ? JSON.stringify({ ...settings, nativeAuthorizationId: authorizationId }) : null;
          const rebound = this.db.prepare(`UPDATE workbench_managed_session_execution_choices SET native_authorization_id=?,native_session_settings_json=?
            WHERE handoff_id=? AND employee_id=? AND mode='new' AND assignment_id IS NULL AND native_authorization_id=?`)
            .run(authorizationId, settingsJson, handoffId, employee.id, previousAuthorization?.authorizationId ?? null);
          if (Number(rebound.changes) !== 1) throw new Error('managed-session-new-continuation-choice-stale');
          Object.assign(proof, this.managedSessionChoiceExecutionProof(handoff, this.getNativeTextAuthorization(handoffId), { phase: 'queue' }));
        }
        const binding = executionScopeBindingDigest(proof);
        const queueBound = this.db.prepare(`UPDATE workbench_execution_queue SET scope_binding_sha256=?
          WHERE handoff_id=? AND state=? AND EXISTS (SELECT 1 FROM workbench_handoffs
            WHERE id=? AND execution_status=? AND execution_result_json IS NULL)`)
          .run(binding, handoffId, controlledWaitEligible ? 'done' : 'claimed', handoffId, controlledWaitEligible ? 'failed' : 'interrupted');
        if (Number(queueBound.changes) !== 1) throw new Error('native-text-continuation-queue-binding-stale');
      }
      return this.getNativeTextAuthorization(handoffId);
    });
  }

  revokeNativeTextAuthorization(handoffId, authorizationId) {
    const current = this.getNativeTextAuthorization(handoffId);
    const changed = current?.authorizationId === authorizationId
      ? this.db.prepare(`UPDATE workbench_native_text_authorizations SET revoked_at=?
        WHERE handoff_id=? AND authorization_id=? AND revoked_at IS NULL`).run(new Date().toISOString(), current.grantHandoffId, authorizationId)
      : { changes: 0 };
    return { revoked: Number(changed.changes) === 1, authorization: this.getNativeTextAuthorization(handoffId) };
  }

  cancelQueuedHandoff(id) {
    return this.transaction(() => {
      const handoff = this.getHandoff(id);
      if (!handoff) throw new Error('handoff-not-found');
      const raw = this.db.prepare(`SELECT execution_status,execution_session_id,execution_request_id,execution_prompt_intent_at
        FROM workbench_handoffs WHERE id=?`).get(id);
      const queue = this.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(id);
      if (!queue && raw.execution_status === 'pending' && raw.execution_session_id === null
        && raw.execution_request_id === null && raw.execution_prompt_intent_at === null) {
        this.db.prepare(`INSERT INTO workbench_execution_queue (handoff_id,state,requested_at)
          VALUES (?,'cancelled',?)`).run(id, new Date().toISOString());
        this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='cancelled',updated_at=?
          WHERE target_handoff_id=? AND status='reserved'`).run(new Date().toISOString(), id);
        this.db.prepare('DELETE FROM workbench_agent_session_bindings WHERE task_id=? AND employee_id=?').run(id, handoff.agentId);
        return this.getHandoff(id);
      }
      this.db.prepare(`UPDATE workbench_execution_queue SET state='cancelled', pause_reason=NULL
        WHERE handoff_id=? AND state IN ('queued','queued_paused')
          AND EXISTS (SELECT 1 FROM workbench_handoffs WHERE id=? AND execution_status='pending'
            AND execution_prompt_intent_at IS NULL)`).run(id, id);
      this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='cancelled',updated_at=?
        WHERE target_handoff_id=? AND status='reserved' AND EXISTS (SELECT 1 FROM workbench_execution_queue WHERE handoff_id=? AND state='cancelled')`)
        .run(new Date().toISOString(), id, id);
      if (this.db.prepare("SELECT 1 FROM workbench_managed_session_reuse_assignments WHERE target_handoff_id=? AND status='cancelled'").get(id)) {
        this.db.prepare('DELETE FROM workbench_agent_session_bindings WHERE task_id=? AND employee_id=?').run(id, handoff.agentId);
      }
      const updated = this.getHandoff(id);
      return updated;
    });
  }

  hasQueuedHandoffs() {
    return Boolean(this.db.prepare("SELECT 1 FROM workbench_execution_queue WHERE state='queued' LIMIT 1").get());
  }

  getQueuedExecutionBinding(handoffId) {
    return this.db.prepare(`SELECT q.seq AS queueSeq,q.requested_at AS requestedAt
      FROM workbench_execution_queue q JOIN workbench_handoffs h ON h.id=q.handoff_id
      WHERE q.handoff_id=? AND q.state='queued' AND h.execution_status='pending'`).get(handoffId) ?? null;
  }

  nextQueuedHandoffId() {
    return this.transaction(() => this.nextRunnableQueuedHandoffId());
  }

  recordAgentSession({ employeeId, taskId, handoffId = taskId, sessionId, stage = 'active', scopeDigest, modelSelection }) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    this.assertNotReservedReviewReworkHandoff(taskId);
    const employee = requiredText(employeeId, 'employee-id', 120);
    const task = requiredText(taskId, 'task-id', 120);
    const session = requiredText(sessionId, 'session-id', 120);
    if (!['active', 'idle', 'terminal', 'blocked'].includes(stage) || !/^[a-f0-9]{64}$/.test(scopeDigest ?? '')
      || !modelSelection || !['agent', 'dsh-default'].includes(modelSelection.source)) throw new Error('agent-session-record-invalid');
    const now = new Date().toISOString();
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM workbench_agent_session_records WHERE session_id=?').get(session);
      if (existing && (existing.employee_id !== employee || existing.task_id !== task || existing.handoff_id !== handoffId
        || existing.scope_digest !== scopeDigest || existing.model_selection_json !== JSON.stringify(modelSelection))) {
        throw new Error('agent-session-identity-conflict');
      }
      this.db.prepare(`INSERT INTO workbench_agent_session_records
        (session_id,employee_id,task_id,handoff_id,stage,scope_digest,model_selection_json,created_at,last_used_at,terminal_at)
        VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET stage=excluded.stage,
        last_used_at=excluded.last_used_at,terminal_at=excluded.terminal_at`)
        .run(session, employee, task, handoffId, stage, scopeDigest, JSON.stringify(modelSelection), existing?.created_at ?? now, now,
          stage === 'terminal' ? now : null);
      let binding = this.db.prepare('SELECT session_id,binding_version FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?').get(employee, task);
      if (!binding) {
        this.db.prepare('INSERT INTO workbench_agent_session_bindings(employee_id,task_id,session_id,binding_version,updated_at) VALUES (?,?,?,?,?)')
          .run(employee, task, session, 1, now);
        binding = { session_id: session, binding_version: 1 };
      } else if (binding.session_id !== session && this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workbench_native_undispatched_retry_receipts'").get()) {
        const retry = this.db.prepare(`SELECT * FROM workbench_native_undispatched_retry_receipts
          WHERE handoff_id=? ORDER BY rowid DESC LIMIT 1`).get(task);
        const prior = retry && JSON.parse(retry.previous_binding_json);
        const failed = retry && JSON.parse(retry.previous_execution_json);
        const current = retry && this.getHandoff(task);
        const grant = retry && this.getNativeTextAuthorization(task);
        if (prior?.employee_id === employee && prior.task_id === task && prior.session_id === binding.session_id
          && prior.binding_version === binding.binding_version && failed.sessionId === binding.session_id
          && ['starting', 'running'].includes(current?.execution.status) && current.execution.sessionId === session
          && current.execution.requestId && current.execution.requestId !== failed.requestId
          && current.execution.promptIntentAt === null && grant?.status === 'active' && grant.issuedAt >= retry.created_at) {
          const changed = this.db.prepare(`UPDATE workbench_agent_session_bindings SET session_id=?,binding_version=binding_version+1,updated_at=?
            WHERE employee_id=? AND task_id=? AND session_id=? AND binding_version=?`)
            .run(session, now, employee, task, binding.session_id, binding.binding_version);
          if (Number(changed.changes) !== 1) throw new Error('native-retry-session-binding-conflict');
          this.db.prepare("UPDATE workbench_agent_session_records SET stage='terminal',terminal_at=? WHERE session_id=?")
            .run(failed.completedAt, binding.session_id);
        }
      }
      return this.getAgentSessionState({ employeeId: employee, taskId: task });
    });
  }

  getAgentSessionState({ employeeId, taskId } = {}) {
    const employee = employeeId === undefined ? null : requiredText(employeeId, 'employee-id', 120);
    const task = taskId === undefined ? null : requiredText(taskId, 'task-id', 120);
    if (employee === null && task === null) throw new Error('agent-session-query-scope-required');
    const rows = this.db.prepare(`SELECT r.*, b.session_id AS bound_session_id, b.binding_version
      FROM workbench_agent_session_records r LEFT JOIN workbench_agent_session_bindings b
        ON b.employee_id=r.employee_id AND b.task_id=r.task_id
      WHERE (? IS NULL OR r.employee_id=?) AND (? IS NULL OR r.task_id=?)
      ORDER BY r.last_used_at DESC`).all(employee, employee, task, task);
    const reusedRows = this.db.prepare(`SELECT r.*,b.session_id AS bound_session_id,b.binding_version,
      a.target_handoff_id AS assigned_task_id,a.target_handoff_id AS assigned_handoff_id,a.status AS assignment_status,
      a.target_scope_digest AS assignment_scope_digest,a.created_at AS assignment_created_at,a.updated_at AS assignment_updated_at,
      r.task_id AS source_task_id,r.handoff_id AS source_handoff_id,r.scope_digest AS source_scope_digest,
      r.stage AS source_stage,r.last_used_at AS source_last_used_at,r.terminal_at AS source_terminal_at
      FROM workbench_managed_session_reuse_assignments a JOIN workbench_agent_session_records r ON r.session_id=a.source_session_id
      JOIN workbench_agent_session_bindings b ON b.employee_id=a.target_employee_id AND b.task_id=a.target_handoff_id
        AND b.session_id=a.source_session_id
      WHERE a.status IN ('reserved','starting','running','unknown','completed','failed')
        AND (? IS NULL OR a.target_employee_id=?) AND (? IS NULL OR a.target_handoff_id=?)
      ORDER BY a.updated_at DESC`).all(employee, employee, task, task);
    return [...rows, ...reusedRows].map((row) => {
      const assignmentStage = ({ reserved: 'idle', starting: 'active', running: 'active', completed: 'terminal', failed: 'terminal', unknown: 'blocked' })[row.assignment_status];
      const reused = typeof row.assignment_status === 'string';
      return {
        employeeId: row.employee_id, taskId: row.assigned_task_id ?? row.task_id, handoffId: row.assigned_handoff_id ?? row.handoff_id,
        sessionId: row.session_id, stage: assignmentStage ?? row.stage, isCurrent: row.session_id === row.bound_session_id,
        bindingVersion: row.session_id === row.bound_session_id ? row.binding_version : null,
        scopeDigest: reused ? row.assignment_scope_digest ?? null : row.scope_digest,
        modelSelection: JSON.parse(row.model_selection_json), createdAt: reused ? row.assignment_created_at : row.created_at,
        lastUsedAt: reused ? row.assignment_updated_at : row.last_used_at,
        terminalAt: reused ? (['completed', 'failed'].includes(row.assignment_status) ? row.assignment_updated_at : null) : row.terminal_at ?? null,
        ...(reused ? { sourceTaskId: row.source_task_id, sourceHandoffId: row.source_handoff_id, sourceScopeDigest: row.source_scope_digest,
          sourceStage: row.source_stage, sourceLastUsedAt: row.source_last_used_at, sourceTerminalAt: row.source_terminal_at ?? null } : {}),
      };
    });
  }

  getManagedSessionReuseForHandoff(handoffId) {
    const id = requiredText(handoffId, 'handoff-id', 120);
    const row = this.db.prepare(`SELECT a.*,g.source_project_name,g.source_route_json,g.lineage_json,g.history_boundary_json AS grant_boundary_json,
      g.expires_at AS grant_expires_at,g.revoked_at AS grant_revoked_at,g.target_native_authorization_id AS grant_native_authorization_id,
      g.recovery_source_json
      FROM workbench_managed_session_reuse_assignments a JOIN workbench_managed_session_history_grants g ON g.grant_id=a.grant_id
      WHERE a.target_handoff_id=?`).get(id);
    if (!row) return null;
    return { assignmentId: row.assignment_id, grantId: row.grant_id, sourceSessionId: row.source_session_id,
      sourceEmployeeId: row.source_employee_id, sourceTaskId: row.source_task_id, targetEmployeeId: row.target_employee_id,
      targetHandoffId: row.target_handoff_id, targetNativeAuthorizationId: row.target_native_authorization_id,
      targetScopeDigest: row.target_scope_digest ?? null,
      historyBoundary: JSON.parse(row.history_boundary_json), status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
      sourceProjectName: row.source_project_name, sourceRoute: JSON.parse(row.source_route_json),
      lineage: JSON.parse(row.lineage_json), grantExpiresAt: row.grant_expires_at, grantRevokedAt: row.grant_revoked_at,
      grantNativeAuthorizationId: row.grant_native_authorization_id,
      recoverySource: row.recovery_source_json ? JSON.parse(row.recovery_source_json) : null };
  }

  getManagedSessionExecutionChoice(handoffId) {
    const row = this.db.prepare(`SELECT handoff_id AS handoffId,employee_id AS employeeId,mode,assignment_id AS assignmentId,
      native_authorization_id AS nativeAuthorizationId,native_session_settings_json AS nativeSessionSettingsJson,
      choice_source AS choiceSource,chosen_at AS chosenAt FROM workbench_managed_session_execution_choices WHERE handoff_id=?`)
      .get(requiredText(handoffId, 'handoff-id', 120));
    if (!row) return null;
    let nativeSessionSettings = null;
    let nativeSessionSettingsInvalid = false;
    try {
      nativeSessionSettings = row.nativeSessionSettingsJson ? JSON.parse(row.nativeSessionSettingsJson) : null;
      if (nativeSessionSettings !== null && (typeof nativeSessionSettings !== 'object' || Array.isArray(nativeSessionSettings)
        || typeof nativeSessionSettings.workspaceId !== 'string' || !nativeSessionSettings.workspaceId
        || typeof nativeSessionSettings.workspacePath !== 'string' || !nativeSessionSettings.workspacePath
        || nativeSessionSettings.workspaceCanonicalPath !== undefined && (typeof nativeSessionSettings.workspaceCanonicalPath !== 'string' || !nativeSessionSettings.workspaceCanonicalPath)
        || typeof nativeSessionSettings.permissionPreset !== 'string' || !nativeSessionSettings.permissionPreset
        || typeof nativeSessionSettings.nativeAuthorizationId !== 'string' || !nativeSessionSettings.nativeAuthorizationId
        || !['read-only','workspace-write','danger-full-access'].includes(nativeSessionSettings.presetSpec?.sandbox)
        || !['ask','never'].includes(nativeSessionSettings.presetSpec?.approval))) nativeSessionSettingsInvalid = true;
    }
    catch { nativeSessionSettingsInvalid = true; }
    if (nativeSessionSettingsInvalid) nativeSessionSettings = null;
    delete row.nativeSessionSettingsJson;
    return { ...row, nativeSessionSettings, nativeSessionSettingsInvalid };
  }

  getManagedSessionReuseSessionIdForClaim(handoffId) {
    const row = this.db.prepare(`SELECT source_session_id FROM workbench_managed_session_reuse_assignments
      WHERE target_handoff_id=? AND status='reserved'`).get(requiredText(handoffId, 'handoff-id', 120));
    return row?.source_session_id ?? null;
  }

  assertManagedSessionAgentChoiceParent({ parentHandoffId, targetHandoffId, employeeId, parentSessionId, parentRequestId,
    parentAuthorizationId, parentRoute } = {}) {
    const parentTask = requiredText(parentHandoffId, 'parent-handoff-id', 120);
    const targetTask = requiredText(targetHandoffId, 'target-handoff-id', 120);
    const parent = this.getHandoff(parentTask);
    const target = this.getHandoff(targetTask);
    const parentNative = this.getNativeTextAuthorization(parentTask);
    const workflow = this.db.prepare("SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=? AND json_extract(workflow_json,'$.status')='active'")
      .get(parentTask);
    const direct = workflow && this.db.prepare(`SELECT 1 FROM json_each(?,'$.steps') step
      WHERE json_extract(step.value,'$.status')='dispatched'
        AND json_extract(step.value,'$.childHandoffId')=? LIMIT 1`).get(workflow.workflow_json, targetTask);
    const queue = this.db.prepare('SELECT 1 FROM workbench_execution_queue WHERE handoff_id=?').get(targetTask);
    const parentToolWindow = parent?.execution.status === 'running'
      || parent?.execution.status === 'starting' && parent.execution.promptIntentAt
        && parent.execution.promptIntentAuthorizationId === parentAuthorizationId
        && parent.execution.promptIntentSessionId === parentSessionId
        && parent.execution.promptIntentRequestId === parentRequestId;
    if (!parent || !target || !direct || !parentToolWindow
      || !parentNative || !['active','exhausted'].includes(parentNative.status) || parentNative.revokedAt
      || parentNative.expiresAt <= Date.now() || parentNative.authorizationId !== parentAuthorizationId
      || parentNative.employeeId !== employeeId || parentNative.provider !== parentRoute?.provider
      || parentNative.model !== parentRoute?.model || JSON.stringify(parentNative.modelSelection) !== JSON.stringify(parentRoute?.modelSelection)
      || parent.agentId !== employeeId || parent.execution.sessionId !== parentSessionId
      || parent.execution.requestId !== parentRequestId || parent.agentId !== parent.snapshot.agent?.id
      || target.agentId !== employeeId || target.snapshot?.agent?.id !== employeeId
      || target.snapshot?.card?.projectName !== parent.snapshot?.card?.projectName
      || target.execution.status !== 'pending' || queue || target.snapshot?.purpose === 'query'
      || target.snapshot?.temporaryAssignment) throw new Error('managed-session-agent-choice-scope-invalid');
    return { parent, target };
  }

  assertManagedSessionAgentOwnTaskChoice({ handoffId, employeeId, sessionId, requestId, authorizationId, route } = {}) {
    const task = requiredText(handoffId, 'handoff-id', 120);
    const employee = requiredText(employeeId, 'employee-id', 120);
    const session = requiredText(sessionId, 'session-id', 120);
    const request = requiredText(requestId, 'request-id', 120);
    const handoff = this.getHandoff(task);
    const native = this.getNativeTextAuthorization(task);
    const binding = this.db.prepare('SELECT session_id FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?')
      .get(employee, task);
    if (!handoff || handoff.agentId !== employee || handoff.snapshot?.agent?.id !== employee
      || !['starting', 'running'].includes(handoff.execution.status) || handoff.execution.sessionId !== session
      || handoff.execution.requestId !== request || binding?.session_id !== session
      || handoff.snapshot?.purpose === 'query' || handoff.snapshot?.temporaryAssignment
      || !native || !['active', 'exhausted'].includes(native.status) || native.revokedAt || native.expiresAt <= Date.now()
      || native.authorizationId !== authorizationId || native.employeeId !== employee
      || native.provider !== route?.provider || native.model !== route?.model
      || JSON.stringify(native.modelSelection) !== JSON.stringify(route?.modelSelection)) {
      throw new Error('managed-session-agent-own-task-scope-invalid');
    }
    return { target: handoff, native };
  }

  reserveManagedSessionReuse({ handoffId, grantId, assignmentId, nativeAuthorizationId, boundary, choiceSource = 'owner', agentChoiceParent = null,
    agentOwnTaskSwitch = null }) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    if (!['owner','agent'].includes(choiceSource)) throw new Error('managed-session-choice-source-invalid');
    const task = requiredText(handoffId, 'handoff-id', 120);
    const grant = requiredText(grantId, 'managed-session-history-grant-id', 120);
    const assignment = requiredText(assignmentId, 'managed-session-reuse-assignment-id', 120);
    const nativeId = requiredText(nativeAuthorizationId, 'native-authorization-id', 120);
    const savedBoundary = this.db.prepare('SELECT history_boundary_json FROM workbench_managed_session_history_grants WHERE grant_id=?').get(grant)?.history_boundary_json;
    if (!boundary || !savedBoundary || JSON.stringify(boundary) !== savedBoundary) throw new Error('managed-session-history-boundary-stale');
    return this.transaction(() => {
      const handoff = this.getHandoff(task);
      const share = this.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(grant);
      const native = this.getNativeTextAuthorization(task);
      const source = share && this.db.prepare('SELECT * FROM workbench_agent_session_records WHERE session_id=?').get(share.source_session_id);
      const route = share && JSON.parse(share.source_route_json);
      const lineage = share && JSON.parse(share.lineage_json);
      const targetScopeDigest = handoff && native ? createHash('sha256').update(JSON.stringify({
        handoffId: handoff.id, agentId: handoff.agentId, snapshot: handoff.snapshot, modelSelection: native.modelSelection,
      }), 'utf8').digest('hex') : null;
      const queue = this.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(task);
      const prior = this.getManagedSessionReuseForHandoff(task);
      const priorChoice = this.getManagedSessionExecutionChoice(task);
      if (choiceSource === 'agent') {
        if (priorChoice) throw new Error('managed-session-agent-choice-already-selected');
        if (agentOwnTaskSwitch) this.assertManagedSessionAgentOwnTaskChoice({ ...agentOwnTaskSwitch, handoffId: task });
        else this.assertManagedSessionAgentChoiceParent({ ...agentChoiceParent, targetHandoffId: task });
      }
      if (!handoff || !share || !source || !native || native.status !== 'active' || native.authorizationId !== nativeId
        || share.target_handoff_id !== task || share.target_employee_id !== handoff.agentId
        || share.target_native_authorization_id !== nativeId || share.revoked_at || share.expires_at <= Date.now()
        || handoff.snapshot?.purpose === 'query'
        || (agentOwnTaskSwitch ? !['starting', 'running'].includes(handoff.execution.status) : handoff.execution.status !== 'pending')
        || (queue && !(agentOwnTaskSwitch && queue.state === 'claimed'))
        || source.employee_id !== handoff.agentId || share.source_employee_id !== handoff.agentId
        || share.target_project_name !== handoff.snapshot?.card?.projectName
        || share.history_boundary_json !== JSON.stringify(boundary)
        || native.provider !== route.provider || native.model !== route.model
        || JSON.stringify(native.modelSelection) !== JSON.stringify(route.modelSelection)
        || share.expires_at > native.expiresAt || !Array.isArray(lineage) || !lineage.length) throw new Error('managed-session-reuse-binding-invalid');
      for (const item of lineage) {
        const sourceTask = this.db.prepare(`SELECT h.agent_id AS employeeId,h.execution_status AS status,h.execution_session_id AS sessionId,
          h.snapshot_json AS snapshot,c.project_name AS projectName FROM workbench_handoffs h JOIN workbench_cards c ON c.id=h.card_id WHERE h.id=?`)
          .get(item.taskId);
        const sourceGrant = this.db.prepare(`SELECT provider_id AS provider,model_id AS model,model_selection_json AS modelSelection
          FROM workbench_native_text_authorizations WHERE handoff_id=? ORDER BY issued_at DESC,rowid DESC LIMIT 1`).get(item.taskId);
        if (!sourceTask || sourceTask.employeeId !== handoff.agentId || sourceTask.status !== 'completed'
          || sourceTask.sessionId !== share.source_session_id || sourceTask.projectName !== share.source_project_name
          || JSON.parse(sourceTask.snapshot).purpose === 'query' || !sourceGrant
          || sourceGrant.provider !== route.provider || sourceGrant.model !== route.model
          || sourceGrant.modelSelection !== JSON.stringify(route.modelSelection)) throw new Error('managed-session-reuse-lineage-changed');
      }
      if (prior) {
        if (prior.grantId !== grant || prior.sourceSessionId !== share.source_session_id || prior.targetNativeAuthorizationId !== nativeId) {
          throw new Error('managed-session-reuse-already-selected');
        }
        if (prior.status === 'reserved') return prior;
        throw new Error('managed-session-reuse-selection-not-pending');
      }
      const active = this.db.prepare(`SELECT 1 FROM workbench_managed_session_reuse_assignments
        WHERE source_session_id=? AND status IN ('reserved','starting','running','unknown') LIMIT 1`).get(share.source_session_id);
      if (active) throw new Error('managed-session-reuse-session-occupied');
      this.db.prepare(`INSERT INTO workbench_managed_session_reuse_assignments
        (assignment_id,grant_id,source_session_id,source_employee_id,source_task_id,target_employee_id,target_handoff_id,
          target_native_authorization_id,history_boundary_json,target_scope_digest,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'reserved',?,?)`).run(assignment, grant, share.source_session_id, share.source_employee_id,
        share.source_task_id, share.target_employee_id, task, nativeId, JSON.stringify(boundary), targetScopeDigest,
        new Date().toISOString(), new Date().toISOString());
      const binding = this.db.prepare('SELECT session_id FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?')
        .get(handoff.agentId, task);
      if (agentOwnTaskSwitch && (binding?.session_id !== agentOwnTaskSwitch.sessionId || share.source_session_id === agentOwnTaskSwitch.sessionId)) {
        throw new Error('managed-session-agent-own-task-binding-conflict');
      }
      if (!agentOwnTaskSwitch && binding && binding.session_id !== share.source_session_id) throw new Error('managed-session-reuse-agent-binding-conflict');
      if (!agentOwnTaskSwitch && !binding) this.db.prepare(`INSERT INTO workbench_agent_session_bindings(employee_id,task_id,session_id,binding_version,updated_at)
        VALUES(?,?,?,?,?)`).run(handoff.agentId, task, share.source_session_id, 1, new Date().toISOString());
      this.db.prepare(`INSERT INTO workbench_managed_session_execution_choices
        (handoff_id,employee_id,mode,assignment_id,native_authorization_id,choice_source,chosen_at) VALUES(?,?,'reuse',?,?,?,?)
        ON CONFLICT(handoff_id) DO UPDATE SET mode='reuse',assignment_id=excluded.assignment_id,
        native_authorization_id=excluded.native_authorization_id,native_session_settings_json=NULL,
        choice_source=excluded.choice_source,chosen_at=excluded.chosen_at`)
        .run(task, handoff.agentId, assignment, nativeId, choiceSource, new Date().toISOString());
      return this.getManagedSessionReuseForHandoff(task);
    });
  }

  chooseNewSessionForHandoff(handoffId, nativeSessionSettings = null) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    const task = requiredText(handoffId, 'handoff-id', 120);
    if (nativeSessionSettings !== null && (typeof nativeSessionSettings.workspaceId !== 'string' || !nativeSessionSettings.workspaceId
      || typeof nativeSessionSettings.workspacePath !== 'string' || !nativeSessionSettings.workspacePath
      || nativeSessionSettings.workspaceCanonicalPath !== undefined && (typeof nativeSessionSettings.workspaceCanonicalPath !== 'string' || !nativeSessionSettings.workspaceCanonicalPath)
      || typeof nativeSessionSettings.permissionPreset !== 'string' || !nativeSessionSettings.permissionPreset
      || !['read-only', 'workspace-write', 'danger-full-access'].includes(nativeSessionSettings.presetSpec?.sandbox)
      || !['ask', 'never'].includes(nativeSessionSettings.presetSpec?.approval)
      || Object.keys(nativeSessionSettings).some((key) => !['workspaceId','workspacePath','workspaceCanonicalPath','permissionPreset','presetSpec'].includes(key)))) {
      throw new Error('managed-session-native-settings-invalid');
    }
    return this.transaction(() => {
      const handoff = this.getHandoff(task);
      const row = this.getManagedSessionReuseForHandoff(task);
      const queue = this.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(task);
      const native = this.getNativeTextAuthorization(task);
      if (!handoff || !native || native.status !== 'active' || handoff.execution.status !== 'pending' || queue) throw new Error('managed-session-choice-no-longer-pending');
      const settingsJson = nativeSessionSettings === null ? null
        : JSON.stringify({ ...nativeSessionSettings, nativeAuthorizationId: native.authorizationId });
      if (!row) {
        this.db.prepare(`INSERT INTO workbench_managed_session_execution_choices
          (handoff_id,employee_id,mode,assignment_id,native_authorization_id,native_session_settings_json,choice_source,chosen_at) VALUES(?,?,'new',NULL,?,?,'owner',?)
          ON CONFLICT(handoff_id) DO UPDATE SET mode='new',assignment_id=NULL,native_authorization_id=excluded.native_authorization_id,
            native_session_settings_json=excluded.native_session_settings_json,choice_source='owner',chosen_at=excluded.chosen_at`)
          .run(task, handoff.agentId, native.authorizationId, settingsJson, new Date().toISOString());
        return { mode: 'new', handoffId: task };
      }
      if (!['reserved','revoked'].includes(row.status)) throw new Error('managed-session-choice-already-started');
      this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='cancelled',updated_at=?
        WHERE assignment_id=? AND status IN ('reserved','revoked')`).run(new Date().toISOString(), row.assignmentId);
      if (row.status === 'reserved') this.db.prepare('UPDATE workbench_managed_session_history_grants SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL')
        .run(new Date().toISOString(), row.grantId);
      this.db.prepare('DELETE FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=? AND session_id=?')
        .run(row.targetEmployeeId, task, row.sourceSessionId);
      this.db.prepare(`INSERT INTO workbench_managed_session_execution_choices
        (handoff_id,employee_id,mode,assignment_id,native_authorization_id,native_session_settings_json,choice_source,chosen_at) VALUES(?,?,'new',NULL,?,?,'owner',?)
        ON CONFLICT(handoff_id) DO UPDATE SET mode='new',assignment_id=NULL,native_authorization_id=excluded.native_authorization_id,
          native_session_settings_json=excluded.native_session_settings_json,choice_source='owner',chosen_at=excluded.chosen_at`)
        .run(task, handoff.agentId, native.authorizationId, settingsJson, new Date().toISOString());
      return { mode: 'new', handoffId: task };
    });
  }

  chooseNewSessionForHandoffAsAgent({ parentHandoffId, handoffId, employeeId, parentSessionId, parentRequestId, nativeAuthorizationId,
    parentAuthorizationId, parentRoute } = {}) {
    const task = requiredText(handoffId, 'handoff-id', 120);
    const parentTask = requiredText(parentHandoffId, 'parent-handoff-id', 120);
    return this.transaction(() => {
      const handoff = this.getHandoff(task);
      const native = this.getNativeTextAuthorization(task);
      if (this.getManagedSessionExecutionChoice(task)) throw new Error('managed-session-agent-choice-already-selected');
      this.assertManagedSessionAgentChoiceParent({ parentHandoffId: parentTask, targetHandoffId: task, employeeId,
        parentSessionId, parentRequestId, parentAuthorizationId, parentRoute });
      if (!handoff || !native || native.status !== 'active' || native.authorizationId !== nativeAuthorizationId) {
        throw new Error('managed-session-agent-choice-scope-invalid');
      }
      this.db.prepare(`INSERT INTO workbench_managed_session_execution_choices
        (handoff_id,employee_id,mode,assignment_id,native_authorization_id,choice_source,chosen_at) VALUES(?,?,'new',NULL,?,'agent',?)`)
        .run(task, employeeId, nativeAuthorizationId, new Date().toISOString());
      return { mode: 'new', handoffId: task, choiceSource: 'agent' };
    });
  }

  startAgentSubagentRun({ delegationId, employeeId, taskId, parentSessionId, parentRequestId, childSessionId,
    goalDigest, scopeDigest, authorizationId, modelSelection } = {}) {
    const delegation = requiredText(delegationId, 'delegation-id', 120);
    const employee = requiredText(employeeId, 'employee-id', 120);
    const task = requiredText(taskId, 'task-id', 120);
    const parentSession = requiredText(parentSessionId, 'parent-session-id', 120);
    const parentRequest = requiredText(parentRequestId, 'parent-request-id', 120);
    const childSession = requiredText(childSessionId, 'child-session-id', 120);
    const authorization = requiredText(authorizationId, 'subagent-authorization-id', 160);
    if (childSession === parentSession || !/^[a-f0-9]{64}$/.test(goalDigest ?? '') || !/^[a-f0-9]{64}$/.test(scopeDigest ?? '')
      || !modelSelection || !['agent', 'dsh-default'].includes(modelSelection.source)) throw new Error('agent-subagent-run-invalid');
    return this.transaction(() => {
      const prior = this.getAgentSubagentRun(delegation);
      if (prior) {
        if (prior.employeeId !== employee || prior.taskId !== task || prior.parentSessionId !== parentSession
          || prior.parentRequestId !== parentRequest || prior.childSessionId !== childSession
          || prior.goalDigest !== goalDigest || prior.scopeDigest !== scopeDigest || prior.authorizationId !== authorization
          || JSON.stringify(prior.modelSelection) !== JSON.stringify(modelSelection)) throw new Error('agent-subagent-idempotency-conflict');
        return prior;
      }
      const priorActive = this.db.prepare(`SELECT delegation_id FROM workbench_agent_subagent_runs
        WHERE employee_id=? AND task_id=? AND parent_session_id=? AND parent_request_id=? AND goal_digest=?
          AND status IN ('creating','running','unknown') ORDER BY created_at,delegation_id LIMIT 1`)
        .get(employee, task, parentSession, parentRequest, goalDigest);
      if (priorActive) throw Object.assign(new Error('agent-subagent-outcome-unresolved'), {
        existingRun: this.getAgentSubagentRun(priorActive.delegation_id),
      });
      const handoff = this.getHandoff(task);
      const binding = handoff && this.db.prepare('SELECT session_id FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?').get(employee, task);
      const unresolved = this.db.prepare("SELECT 1 FROM workbench_agent_session_governance_events WHERE task_id=? AND session_id=? AND status!='resolved' LIMIT 1")
        .get(task, parentSession);
      if (!handoff || handoff.agentId !== employee || handoff.execution.status !== 'running'
        || handoff.execution.sessionId !== parentSession || handoff.execution.requestId !== parentRequest
        || binding?.session_id !== parentSession || unresolved) throw new Error('agent-subagent-parent-binding-invalid');
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO workbench_agent_subagent_runs
        (delegation_id,employee_id,task_id,parent_session_id,parent_request_id,child_session_id,status,goal_digest,scope_digest,authorization_id,
          model_selection_json,result_summary,result_digest,terminal_reason,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'creating',?,?,?,?,NULL,NULL,'',?,?)`)
        .run(delegation, employee, task, parentSession, parentRequest, childSession, goalDigest, scopeDigest, authorization,
          JSON.stringify(modelSelection), now, now);
      return this.getAgentSubagentRun(delegation);
    });
  }

  getAgentSubagentRun(delegationId) {
    const row = this.db.prepare('SELECT * FROM workbench_agent_subagent_runs WHERE delegation_id=?')
      .get(requiredText(delegationId, 'delegation-id', 120));
    return row ? { delegationId: row.delegation_id, employeeId: row.employee_id, taskId: row.task_id,
      parentSessionId: row.parent_session_id, parentRequestId: row.parent_request_id, childSessionId: row.child_session_id,
      status: row.status, goalDigest: row.goal_digest, scopeDigest: row.scope_digest,
      authorizationId: row.authorization_id,
      modelSelection: JSON.parse(row.model_selection_json), resultSummary: row.result_summary ?? null,
      resultDigest: row.result_digest ?? null, terminalReason: row.terminal_reason,
      createdAt: row.created_at, updatedAt: row.updated_at } : null;
  }

  getAgentSubagentRuns({ employeeId, taskId } = {}) {
    const employee = employeeId === undefined ? null : requiredText(employeeId, 'employee-id', 120);
    const task = taskId === undefined ? null : requiredText(taskId, 'task-id', 120);
    if (employee === null && task === null) throw new Error('agent-subagent-query-scope-required');
    return this.db.prepare(`SELECT delegation_id FROM workbench_agent_subagent_runs
      WHERE (? IS NULL OR employee_id=?) AND (? IS NULL OR task_id=?) ORDER BY created_at,delegation_id`)
      .all(employee, employee, task, task).map((row) => this.getAgentSubagentRun(row.delegation_id));
  }

  updateAgentSubagentRun({ delegationId, status, resultSummary = null, resultDigest = null, terminalReason = '' } = {}) {
    const id = requiredText(delegationId, 'delegation-id', 120);
    if (!['running', 'completed', 'failed', 'canceled', 'unknown'].includes(status)
      || (resultSummary !== null && (typeof resultSummary !== 'string' || resultSummary.length > 2000))
      || (resultDigest !== null && !/^[a-f0-9]{64}$/.test(resultDigest))
      || typeof terminalReason !== 'string' || terminalReason.length > 120) throw new Error('agent-subagent-status-invalid');
    if (status === 'completed' && (typeof resultSummary !== 'string' || !resultSummary.trim() || !resultDigest)) throw new Error('agent-subagent-result-invalid');
    if (status !== 'completed' && (resultSummary !== null || resultDigest !== null)) throw new Error('agent-subagent-result-invalid');
    return this.transaction(() => {
      const run = this.db.prepare('SELECT status FROM workbench_agent_subagent_runs WHERE delegation_id=?').get(id);
      if (!run || !['creating', 'running'].includes(run.status)) throw new Error('agent-subagent-transition-conflict');
      if (status === 'running' && run.status !== 'creating') return this.getAgentSubagentRun(id);
      const updated = this.db.prepare(`UPDATE workbench_agent_subagent_runs SET status=?,result_summary=?,result_digest=?,terminal_reason=?,updated_at=?
        WHERE delegation_id=? AND status IN ('creating','running')`)
        .run(status, resultSummary, resultDigest, terminalReason, new Date().toISOString(), id);
      if (Number(updated.changes) !== 1) throw new Error('agent-subagent-transition-conflict');
      return this.getAgentSubagentRun(id);
    });
  }

  compareAndSwapAgentSessionBinding({ employeeId, taskId, expectedVersion, sessionId }) {
    this.assertNotReservedReviewReworkHandoff(taskId);
    const employee = requiredText(employeeId, 'employee-id', 120);
    const task = requiredText(taskId, 'task-id', 120);
    const session = requiredText(sessionId, 'session-id', 120);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error('agent-session-binding-version-invalid');
    return this.transaction(() => {
      const record = this.db.prepare('SELECT employee_id,task_id FROM workbench_agent_session_records WHERE session_id=?').get(session);
      if (!record || record.employee_id !== employee || record.task_id !== task) throw new Error('agent-session-binding-scope-mismatch');
      const current = this.db.prepare('SELECT session_id,binding_version FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?').get(employee, task);
      if ((current?.binding_version ?? 0) !== expectedVersion) throw new Error('agent-session-binding-conflict');
      const now = new Date().toISOString();
      if (current) {
        const updated = this.db.prepare(`UPDATE workbench_agent_session_bindings SET session_id=?,binding_version=binding_version+1,updated_at=?
          WHERE employee_id=? AND task_id=? AND binding_version=?`).run(session, now, employee, task, expectedVersion);
        if (Number(updated.changes) !== 1) throw new Error('agent-session-binding-conflict');
      } else {
        this.db.prepare('INSERT INTO workbench_agent_session_bindings(employee_id,task_id,session_id,binding_version,updated_at) VALUES (?,?,?,?,?)')
          .run(employee, task, session, 1, now);
      }
      return this.getAgentSessionState({ employeeId: employee, taskId: task });
    });
  }

  requestAgentSessionSwitch({ employeeId, taskId, expectedBindingVersion, reason }) {
    this.assertNotReservedReviewReworkHandoff(taskId);
    const employee = requiredText(employeeId, 'employee-id', 120);
    const task = requiredText(taskId, 'task-id', 120);
    const note = requiredText(reason, 'switch-reason', 500);
    if (!Number.isSafeInteger(expectedBindingVersion) || expectedBindingVersion < 1) throw new Error('agent-session-binding-version-invalid');
    return this.transaction(() => {
      const binding = this.db.prepare('SELECT session_id,binding_version FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?').get(employee, task);
      if (!binding || binding.binding_version !== expectedBindingVersion) throw new Error('agent-session-binding-conflict');
      const existing = this.db.prepare(`SELECT * FROM workbench_agent_session_switch_intents
        WHERE employee_id=? AND task_id=? AND expected_binding_version=? AND reason=?`).get(employee, task, expectedBindingVersion, note);
      if (existing) return this.#toSessionSwitchIntent(existing);
      const now = new Date().toISOString();
      const id = `session-switch-${randomUUID()}`;
      this.db.prepare(`INSERT INTO workbench_agent_session_switch_intents
        (intent_id,employee_id,task_id,expected_binding_version,from_session_id,reason,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'requested',?,?)`).run(id, employee, task, expectedBindingVersion, binding.session_id, note, now, now);
      return this.getAgentSessionSwitchRequest(id);
    });
  }

  #toSessionSwitchIntent(row) {
    return { intentId: row.intent_id, employeeId: row.employee_id, taskId: row.task_id,
      expectedBindingVersion: row.expected_binding_version, fromSessionId: row.from_session_id,
      reason: row.reason, status: row.status, blockedReason: row.blocked_reason,
      resumePacket: row.resume_packet_json ? JSON.parse(row.resume_packet_json) : null,
      targetSessionId: row.target_session_id ?? null, targetRequestId: row.target_request_id ?? null,
      createdAt: row.created_at, updatedAt: row.updated_at };
  }

  getAgentSessionSwitchRequest(intentId) {
    const row = this.db.prepare('SELECT * FROM workbench_agent_session_switch_intents WHERE intent_id=?').get(requiredText(intentId, 'intent-id', 120));
    return row ? this.#toSessionSwitchIntent(row) : null;
  }

  getAgentSessionSwitchRequests({ employeeId, taskId } = {}) {
    const employee = employeeId === undefined ? null : requiredText(employeeId, 'employee-id', 120);
    const task = taskId === undefined ? null : requiredText(taskId, 'task-id', 120);
    if (employee === null && task === null) throw new Error('agent-session-switch-query-scope-required');
    return this.db.prepare(`SELECT * FROM workbench_agent_session_switch_intents
      WHERE (? IS NULL OR employee_id=?) AND (? IS NULL OR task_id=?) ORDER BY created_at DESC`)
      .all(employee, employee, task, task).map((row) => this.#toSessionSwitchIntent(row));
  }

  recordAgentSessionGovernanceEvent({ taskId, sessionId, requestId, eventType, eventSeq }) {
    const task = requiredText(taskId, 'task-id', 120);
    const session = requiredText(sessionId, 'session-id', 120);
    const request = requiredText(requestId, 'request-id', 120);
    if (eventType !== 'compaction/start' || !Number.isSafeInteger(eventSeq) || eventSeq < 0) throw new Error('session-governance-event-invalid');
    return this.transaction(() => {
      const handoff = this.getHandoff(task);
      const existing = this.db.prepare(`SELECT * FROM workbench_agent_session_governance_events
        WHERE session_id=? AND event_type=? AND event_seq=?`).get(session, eventType, eventSeq);
      if (existing) return { ...this.#toSessionGovernanceEvent(existing), created: false };
      const binding = handoff && this.db.prepare('SELECT session_id FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?')
        .get(handoff.agentId, task);
      if (!handoff || !['starting', 'running', 'interrupted'].includes(handoff.execution.status)
        || handoff.execution.sessionId !== session || handoff.execution.requestId !== request
        || binding?.session_id !== session) throw new Error('session-governance-event-binding-invalid');
      const checkpoint = this.db.prepare('SELECT version,checkpoint_json FROM workbench_context_governance WHERE handoff_id=?').get(task);
      const current = checkpoint?.checkpoint_json ? JSON.parse(checkpoint.checkpoint_json) : null;
      const summary = current ? { stage: current.stage, progress: current.progress, blockers: current.blockers,
        nextStep: current.nextStep, evidenceRefs: current.evidenceRefs } : null;
      const summaryDigest = summary ? createHash('sha256').update(JSON.stringify(summary), 'utf8').digest('hex') : null;
      const evidenceRef = `dsh-session:${session}:compaction/start:${eventSeq}`;
      const now = new Date().toISOString();
      const eventId = `session-governance-${randomUUID()}`;
      this.db.prepare(`INSERT INTO workbench_agent_session_governance_events
        (event_id,employee_id,task_id,session_id,request_id,event_type,event_seq,status,checkpoint_version,summary_digest,evidence_ref,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'required',?,?,?,?,?)`).run(eventId, handoff.agentId, task, session, request, eventType, eventSeq,
        checkpoint?.version ?? null, summaryDigest, evidenceRef, now, now);
      this.db.prepare(`UPDATE workbench_agent_session_switch_intents SET status='requested',blocked_reason='',resume_packet_json=NULL,updated_at=?
        WHERE employee_id=? AND task_id=? AND from_session_id=? AND status='ready'`).run(now, handoff.agentId, task, session);
      return { ...this.getAgentSessionGovernanceEvent(eventId), created: true };
    });
  }

  #toSessionGovernanceEvent(row) {
    return { eventId: row.event_id, employeeId: row.employee_id, taskId: row.task_id, handoffId: row.task_id,
      sessionId: row.session_id, requestId: row.request_id, eventType: row.event_type, eventSeq: row.event_seq,
      status: row.status, checkpointVersion: row.checkpoint_version ?? null, summaryDigest: row.summary_digest ?? null,
      evidenceRef: row.evidence_ref, assessmentId: row.assessment_id ?? null, occurredAt: row.created_at };
  }

  getAgentSessionGovernanceEvent(eventId) {
    const row = this.db.prepare('SELECT * FROM workbench_agent_session_governance_events WHERE event_id=?')
      .get(requiredText(eventId, 'event-id', 120));
    return row ? this.#toSessionGovernanceEvent(row) : null;
  }

  listSessionGovernanceEvents({ status = 'required', limit = 100, projectName = null } = {}) {
    if (!['required', 'resolved', 'blocked', 'all'].includes(status) || !Number.isInteger(limit) || limit < 1 || limit > 500
      || (projectName !== null && (typeof projectName !== 'string' || !projectName.trim()))) {
      throw new Error('session-governance-queue-query-invalid');
    }
    const rows = projectName === null
      ? this.db.prepare(`SELECT * FROM workbench_agent_session_governance_events
        WHERE (?='all' OR status=?) ORDER BY created_at,event_seq LIMIT ?`).all(status, status, limit)
      : this.db.prepare(`SELECT e.* FROM workbench_agent_session_governance_events e
        JOIN workbench_handoffs h ON h.id=e.task_id JOIN workbench_cards c ON c.id=h.card_id
        WHERE (?='all' OR e.status=?) AND c.project_name=? ORDER BY e.created_at,e.event_seq LIMIT ?`)
        .all(status, status, projectName, limit);
    return rows.map((row) => this.#toSessionGovernanceEvent(row));
  }

  getAgentSessionGovernanceEvents({ employeeId, taskId, sessionId, status = 'required' } = {}) {
    const employee = employeeId === undefined ? null : requiredText(employeeId, 'employee-id', 120);
    const task = taskId === undefined ? null : requiredText(taskId, 'task-id', 120);
    const session = sessionId === undefined ? null : requiredText(sessionId, 'session-id', 120);
    if (employee === null && task === null && session === null) throw new Error('session-governance-event-query-scope-required');
    if (!['required', 'resolved', 'blocked', 'all'].includes(status)) throw new Error('session-governance-queue-query-invalid');
    return this.db.prepare(`SELECT * FROM workbench_agent_session_governance_events
      WHERE (? IS NULL OR employee_id=?) AND (? IS NULL OR task_id=?) AND (? IS NULL OR session_id=?)
        AND (?='all' OR status=?) ORDER BY created_at,event_seq`)
      .all(employee, employee, task, task, session, session, status, status).map((row) => this.#toSessionGovernanceEvent(row));
  }

  hasRequiredSessionGovernanceEvent(sessionId) {
    const session = requiredText(sessionId, 'session-id', 120);
    return Boolean(this.db.prepare("SELECT 1 FROM workbench_agent_session_governance_events WHERE session_id=? AND status='required' LIMIT 1").get(session));
  }

  acknowledgeSessionGovernanceEvent({ eventId, expectedStatus = 'required', assessmentId }) {
    const id = requiredText(eventId, 'event-id', 120);
    const assessment = requiredText(assessmentId, 'assessment-id', 200);
    if (expectedStatus !== 'required') throw new Error('session-governance-event-status-invalid');
    const changed = this.db.prepare(`UPDATE workbench_agent_session_governance_events
      SET status='resolved',assessment_id=?,updated_at=? WHERE event_id=? AND status=?`)
      .run(assessment, new Date().toISOString(), id, expectedStatus);
    if (Number(changed.changes) !== 1) throw new Error('session-governance-event-cas-conflict');
    return this.getAgentSessionGovernanceEvent(id);
  }

  updateAgentSessionSwitchRequest(intentId, { status, blockedReason = '', resumePacket = null, expectedResumeDigest = null }) {
    if (!['requested', 'ready', 'blocked', 'completed'].includes(status)) throw new Error('agent-session-switch-status-invalid');
    const id = requiredText(intentId, 'intent-id', 120);
    return this.transaction(() => {
      const now = new Date().toISOString();
      const changed = this.db.prepare(`UPDATE workbench_agent_session_switch_intents SET status=?,blocked_reason=?,resume_packet_json=?,updated_at=?
        WHERE intent_id=? AND status IN ('requested','ready','blocked','draining')
          AND (? IS NULL OR (status='ready' AND json_extract(resume_packet_json,'$.summaryDigest')=?))`)
        .run(status, String(blockedReason).slice(0, 500), resumePacket === null ? null : JSON.stringify(resumePacket),
          now, id, expectedResumeDigest, expectedResumeDigest);
      if (Number(changed.changes) !== 1) throw new Error('agent-session-switch-transition-conflict');
      return this.getAgentSessionSwitchRequest(id);
    });
  }

  rotateAgentSessionExecution({ intentId = null, continuationReceiptId = null, expectedSessionId, expectedRequestId, sessionId, requestId, liveUpdateOperationId = null }) {
    const id = intentId === null ? null : requiredText(intentId, 'intent-id', 120);
    const continuationReceipt = continuationReceiptId === null ? null : requiredText(continuationReceiptId, 'continuation-receipt-id', 120);
    const nextSession = requiredText(sessionId, 'session-id', 120);
    const nextRequest = requiredText(requestId, 'request-id', 120);
    if (nextSession === expectedSessionId || nextRequest === expectedRequestId) throw new Error('agent-session-rotation-target-reuse');
    return this.transaction(() => {
      const continuation = continuationReceipt === null ? null : this.db.prepare('SELECT * FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(continuationReceipt);
      this.assertNotReservedReviewReworkHandoff(continuation?.handoff_id);
      const continuationHandoff = continuation ? this.getHandoff(continuation.handoff_id) : null;
      const continuationGrant = continuation ? this.getNativeTextAuthorization(continuation.handoff_id) : null;
      const continuationAuthorization = continuation ? JSON.parse(continuation.authorization_json) : null;
      const managedSessionRotation = continuationAuthorization?.managedSessionRotation ?? null;
      const hasControlledOccurrences = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get());
      const controlledOccurrence = continuation && hasControlledOccurrences
        ? this.db.prepare(`SELECT * FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(continuation.handoff_id) : null;
      const controlledRecovery = continuation ? JSON.parse(continuation.authorization_json).controlledRecovery ?? null : null;
      const controlledParent = controlledRecovery && this.db.prepare(`SELECT * FROM workbench_ceo_controlled_grants WHERE grant_id=?`)
        .get(controlledRecovery.grantId);
      const controlledScope = controlledParent ? JSON.parse(controlledParent.data_scope_json) : null;
      const controlledValid = !controlledOccurrence && !controlledRecovery || (controlledRecovery && controlledOccurrence
        && controlledOccurrence.occurrence_id === controlledRecovery.occurrenceId
        && controlledOccurrence.grant_id === controlledRecovery.grantId
        && controlledOccurrence.project_name === controlledRecovery.projectName
        && controlledOccurrence.schedule_id === controlledRecovery.scheduleId
        && controlledOccurrence.scheduled_at === controlledRecovery.scheduledAt
        && controlledOccurrence.native_authorization_id === controlledRecovery.nativeAuthorizationId
        && controlledOccurrence.status === 'queued' && controlledOccurrence.continuation_receipt_id === continuationReceipt
        && controlledParent && !controlledParent.revoked_at && Date.now() < controlledParent.expires_at
        && controlledParent.model_requests === controlledRecovery.modelRequests
        && controlledParent.max_model_requests === controlledRecovery.maxModelRequests
        && controlledParent.expires_at === controlledRecovery.expiresAt
        && controlledParent.data_scope_digest === controlledRecovery.dataScopeDigest
        && controlledParent.model_selection_json === JSON.stringify(controlledRecovery.modelSelection)
        && controlledParent.model_requests < controlledParent.max_model_requests
        && controlledParent.model_requests + continuationGrant?.maxModelRequests <= controlledParent.max_model_requests
        && continuationGrant?.authorizationId === controlledRecovery.nativeAuthorizationId
        && continuationGrant.expiresAt <= controlledParent.expires_at
        && continuationGrant.provider === controlledParent.provider_id && continuationGrant.model === controlledParent.model_id
        && continuationGrant.allowArchiveExcerpts === (controlledScope?.allowArchiveExcerpts === true)
        && (!continuationGrant.allowArchiveExcerpts || continuationGrant.archiveScopeDigest === controlledScope?.archiveScopeDigest));
      if (continuationReceipt !== null && (!continuation || continuation.status !== 'launch_claimed'
        || continuation.from_session_id !== expectedSessionId || continuation.from_request_id !== expectedRequestId
        || continuationHandoff?.execution.status !== 'interrupted' || continuationHandoff.execution.result !== null
        || continuationHandoff.execution.sessionId !== expectedSessionId || continuationHandoff.execution.requestId !== expectedRequestId
        || continuationHandoff.agentId !== continuation.employee_id
        || continuationGrant?.authorizationId !== continuation.authorization_id || continuationGrant.revokedAt
        || Date.now() >= continuationGrant.expiresAt || continuationGrant.modelRequests >= continuationGrant.maxModelRequests
        || !controlledValid)) {
        throw new Error('continuation-rotation-receipt-invalid');
      }
      if (managedSessionRotation) {
        const assignment = this.db.prepare('SELECT * FROM workbench_managed_session_reuse_assignments WHERE assignment_id=?')
          .get(managedSessionRotation.assignmentId);
        const choice = this.getManagedSessionExecutionChoice(continuation.handoff_id);
        const history = this.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?')
          .get(managedSessionRotation.previousGrantId);
        const previousChoice = managedSessionRotation.previousChoice;
        const choiceDigest = previousChoice && createHash('sha256').update(JSON.stringify([previousChoice.handoffId,
          previousChoice.employeeId,previousChoice.mode,previousChoice.choiceSource ?? null,previousChoice.assignmentId,
          previousChoice.nativeAuthorizationId,previousChoice.chosenAt]), 'utf8').digest('hex');
        if (managedSessionRotation.sessionMode !== 'governed-new-session'
          || managedSessionRotation.handoffId !== continuation.handoff_id || managedSessionRotation.employeeId !== continuation.employee_id
          || managedSessionRotation.sessionId !== expectedSessionId || managedSessionRotation.sourceRequestId !== expectedRequestId
          || managedSessionRotation.assignmentId !== assignment?.assignment_id || assignment?.status !== 'unknown'
          || assignment.target_handoff_id !== continuation.handoff_id || assignment.target_employee_id !== continuation.employee_id
          || assignment.source_session_id !== expectedSessionId || assignment.source_task_id !== managedSessionRotation.sourceTaskId
          || assignment.grant_id !== managedSessionRotation.previousGrantId
          || assignment.target_native_authorization_id !== managedSessionRotation.previousNativeAuthorizationId
          || !history || history.revoked_at || history.history_boundary_json !== assignment.history_boundary_json
          || createHash('sha256').update(JSON.stringify(JSON.parse(history?.history_boundary_json ?? 'null')), 'utf8').digest('hex') !== managedSessionRotation.oldHistoryBoundaryDigest
          || createHash('sha256').update(JSON.stringify(JSON.parse(history?.lineage_json ?? 'null')), 'utf8').digest('hex') !== managedSessionRotation.lineageDigest
          || history?.source_project_name !== managedSessionRotation.sourceProjectName
          || JSON.stringify(JSON.parse(history?.source_route_json ?? 'null')) !== JSON.stringify(managedSessionRotation.sourceRoute)
          || !managedRecoveryChoiceMatches(choice, previousChoice) || previousChoice?.mode !== 'reuse'
          || previousChoice.assignmentId !== assignment.assignment_id
          || previousChoice.nativeAuthorizationId !== managedSessionRotation.previousNativeAuthorizationId
          || choiceDigest !== managedSessionRotation.choiceDigest
          || history.source_session_id !== expectedSessionId || history.source_task_id !== managedSessionRotation.sourceTaskId
          || history.target_handoff_id !== continuation.handoff_id
          || history.target_native_authorization_id !== managedSessionRotation.previousNativeAuthorizationId
          || continuationGrant?.authorizationId !== managedSessionRotation.authorizationId
          || continuation.authorization_id !== managedSessionRotation.authorizationId
          || managedSessionRotation.authorizationId === managedSessionRotation.previousNativeAuthorizationId
          || continuation.packet_version !== managedSessionRotation.packetVersion
          || continuation.checkpoint_version !== managedSessionRotation.checkpointVersion
          || continuation.summary_digest !== managedSessionRotation.summaryDigest
          || continuation.source_evidence_digest !== managedSessionRotation.sourceEvidenceDigest
          || continuation.terminal_seq !== managedSessionRotation.terminalSeq
          || continuation.snapshot_cursor !== managedSessionRotation.snapshotCursor) {
          throw new Error('managed-session-governed-rotation-proof-stale');
        }
      }
      let intent = id ? this.db.prepare('SELECT * FROM workbench_agent_session_switch_intents WHERE intent_id=?').get(id) : null;
      if (!intent && continuationReceipt) {
        const packet = JSON.parse(continuation.packet_json);
        const createdAt = new Date().toISOString();
        const generatedIntentId = `session-switch-${randomUUID()}`;
        this.db.prepare(`INSERT INTO workbench_agent_session_switch_intents
          (intent_id,employee_id,task_id,expected_binding_version,from_session_id,reason,status,blocked_reason,resume_packet_json,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'ready','',?,?,?)`).run(generatedIntentId, continuation.employee_id, continuation.handoff_id,
          continuation.binding_version, continuation.from_session_id, 'Owner-approved cold continuation using reviewed checkpoint', JSON.stringify(packet), createdAt, createdAt);
        intent = this.db.prepare('SELECT * FROM workbench_agent_session_switch_intents WHERE intent_id=?').get(generatedIntentId);
      }
      const handoff = this.getHandoff(intent?.task_id);
      this.assertNotReservedReviewReworkHandoff(intent?.task_id);
      const binding = intent ? this.db.prepare('SELECT session_id,binding_version FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?').get(intent.employee_id, intent.task_id) : null;
      if (!intent || intent.status !== 'ready' || intent.from_session_id !== expectedSessionId
        || intent.expected_binding_version !== binding?.binding_version || binding?.session_id !== expectedSessionId
        || !handoff || handoff.agentId !== intent.employee_id || !['running', 'interrupted'].includes(handoff.execution.status)
        || handoff.execution.sessionId !== expectedSessionId || handoff.execution.requestId !== expectedRequestId
        || !intent.resume_packet_json) throw new Error('agent-session-rotation-conflict');
      const queued = this.db.prepare('SELECT pause_reason AS pauseReason FROM workbench_execution_queue WHERE handoff_id=?').get(handoff.id);
      const heldForLiveUpdate = isHeldLiveRotation(queued?.pauseReason);
      if (liveUpdateOperationId && (!heldForLiveUpdate || queued.pauseReason !== liveRotationMarker(liveUpdateOperationId))
        || heldForLiveUpdate && !liveUpdateOperationId && !continuationReceipt) throw new Error('live-update-rotation-hold-changed');
      if (liveUpdateOperationId) this.db.prepare("UPDATE workbench_execution_queue SET pause_reason=NULL WHERE handoff_id=?").run(handoff.id);
      const packet = JSON.parse(intent.resume_packet_json);
      if (continuation && JSON.stringify(packet) !== continuation.packet_json) throw new Error('continuation-governance-packet-mismatch');
      if (packet.status !== 'ready' || packet.handoffId !== intent.task_id
        || packet.executionBinding?.status !== handoff.execution.status
        || packet.executionBinding?.sessionId !== expectedSessionId || packet.executionBinding?.requestId !== expectedRequestId) {
        throw new Error('agent-session-resume-packet-binding-invalid');
      }
      const checkpointRow = this.db.prepare('SELECT version FROM workbench_context_governance WHERE handoff_id=?').get(intent.task_id);
      const storedPacket = this.db.prepare('SELECT checkpoint_version,packet_json FROM workbench_context_rotation_packets WHERE handoff_id=? AND packet_version=?')
        .get(intent.task_id, packet.packetVersion);
      if (!checkpointRow || checkpointRow.version !== packet.checkpointVersion
        || !storedPacket || storedPacket.checkpoint_version !== packet.checkpointVersion
        || JSON.parse(storedPacket.packet_json).summaryDigest !== packet.summaryDigest) throw new Error('agent-session-resume-packet-stale');
      const pressureEvents = this.db.prepare(`SELECT checkpoint_version,status,assessment_id FROM workbench_agent_session_governance_events
        WHERE employee_id=? AND task_id=? AND session_id=?`)
        .all(intent.employee_id, intent.task_id, expectedSessionId);
      if (pressureEvents.some((event) => event.status !== 'resolved' || packet.checkpointVersion <= (event.checkpoint_version ?? 0)
        || typeof event.assessment_id !== 'string' || !event.assessment_id)) throw new Error('agent-session-governance-checkpoint-stale');
      const ownTaskChoice = this.getManagedSessionExecutionChoice(intent.task_id);
      const ownTaskReuse = ownTaskChoice?.choiceSource === 'agent' && ownTaskChoice.mode === 'reuse'
        && ownTaskChoice.assignmentId ? this.getManagedSessionReuseForHandoff(intent.task_id) : null;
      const expectsManagedReuseSwitch = ownTaskChoice?.choiceSource === 'agent' && ownTaskChoice.mode === 'reuse'
        && ownTaskChoice.assignmentId && ownTaskReuse?.sourceSessionId !== expectedSessionId;
      const switchToManagedReuse = Boolean(expectsManagedReuseSwitch && ownTaskReuse?.assignmentId === ownTaskChoice.assignmentId
        && ownTaskReuse.sourceSessionId === nextSession && ownTaskReuse.status === 'reserved');
      if (expectsManagedReuseSwitch && !switchToManagedReuse) throw new Error('managed-session-agent-switch-reuse-stale');
      const movingOffManagedReuse = Boolean(!switchToManagedReuse && ownTaskChoice?.choiceSource === 'agent'
        && ownTaskChoice.mode === 'reuse' && ownTaskChoice.assignmentId === ownTaskReuse?.assignmentId
        && ownTaskReuse.sourceSessionId === expectedSessionId && ownTaskReuse.targetHandoffId === intent.task_id
        && ownTaskReuse.status === 'running' && handoff.execution.status === 'running');
      if (switchToManagedReuse) {
        const history = this.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(ownTaskReuse.grantId);
        const targetNative = this.getNativeTextAuthorization(intent.task_id);
        const source = this.db.prepare('SELECT employee_id,task_id FROM workbench_agent_session_records WHERE session_id=?')
          .get(nextSession);
        const currentNative = targetNative && this.db.prepare(`SELECT provider_id AS provider,model_id AS model,model_selection_json AS modelSelection
          FROM workbench_native_text_authorizations WHERE handoff_id=? ORDER BY issued_at DESC,rowid DESC LIMIT 1`).get(intent.task_id);
        const route = history && JSON.parse(history.source_route_json);
        if (!history || history.grant_id !== ownTaskReuse.grantId || history.revoked_at || history.expires_at <= Date.now()
          || history.target_handoff_id !== intent.task_id || history.target_employee_id !== intent.employee_id
          || history.source_session_id !== nextSession || history.history_boundary_json !== JSON.stringify(ownTaskReuse.historyBoundary)
          || history.target_native_authorization_id !== targetNative?.authorizationId
          || ownTaskReuse.targetNativeAuthorizationId !== targetNative?.authorizationId
          || targetNative?.status !== 'active' || targetNative.revokedAt || targetNative.expiresAt <= Date.now()
          || targetNative.modelRequests >= targetNative.maxModelRequests || source?.employee_id !== intent.employee_id
          || source?.task_id !== ownTaskReuse.sourceTaskId || currentNative?.provider !== route?.provider
          || currentNative?.model !== route?.model || currentNative?.modelSelection !== JSON.stringify(route?.modelSelection)
          || ownTaskChoice.assignmentId !== ownTaskReuse.assignmentId) throw new Error('managed-session-agent-switch-reuse-stale');
      }
      const session = managedSessionRotation || movingOffManagedReuse
        ? this.db.prepare('SELECT * FROM workbench_agent_session_records WHERE session_id=? AND employee_id=?')
          .get(expectedSessionId, intent.employee_id)
        : this.db.prepare('SELECT * FROM workbench_agent_session_records WHERE session_id=? AND employee_id=? AND task_id=?')
          .get(expectedSessionId, intent.employee_id, intent.task_id);
      if (managedSessionRotation && session?.task_id !== managedSessionRotation.sourceTaskId) throw new Error('managed-session-governed-source-session-stale');
      if (movingOffManagedReuse && session?.task_id !== ownTaskReuse.sourceTaskId) throw new Error('managed-session-agent-reuse-origin-stale');
      if (!session) throw new Error('agent-session-history-missing');
      const continuationAuth = continuationReceipt ? JSON.parse(this.db.prepare('SELECT authorization_json FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
        .get(continuationReceipt)?.authorization_json ?? '{}') : null;
      const latestContinuationGrant = continuationReceipt ? this.getNativeTextAuthorization(intent.task_id) : null;
      if (continuationReceipt && (!latestContinuationGrant || latestContinuationGrant.authorizationId !== continuationAuth.authorizationId
        || latestContinuationGrant.revokedAt || Date.now() >= latestContinuationGrant.expiresAt
        || latestContinuationGrant.modelRequests >= latestContinuationGrant.maxModelRequests
        || latestContinuationGrant.modelRouteDigest !== continuationAuth.modelRouteDigest
        || latestContinuationGrant.archiveScopeDigest !== continuationAuth.archiveScopeDigest
        || latestContinuationGrant.allowArchiveExcerpts !== continuationAuth.allowArchiveExcerpts
        || latestContinuationGrant.maxModelRequests !== continuationAuth.maxModelRequests)) throw new Error('continuation-authorization-changed');
      const reselection = continuationAuth?.nativeReselection;
      if (reselection) {
        const selection = reselection.selection;
        const priorChoice = this.getManagedSessionExecutionChoice(intent.task_id);
        const workflowRecovery = continuationAuth.goalWorkflowRecovery;
        const fileScope = workflowRecovery ? this.getOfflineWorkflowFileScope(handoff) : this.getNativeFileContinuationScope(handoff);
        if (managedSessionRotation || switchToManagedReuse || movingOffManagedReuse
          || Boolean(fileScope) !== Boolean(latestContinuationGrant.allowDshFileTools)
          || fileScope && (reselection.sourceFileAuthorizationId !== fileScope.sourceAuthorizationId
            || !withinNativeFileContinuationScope(fileScope.settings, selection)
            || latestContinuationGrant.allowArchiveExcerpts && latestContinuationGrant.archiveScopeDigest !== fileScope.archiveScopeDigest)
          || workflowRecovery && (!fileScope?.workflow || !workflowRecovery.fileTools
            || selection.workspaceId !== fileScope.settings.workspaceId || selection.workspacePath !== fileScope.settings.workspacePath
            || selection.permissionPreset !== fileScope.settings.permissionPreset
            || JSON.stringify(selection.presetSpec) !== JSON.stringify(fileScope.settings.presetSpec))
          || priorChoice?.mode !== 'new' || priorChoice.choiceSource !== 'owner' || !priorChoice.nativeSessionSettings
          || selection?.nativeAuthorizationId !== latestContinuationGrant.authorizationId
          || JSON.stringify(priorChoice.nativeSessionSettings) !== JSON.stringify(reselection.sourceSelection)
          || priorChoice.chosenAt !== reselection.sourceChosenAt) {
          throw new Error('continuation-native-session-settings-changed');
        }
      }
      const targetModelSelection = managedSessionRotation ? latestContinuationGrant.modelSelection
        : switchToManagedReuse || movingOffManagedReuse ? this.getNativeTextAuthorization(intent.task_id).modelSelection : JSON.parse(session.model_selection_json);
      const nextScopeDigest = managedSessionRotation || switchToManagedReuse || movingOffManagedReuse ? createHash('sha256').update(JSON.stringify({ handoffId: handoff.id,
        agentId: handoff.agentId, snapshot: handoff.snapshot, modelSelection: targetModelSelection }), 'utf8').digest('hex') : session.scope_digest;
      const nextScope = { employeeId: intent.employee_id, taskId: intent.task_id, handoffId: intent.task_id,
        sessionId: nextSession, stage: 'active', scopeDigest: nextScopeDigest, modelSelection: targetModelSelection };
      const now = new Date().toISOString();
      if (!switchToManagedReuse) this.db.prepare(`INSERT INTO workbench_agent_session_records
        (session_id,employee_id,task_id,handoff_id,stage,scope_digest,model_selection_json,created_at,last_used_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(nextScope.sessionId, nextScope.employeeId, nextScope.taskId, nextScope.handoffId,
        nextScope.stage, nextScope.scopeDigest, JSON.stringify(nextScope.modelSelection), now, now);
      this.db.prepare("UPDATE workbench_agent_session_records SET stage='idle',last_used_at=? WHERE session_id=? AND stage='active'")
        .run(now, expectedSessionId);
      const changedBinding = this.db.prepare(`UPDATE workbench_agent_session_bindings SET session_id=?,binding_version=binding_version+1,updated_at=?
        WHERE employee_id=? AND task_id=? AND session_id=? AND binding_version=?`)
        .run(nextSession, now, intent.employee_id, intent.task_id, expectedSessionId, intent.expected_binding_version);
      if (Number(changedBinding.changes) !== 1) throw new Error('agent-session-binding-conflict');
      if (switchToManagedReuse) {
        const activated = this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='starting',updated_at=?
          WHERE assignment_id=? AND status='reserved'`).run(now, ownTaskReuse.assignmentId);
        if (Number(activated.changes) !== 1) throw new Error('managed-session-agent-switch-reuse-cas-conflict');
        this.db.prepare("UPDATE workbench_agent_session_records SET stage='active',last_used_at=?,terminal_at=NULL WHERE session_id=? AND employee_id=?")
          .run(now, nextSession, intent.employee_id);
      }
      if (movingOffManagedReuse) {
        const ended = this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='completed',updated_at=?
          WHERE assignment_id=? AND target_handoff_id=? AND source_session_id=? AND status='running'`)
          .run(now, ownTaskReuse.assignmentId, intent.task_id, expectedSessionId);
        if (Number(ended.changes) !== 1) throw new Error('managed-session-agent-reuse-end-conflict');
      }
      const changedHandoff = this.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=?,
        execution_source_id=NULL,execution_error=NULL,execution_diagnostic_json=NULL,execution_result_json=NULL,
        execution_started_at=?,execution_completed_at=NULL,execution_host_json=?,execution_prompt_intent_at=NULL,execution_prompt_intent_authorization_id=NULL,
        execution_prompt_intent_session_id=NULL,execution_prompt_intent_request_id=NULL
        WHERE id=? AND execution_status IN ('running','interrupted') AND execution_session_id=? AND execution_request_id=?`)
        .run(nextSession, nextRequest, now, JSON.stringify(captureTaskExecutionHost(nextRequest)), intent.task_id, expectedSessionId, expectedRequestId);
      if (Number(changedHandoff.changes) !== 1) throw new Error('agent-session-handoff-binding-conflict');
      if (continuationAuth?.goalWorkflowRecovery?.fileTools) {
        const recovery = continuationAuth.goalWorkflowRecovery;
        const stage = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(recovery.taskRequestId);
        const parent = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(recovery.grantId);
        if (!reselection || stage?.status !== 'queued' || stage.role !== 'executor'
          || stage.root_handoff_id !== recovery.rootHandoffId || stage.grant_id !== recovery.grantId
          || stage.step_id !== recovery.stepId || stage.attempt !== recovery.attempt || stage.handoff_id !== intent.task_id
          || stage.session_id !== expectedSessionId || recovery.sessionId !== expectedSessionId || recovery.sourceRequestId !== expectedRequestId
          || recovery.authorizationId !== latestContinuationGrant?.authorizationId
          || parent?.plan_digest !== recovery.planDigest || parent.expires_at !== recovery.parentExpiresAt
          || parent.model_requests !== recovery.parentModelRequests || parent.max_model_requests !== recovery.parentMaxModelRequests
          || parent.dispatches !== recovery.parentDispatches || parent.max_dispatches !== recovery.parentMaxDispatches
          || createHash('sha256').update(parent.policy_json, 'utf8').digest('hex') !== recovery.policyDigest
          || !this.getWorkflowFileRecoverySelection(intent.task_id, recovery, latestContinuationGrant.authorizationId)
          || !this.isGoalWorkflowContinuationTaskValid(stage, handoff, latestContinuationGrant)) {
          throw new Error('goal-workflow-continuation-recovery-binding-stale');
        }
        this.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET session_id=? WHERE request_id=?`)
          .run(nextSession, stage.request_id);
      }
      if (continuationReceipt) {
        const claimedQueue = this.db.prepare(`UPDATE workbench_execution_queue SET state='claimed',pause_reason=NULL
          WHERE handoff_id=? AND state IN ('done','claimed')`).run(intent.task_id);
        if (Number(claimedQueue.changes) !== 1) throw new Error('continuation-queue-claim-conflict');
      }
      this.db.prepare("UPDATE workbench_agent_session_switch_intents SET status='draining',target_session_id=?,target_request_id=?,updated_at=? WHERE intent_id=? AND status='ready'")
        .run(nextSession, nextRequest, now, intent.intent_id);
      if (continuationReceipt) {
        const receiptRow = this.db.prepare('SELECT status,handoff_id,from_session_id,from_request_id FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
          .get(continuationReceipt);
        if (!receiptRow || receiptRow.status !== 'launch_claimed' || receiptRow.handoff_id !== intent.task_id
          || receiptRow.from_session_id !== expectedSessionId || receiptRow.from_request_id !== expectedRequestId) {
          throw new Error('continuation-receipt-binding-invalid');
        }
      const changedReceipt = this.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='bound',target_session_id=?,target_request_id=?,updated_at=?
          WHERE receipt_id=? AND status='launch_claimed'`).run(nextSession, nextRequest, now, continuationReceipt);
        if (Number(changedReceipt.changes) !== 1) throw new Error('continuation-receipt-bind-conflict');
      }
      if (managedSessionRotation) {
        const revoked = this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='revoked',updated_at=?
          WHERE assignment_id=? AND target_handoff_id=? AND source_session_id=? AND grant_id=?
            AND target_native_authorization_id=? AND status='unknown'`)
          .run(now, managedSessionRotation.assignmentId, intent.task_id, expectedSessionId,
            managedSessionRotation.previousGrantId, managedSessionRotation.previousNativeAuthorizationId);
        if (Number(revoked.changes) !== 1) throw new Error('managed-session-governed-revoke-raced');
        const previousChoice = managedSessionRotation.previousChoice;
        const changedChoice = this.db.prepare(`UPDATE workbench_managed_session_execution_choices
          SET mode='new',assignment_id=NULL,native_authorization_id=?,choice_source='owner',chosen_at=?
          WHERE handoff_id=? AND employee_id=? AND mode='reuse' AND assignment_id=? AND native_authorization_id=?
            AND choice_source IS ? AND chosen_at=?`)
          .run(latestContinuationGrant.authorizationId, managedSessionRotation.ownerDecisionAt, intent.task_id, handoff.agentId,
            previousChoice.assignmentId, previousChoice.nativeAuthorizationId, previousChoice.choiceSource, previousChoice.chosenAt);
        if (Number(changedChoice.changes) !== 1) throw new Error('managed-session-governed-choice-raced');
      }
      if (reselection) {
        this.db.prepare(`UPDATE workbench_managed_session_execution_choices
          SET native_authorization_id=?,native_session_settings_json=?,chosen_at=? WHERE handoff_id=?`)
          .run(latestContinuationGrant.authorizationId, JSON.stringify(reselection.selection), now, intent.task_id);
      }
      const currentChoice = this.getManagedSessionExecutionChoice(intent.task_id);
      if (switchToManagedReuse) {
        const grant = this.getNativeTextAuthorization(intent.task_id);
        const context = { handoffId: intent.task_id, phase: 'create', requestId: nextRequest, sessionId: nextSession };
        const employee = this.getEnabledAgentProfile(intent.employee_id);
        const proof = { mode: 'native-text-proof', authorizationId: grant.authorizationId, handoffId: intent.task_id,
          employeeId: intent.employee_id, snapshotDigest: createHash('sha256').update(JSON.stringify(this.getHandoff(intent.task_id).snapshot), 'utf8').digest('hex'),
          instructionsDigest: createHash('sha256').update(employee.instructions ?? '', 'utf8').digest('hex'),
          modelSelection: grant.modelSelection, provider: grant.provider, model: grant.model,
          archiveScopeDigest: grant.archiveScopeDigest, allowArchiveExcerpts: grant.allowArchiveExcerpts,
          ...(grant.allowDshFileTools ? { allowDshFileTools: true } : {}),
          maxModelRequests: grant.maxModelRequests, expiresAt: grant.expiresAt,
          ...this.managedSessionChoiceExecutionProof(this.getHandoff(intent.task_id), grant, context) };
        const rebound = this.db.prepare("UPDATE workbench_execution_queue SET scope_binding_sha256=? WHERE handoff_id=? AND state='claimed'")
          .run(executionScopeBindingDigest(proof), intent.task_id);
        if (Number(rebound.changes) !== 1) throw new Error('managed-session-agent-switch-queue-rebind-conflict');
        this.assertExecutionIsolation(context);
      } else if (managedSessionRotation || movingOffManagedReuse || (continuationReceipt && currentChoice?.mode === 'new')) {
        const executionGrant = movingOffManagedReuse ? this.getNativeTextAuthorization(intent.task_id) : latestContinuationGrant;
        const context = { handoffId: intent.task_id, phase: 'create', requestId: nextRequest, sessionId: nextSession };
        const proof = { mode: 'native-text-proof', authorizationId: executionGrant.authorizationId, handoffId: intent.task_id,
          employeeId: handoff.agentId, snapshotDigest: createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex'),
          instructionsDigest: executionGrant.instructionsDigest, modelSelection: executionGrant.modelSelection,
          provider: executionGrant.provider, model: executionGrant.model,
          archiveScopeDigest: executionGrant.archiveScopeDigest, allowArchiveExcerpts: executionGrant.allowArchiveExcerpts,
          ...(executionGrant.allowDshFileTools ? { allowDshFileTools: true } : {}),
          maxModelRequests: executionGrant.maxModelRequests, expiresAt: executionGrant.expiresAt,
          ...this.managedSessionChoiceExecutionProof(this.getHandoff(intent.task_id), executionGrant, context) };
        const bindingDigest = executionScopeBindingDigest(proof);
        const rebound = this.db.prepare(`UPDATE workbench_execution_queue SET scope_binding_sha256=? WHERE handoff_id=? AND state='claimed'`)
          .run(bindingDigest, intent.task_id);
        if (Number(rebound.changes) !== 1) throw new Error('managed-session-governed-queue-rebind-raced');
        this.assertExecutionIsolation(context);
      }
      return this.getHandoff(intent.task_id);
    });
  }

  getMaxExecutionConcurrency() {
    const row = this.db.prepare('SELECT max_concurrent FROM workbench_execution_settings WHERE singleton=1').get();
    if (!row || !Number.isSafeInteger(row.max_concurrent) || row.max_concurrent < 1) throw new Error('execution-settings-invalid');
    return row.max_concurrent;
  }

  getExecutionSettings() {
    return { maxConcurrent: this.getMaxExecutionConcurrency(), ...this.executionSlotCounts() };
  }

  executionSlotCounts() {
    const counts = this.db.prepare(`SELECT
      sum(CASE WHEN h.execution_status IN ('starting','running','interrupted')
        AND (h.execution_status!='interrupted' OR p.status IS NOT 'parked'
          OR p.session_id IS NOT h.execution_session_id OR p.request_id IS NOT h.execution_request_id
          OR h.execution_source_id IS NOT NULL) THEN 1 ELSE 0 END) AS active_count,
      sum(CASE WHEN h.execution_status='interrupted' AND p.status='parked'
        AND p.session_id=h.execution_session_id AND p.request_id=h.execution_request_id
        AND h.execution_source_id IS NULL THEN 1 ELSE 0 END) AS parked_count
      FROM workbench_handoffs h LEFT JOIN workbench_execution_slot_parks p ON p.handoff_id=h.id`).get();
    return { activeCount: Number(counts.active_count ?? 0), parkedCount: Number(counts.parked_count ?? 0) };
  }

  getExecutionSlotPark(handoffId) {
    const row = this.db.prepare('SELECT * FROM workbench_execution_slot_parks WHERE handoff_id=?').get(handoffId);
    if (!row) return null;
    const handoff = this.db.prepare('SELECT execution_status,execution_session_id,execution_request_id,execution_source_id FROM workbench_handoffs WHERE id=?').get(handoffId);
    const trusted = handoff?.execution_status === 'interrupted' && row.session_id === handoff.execution_session_id
      && row.request_id === handoff.execution_request_id && handoff.execution_source_id === null;
    if (!trusted) return null;
    return { handoffId, sessionId: row.session_id, requestId: row.request_id,
      terminalSeq: Number(row.terminal_seq), terminalTurn: row.terminal_turn,
      status: row.status, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at };
  }

  parkExecutionSlotForLiveUpdate(input, operationId) {
    return this.transaction(() => {
      if (!operationId || readLiveRotationHold(path.dirname(this.databasePath)) !== operationId
        || !liveRotationGrant(this, this.getHandoff(input.handoffId))) throw new Error('live-update-rotation-hold-changed');
      const park = this.parkExecutionSlot({ ...input, readySwitch: true });
      const marked = this.db.prepare(`UPDATE workbench_execution_queue SET pause_reason=?
        WHERE handoff_id=? AND state='claimed' AND pause_reason IS NULL`).run(liveRotationMarker(operationId), input.handoffId);
      if (Number(marked.changes) !== 1 || !inspectLiveRotation(this, input.handoffId, operationId)) {
        throw new Error('live-update-rotation-checkpoint-unavailable');
      }
      return park;
    });
  }

  parkExecutionSlot({ handoffId, sessionId, requestId, terminalSeq, terminalTurn, terminalReason, idleConfirmed,
    noOtherRequests, executionSourceId, switchIntentId = null, readySwitch = false }) {
    if (terminalReason !== 'completed' || idleConfirmed !== true || noOtherRequests !== true || executionSourceId !== null
      || !Number.isSafeInteger(terminalSeq) || terminalSeq < 0 || typeof terminalTurn !== 'string' || !terminalTurn) {
      throw new Error('execution-slot-park-evidence-invalid');
    }
    return this.transaction(() => {
      const handoff = this.db.prepare(`SELECT agent_id,execution_status,execution_session_id,execution_request_id,execution_source_id
        FROM workbench_handoffs WHERE id=?`).get(handoffId);
      if (!handoff || handoff.execution_status !== 'running' || handoff.execution_session_id !== sessionId
        || handoff.execution_request_id !== requestId || handoff.execution_source_id !== null) throw new Error('execution-slot-park-binding-conflict');
      const binding = this.db.prepare(`SELECT session_id,binding_version FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?`)
        .get(handoff.agent_id, handoffId);
      if (binding?.session_id !== sessionId) throw new Error('execution-slot-park-binding-conflict');
      const required = this.db.prepare(`SELECT 1 FROM workbench_agent_session_governance_events
        WHERE task_id=? AND session_id=? AND request_id=? AND status='required' AND event_seq<? LIMIT 1`)
        .get(handoffId, sessionId, requestId, terminalSeq);
      const intent = switchIntentId === null ? null : this.db.prepare(`SELECT expected_binding_version,status,from_session_id,target_session_id,target_request_id
        FROM workbench_agent_session_switch_intents WHERE intent_id=? AND task_id=? AND employee_id=?`)
        .get(switchIntentId, handoffId, handoff.agent_id);
      const validIntent = intent?.status === (readySwitch ? 'ready' : 'blocked') && intent.from_session_id === sessionId
        && intent.expected_binding_version === binding.binding_version
        && intent.target_session_id === null && intent.target_request_id === null;
      if (!required && !validIntent) throw new Error('execution-slot-park-governance-not-required');
      const existing = this.db.prepare('SELECT * FROM workbench_execution_slot_parks WHERE handoff_id=?').get(handoffId);
      if (existing) {
        if (existing.status === 'parked') {
          if (existing.session_id !== sessionId || existing.request_id !== requestId
            || Number(existing.terminal_seq) !== terminalSeq || existing.terminal_turn !== terminalTurn) throw new Error('execution-slot-park-conflict');
          this.db.prepare(`UPDATE workbench_handoffs SET execution_status='interrupted',
            execution_error='已确认回合结束并空闲；等待上下文治理评估',execution_completed_at=?
            WHERE id=? AND execution_status='running' AND execution_session_id=? AND execution_request_id=? AND execution_source_id IS NULL`)
            .run(existing.updated_at, handoffId, sessionId, requestId);
          return this.getExecutionSlotPark(handoffId);
        }
        if (existing.session_id === sessionId || existing.request_id === requestId) throw new Error('execution-slot-park-episode-reuse');
        const now = new Date().toISOString();
        const version = Number(existing.version) + 1;
        const changed = this.db.prepare(`UPDATE workbench_execution_slot_parks SET session_id=?,request_id=?,terminal_seq=?,terminal_turn=?,
          status='parked',version=?,created_at=?,updated_at=? WHERE handoff_id=? AND status='reclaimed' AND version=?`)
          .run(sessionId, requestId, terminalSeq, terminalTurn, version, now, now, handoffId, existing.version);
        if (Number(changed.changes) !== 1) throw new Error('execution-slot-park-conflict');
        this.db.prepare(`INSERT INTO workbench_execution_slot_park_history
          (handoff_id,version,session_id,request_id,terminal_seq,terminal_turn,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'parked',?,?)`).run(handoffId, version, sessionId, requestId, terminalSeq, terminalTurn, now, now);
        const interrupted = this.db.prepare(`UPDATE workbench_handoffs SET execution_status='interrupted',
          execution_error='已确认回合结束并空闲；等待上下文治理评估',execution_completed_at=?
          WHERE id=? AND execution_status='running' AND execution_session_id=? AND execution_request_id=? AND execution_source_id IS NULL`)
          .run(now, handoffId, sessionId, requestId);
        if (Number(interrupted.changes) !== 1) throw new Error('execution-slot-park-binding-conflict');
        return this.getExecutionSlotPark(handoffId);
      }
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO workbench_execution_slot_parks
        (handoff_id,session_id,request_id,terminal_seq,terminal_turn,status,version,created_at,updated_at)
        VALUES (?,?,?,?,?,'parked',1,?,?)`).run(handoffId, sessionId, requestId, terminalSeq, terminalTurn, now, now);
      this.db.prepare(`INSERT INTO workbench_execution_slot_park_history
        (handoff_id,version,session_id,request_id,terminal_seq,terminal_turn,status,created_at,updated_at)
        VALUES (?,?,?, ?,?,?,'parked',?,?)`).run(handoffId, 1, sessionId, requestId, terminalSeq, terminalTurn, now, now);
      const changed = this.db.prepare(`UPDATE workbench_handoffs SET execution_status='interrupted',
        execution_error='已确认回合结束并空闲；等待上下文治理评估',execution_completed_at=?
        WHERE id=? AND execution_status='running' AND execution_session_id=? AND execution_request_id=? AND execution_source_id IS NULL`)
        .run(now, handoffId, sessionId, requestId);
      if (Number(changed.changes) !== 1) throw new Error('execution-slot-park-binding-conflict');
      return this.getExecutionSlotPark(handoffId);
    });
  }

  reclaimParkedExecutionSlot({ handoffId, sessionId, requestId, expectedVersion }) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    return this.transaction(() => {
      const park = this.getExecutionSlotPark(handoffId);
      if (!park || park.status !== 'parked' || park.sessionId !== sessionId || park.requestId !== requestId
        || park.version !== expectedVersion) return { claimed: false, reason: 'park-receipt-changed' };
      const unresolved = this.db.prepare(`SELECT 1 FROM workbench_agent_session_governance_events
        WHERE task_id=? AND session_id=? AND status!='resolved' LIMIT 1`).get(handoffId, sessionId);
      if (unresolved) return { claimed: false, reason: 'session-governance-assessment-pending' };
      const { maxConcurrent, activeCount } = this.getExecutionSettings();
      if (activeCount >= maxConcurrent) return { claimed: false, reason: 'execution-slot-full' };
      const changed = this.db.prepare(`UPDATE workbench_execution_slot_parks SET status='reclaimed',version=version+1,updated_at=?
        WHERE handoff_id=? AND status='parked' AND session_id=? AND request_id=? AND version=?`)
        .run(new Date().toISOString(), handoffId, sessionId, requestId, expectedVersion);
      if (Number(changed.changes) !== 1) return { claimed: false, reason: 'park-receipt-changed' };
      const history = this.db.prepare(`UPDATE workbench_execution_slot_park_history SET status='reclaimed',updated_at=?
        WHERE handoff_id=? AND version=? AND session_id=? AND request_id=? AND status='parked'`)
        .run(new Date().toISOString(), handoffId, expectedVersion, sessionId, requestId);
      if (Number(history.changes) !== 1) throw new Error('execution-slot-park-history-conflict');
      return { claimed: true, park: this.getExecutionSlotPark(handoffId) };
    });
  }

  reserveOwnerTaskContinuation(input) {
    this.assertNotReservedReviewReworkHandoff(input?.handoffId);
    return this.transaction(() => {
      const receipt = this.db.prepare('SELECT * FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(input.receiptId);
      const handoff = this.getHandoff(input.handoffId);
      const receiptAuthorization = receipt ? JSON.parse(receipt.authorization_json) : null;
      const workflowRecovery = receiptAuthorization?.goalWorkflowRecovery ?? null;
      const binding = handoff && this.db.prepare('SELECT session_id,binding_version FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?')
        .get(input.employeeId, input.handoffId);
      const grant = this.getNativeTextAuthorization(input.handoffId);
      const matches = receipt && handoff && receipt.status === 'approved' && receipt.handoff_id === input.handoffId
        && receipt.employee_id === input.employeeId && receipt.from_session_id === input.fromSessionId
        && receipt.from_request_id === input.fromRequestId && receipt.binding_version === input.expectedBindingVersion
        && receipt.park_version === input.parkVersion && receipt.terminal_seq === input.terminalSeq
        && receipt.terminal_reason === input.terminalReason && receipt.terminal_turn_json === JSON.stringify(input.terminalTurn)
        && receipt.snapshot_cursor === input.snapshotCursor && receipt.source_evidence_digest === input.sourceEvidenceDigest
        && receipt.checkpoint_version === input.checkpointVersion && receipt.packet_version === input.packetVersion
        && receipt.summary_digest === input.summaryDigest && receipt.authorization_id === input.authorizationId
        && handoff.agentId === input.employeeId
        && (handoff.execution.status === 'interrupted' || workflowRecovery?.controlledWait && handoff.execution.status === 'failed')
        && handoff.execution.sessionId === input.fromSessionId && handoff.execution.requestId === input.fromRequestId
        && handoff.execution.result === null && this.getExecutionSourceId(input.handoffId, input.fromRequestId, input.fromSessionId) === null
        && binding?.session_id === input.fromSessionId && binding.binding_version === input.expectedBindingVersion
        && grant?.authorizationId === input.authorizationId && !grant.revokedAt && Date.now() < grant.expiresAt
        && grant.modelRouteDigest === input.modelRouteDigest && grant.archiveScopeDigest === input.archiveScopeDigest
        && grant.allowArchiveExcerpts === input.allowArchiveExcerpts && grant.maxModelRequests === input.maxModelRequests
        && grant.modelRequests < grant.maxModelRequests;
      if (!matches) return { reserved: false, reason: 'continuation-cas-conflict' };
      const hasControlledOccurrences = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get());
      const controlled = hasControlledOccurrences
        ? this.db.prepare(`SELECT * FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(input.handoffId) : null;
      const recovery = receiptAuthorization?.controlledRecovery ?? null;
      let workflowRecoveryTransition = null;
      if (controlled) {
        const parent = recovery && this.db.prepare(`SELECT * FROM workbench_ceo_controlled_grants WHERE grant_id=?`).get(recovery.grantId);
        const nativeScope = parent ? JSON.parse(parent.data_scope_json) : null;
        if (!recovery || controlled.occurrence_id !== recovery.occurrenceId || controlled.grant_id !== recovery.grantId
          || controlled.project_name !== recovery.projectName || controlled.schedule_id !== recovery.scheduleId
          || controlled.scheduled_at !== recovery.scheduledAt || controlled.handoff_id !== input.handoffId
          || controlled.native_authorization_id !== recovery.nativeAuthorizationId || controlled.status !== 'outcome_unknown'
          || controlled.continuation_receipt_id != null || !parent || parent.revoked_at || parent.expires_at <= Date.now()
          || parent.model_requests !== recovery.modelRequests || parent.max_model_requests !== recovery.maxModelRequests
          || parent.expires_at !== recovery.expiresAt || parent.data_scope_digest !== recovery.dataScopeDigest
          || parent.model_selection_json !== JSON.stringify(recovery.modelSelection)
          || parent.provider_id !== recovery.provider || parent.model_id !== recovery.model
          || parent.model_requests >= parent.max_model_requests || parent.project_name !== recovery.projectName
          || grant.authorizationId !== recovery.nativeAuthorizationId || grant.maxModelRequests > parent.max_model_requests - parent.model_requests
          || grant.expiresAt > parent.expires_at || grant.provider !== parent.provider_id || grant.model !== parent.model_id
          || grant.allowArchiveExcerpts !== (nativeScope?.allowArchiveExcerpts === true)
          || (grant.allowArchiveExcerpts && grant.archiveScopeDigest !== nativeScope?.archiveScopeDigest)
          || (!grant.allowArchiveExcerpts && grant.archiveScopeDigest !== null)) {
          return { reserved: false, reason: 'ceo-controlled-continuation-binding-stale' };
        }
      } else if (recovery) return { reserved: false, reason: 'ceo-controlled-continuation-binding-missing' };
      const managedSessionRecovery = receiptAuthorization?.managedSessionRecovery ?? null;
      const managedSessionRotation = receiptAuthorization?.managedSessionRotation ?? null;
      const managedAssignment = this.getManagedSessionReuseForHandoff(input.handoffId);
      if (managedSessionRotation) {
        const assignmentRow = this.db.prepare('SELECT * FROM workbench_managed_session_reuse_assignments WHERE assignment_id=?')
          .get(managedSessionRotation.assignmentId);
        const historyGrant = this.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?')
          .get(managedSessionRotation.previousGrantId);
        const choice = this.getManagedSessionExecutionChoice(input.handoffId);
        const previousChoice = managedSessionRotation.previousChoice;
        const choiceDigest = previousChoice && createHash('sha256').update(JSON.stringify([previousChoice.handoffId,
          previousChoice.employeeId,previousChoice.mode,previousChoice.choiceSource ?? null,previousChoice.assignmentId,
          previousChoice.nativeAuthorizationId,previousChoice.chosenAt]), 'utf8').digest('hex');
        const sourceMatches = managedSessionRotation.sessionMode === 'governed-new-session'
          && managedSessionRotation.handoffId === input.handoffId && managedSessionRotation.employeeId === input.employeeId
          && managedSessionRotation.sessionId === input.fromSessionId && managedSessionRotation.sourceRequestId === input.fromRequestId
          && managedSessionRotation.terminalSeq === input.terminalSeq && managedSessionRotation.terminalReason === input.terminalReason
          && JSON.stringify(managedSessionRotation.terminalTurn) === JSON.stringify(input.terminalTurn)
          && managedSessionRotation.snapshotCursor === input.snapshotCursor
          && managedSessionRotation.sourceEvidenceDigest === input.sourceEvidenceDigest
          && managedSessionRotation.checkpointVersion === input.checkpointVersion
          && managedSessionRotation.packetVersion === input.packetVersion
          && managedSessionRotation.summaryDigest === input.summaryDigest
          && managedSessionRotation.authorizationId === input.authorizationId && managedSessionRotation.expiresAt === grant.expiresAt;
        if (managedSessionRecovery || !sourceMatches || !assignmentRow || !historyGrant || managedAssignment?.status !== 'unknown'
          || assignmentRow.assignment_id !== managedSessionRotation.assignmentId || assignmentRow.target_handoff_id !== input.handoffId
          || assignmentRow.source_session_id !== input.fromSessionId || assignmentRow.source_task_id !== managedSessionRotation.sourceTaskId
          || assignmentRow.target_employee_id !== input.employeeId || assignmentRow.source_employee_id !== input.employeeId
          || assignmentRow.status !== 'unknown' || assignmentRow.grant_id !== managedSessionRotation.previousGrantId
          || assignmentRow.target_native_authorization_id !== managedSessionRotation.previousNativeAuthorizationId
          || historyGrant.revoked_at || historyGrant.history_boundary_json !== assignmentRow.history_boundary_json
          || createHash('sha256').update(JSON.stringify(JSON.parse(historyGrant.history_boundary_json)), 'utf8').digest('hex') !== managedSessionRotation.oldHistoryBoundaryDigest
          || createHash('sha256').update(JSON.stringify(JSON.parse(historyGrant.lineage_json)), 'utf8').digest('hex') !== managedSessionRotation.lineageDigest
          || JSON.stringify(JSON.parse(historyGrant.source_route_json)) !== JSON.stringify(managedSessionRotation.sourceRoute)
          || historyGrant.source_project_name !== managedSessionRotation.sourceProjectName
          || historyGrant.target_handoff_id !== input.handoffId || historyGrant.source_session_id !== input.fromSessionId
          || historyGrant.source_task_id !== managedSessionRotation.sourceTaskId
          || historyGrant.target_employee_id !== input.employeeId
          || historyGrant.target_native_authorization_id !== managedSessionRotation.previousNativeAuthorizationId
          || !managedRecoveryChoiceMatches(choice, previousChoice) || previousChoice?.mode !== 'reuse'
          || previousChoice.assignmentId !== assignmentRow.assignment_id
          || previousChoice.nativeAuthorizationId !== managedSessionRotation.previousNativeAuthorizationId
          || choiceDigest !== managedSessionRotation.choiceDigest
          || grant.allowArchiveExcerpts !== managedSessionRotation.allowArchiveExcerpts
          || grant.archiveScopeDigest !== managedSessionRotation.archiveScopeDigest
          || grant.status !== 'active' || grant.provider !== managedSessionRotation.provider || grant.model !== managedSessionRotation.model
          || JSON.stringify(grant.modelSelection) !== JSON.stringify(managedSessionRotation.modelSelection)) {
          return { reserved: false, reason: 'managed-session-governed-recovery-binding-stale' };
        }
      }
      if (managedSessionRecovery) {
        const historyGrant = this.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(managedSessionRecovery.grantId);
        const assignmentRow = this.db.prepare('SELECT * FROM workbench_managed_session_reuse_assignments WHERE target_handoff_id=?')
          .get(input.handoffId);
        const choice = this.getManagedSessionExecutionChoice(input.handoffId);
        const recoverySource = historyGrant?.recovery_source_json ? JSON.parse(historyGrant.recovery_source_json) : null;
        if (!assignmentRow || !historyGrant || !managedAssignment || managedAssignment.status !== 'unknown'
          || assignmentRow.assignment_id !== managedSessionRecovery.assignmentId || assignmentRow.grant_id !== managedSessionRecovery.previousGrantId
          || assignmentRow.target_native_authorization_id !== managedSessionRecovery.previousNativeAuthorizationId
          || assignmentRow.source_session_id !== input.fromSessionId || assignmentRow.target_handoff_id !== input.handoffId
          || historyGrant.target_handoff_id !== input.handoffId || historyGrant.source_session_id !== input.fromSessionId
          || historyGrant.target_native_authorization_id !== input.authorizationId || historyGrant.revoked_at
          || historyGrant.expires_at <= Date.now() || historyGrant.expires_at > grant.expiresAt
          || historyGrant.history_boundary_json !== JSON.stringify(managedSessionRecovery.historyBoundary)
          || historyGrant.lineage_json !== JSON.stringify(managedSessionRecovery.lineage)
          || !recoverySource || recoverySource.handoffId !== input.handoffId || recoverySource.employeeId !== input.employeeId
          || recoverySource.sessionId !== input.fromSessionId || recoverySource.requestId !== input.fromRequestId
          || recoverySource.terminalSeq !== input.terminalSeq || recoverySource.terminalReason !== input.terminalReason
          || JSON.stringify(recoverySource.terminalTurn) !== JSON.stringify(input.terminalTurn)
          || recoverySource.snapshotCursor !== input.snapshotCursor || recoverySource.sourceEvidenceDigest !== input.sourceEvidenceDigest
          || recoverySource.originalTurnDigest !== managedSessionRecovery.originalTurnDigest
          || choice?.mode !== 'reuse' || choice.assignmentId !== assignmentRow.assignment_id
          || choice.nativeAuthorizationId !== managedSessionRecovery.previousNativeAuthorizationId
          || managedSessionRecovery.previousGrantId !== assignmentRow.grant_id
          || managedSessionRecovery.authorizationId !== input.authorizationId) return { reserved: false, reason: 'managed-session-recovery-binding-stale' };
      } else if (!managedSessionRotation && managedAssignment?.status === 'unknown') {
        return { reserved: false, reason: 'managed-session-recovery-owner-review-required' };
      }
      if (workflowRecovery) {
        const task = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?')
          .get(workflowRecovery.taskRequestId);
        const parent = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?')
          .get(workflowRecovery.grantId);
        const root = parent && this.getHandoff(parent.root_handoff_id);
        const currentPolicy = parent && JSON.parse(parent.policy_json);
        const participant = currentPolicy?.participants?.[workflowRecovery.agentId];
        const step = currentPolicy?.plan?.find((item) => item.id === workflowRecovery.stepId);
        const authorizedAgentId = workflowRecovery.role === 'executor' ? step?.assigneeId : step?.reviewerAgentId;
        const currentParentPolicyDigest = currentPolicy
          ? createHash('sha256').update(JSON.stringify(currentPolicy), 'utf8').digest('hex') : null;
        const currentRootSnapshotDigest = root
          ? createHash('sha256').update(JSON.stringify(root.snapshot), 'utf8').digest('hex') : null;
        const currentParticipantDigest = participant
          ? createHash('sha256').update(JSON.stringify(participant), 'utf8').digest('hex') : null;
        const decision = workflowRecovery.controlledWait
          ? this.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(workflowRecovery.controlledWait.decisionId) : null;
        let decisionReceipt = null;
        try { decisionReceipt = decision?.controlled_wait_json ? JSON.parse(decision.controlled_wait_json) : null; } catch {}
        const controlledWaitValid = Boolean(workflowRecovery.controlledWait && decision && decisionReceipt
          && decision.status === 'answered' && JSON.parse(decision.answer_json ?? 'null')?.effect === 'continue'
          && decision.version === workflowRecovery.controlledWait.decisionVersion
          && createHash('sha256').update(JSON.stringify(decisionReceipt), 'utf8').digest('hex') === workflowRecovery.controlledWait.receiptDigest
          && decisionReceipt.hostReceipt?.kind === 'native-finalizer-limit-v1'
          && decisionReceipt.sourceExecutionRequestId === input.fromRequestId && decisionReceipt.sessionId === input.fromSessionId
          && decisionReceipt.authorizationId === decision.source_authorization_id && decisionReceipt.handoffId === input.handoffId
          && decisionReceipt.terminalReason === 'error' && decisionReceipt.sourceEvidenceDigest === workflowRecovery.sourceEvidenceDigest);
        if (!task || !parent || !root || !participant || !step || !['paused','active'].includes(parent.status)
          || task.root_handoff_id !== workflowRecovery.rootHandoffId || parent.root_handoff_id !== workflowRecovery.rootHandoffId
          || task.grant_id !== workflowRecovery.grantId || task.handoff_id !== input.handoffId
          || task.step_id !== workflowRecovery.stepId || task.attempt !== workflowRecovery.attempt
          || task.role !== workflowRecovery.role || task.agent_id !== workflowRecovery.agentId
          || task.status !== 'unknown' && !controlledWaitValid
          || (task.authorization_id ?? null) !== workflowRecovery.previousAuthorizationId
          || parent.expires_at !== workflowRecovery.parentExpiresAt || parent.expires_at <= Date.now()
          || parent.max_dispatches !== workflowRecovery.parentMaxDispatches || parent.dispatches !== workflowRecovery.parentDispatches
          || parent.max_model_requests !== workflowRecovery.parentMaxModelRequests || parent.model_requests !== workflowRecovery.parentModelRequests
          || parent.model_requests >= parent.max_model_requests || currentParentPolicyDigest !== workflowRecovery.policyDigest
          || currentRootSnapshotDigest !== workflowRecovery.rootSnapshotDigest || currentParticipantDigest !== workflowRecovery.participantDigest
          || workflowRecovery.planDigest !== parent.plan_digest || authorizedAgentId !== workflowRecovery.agentId
          || handoff.execution.sessionId !== workflowRecovery.sessionId || handoff.execution.requestId !== workflowRecovery.sourceRequestId
          || workflowRecovery.sourceRequestId !== input.fromRequestId || workflowRecovery.sessionId !== input.fromSessionId
          || workflowRecovery.terminalSeq !== input.terminalSeq || workflowRecovery.terminalReason !== input.terminalReason
          || JSON.stringify(workflowRecovery.terminalTurn) !== JSON.stringify(input.terminalTurn)
          || workflowRecovery.snapshotCursor !== input.snapshotCursor || workflowRecovery.sourceEvidenceDigest !== input.sourceEvidenceDigest
          || workflowRecovery.checkpointVersion !== input.checkpointVersion || workflowRecovery.packetVersion !== input.packetVersion
          || workflowRecovery.summaryDigest !== input.summaryDigest || grant.authorizationId !== workflowRecovery.authorizationId
          || grant.authorizationId !== input.authorizationId || grant.provider !== workflowRecovery.provider || grant.model !== workflowRecovery.model
          || JSON.stringify(grant.modelSelection) !== JSON.stringify(workflowRecovery.modelSelection)
          || Boolean(workflowRecovery.fileTools) !== grant.allowDshFileTools
          || workflowRecovery.fileTools && (step.executionKind !== 'file_write'
            || !this.getWorkflowFileRecoverySelection(input.handoffId, workflowRecovery, grant.authorizationId))
          || !controlledWaitValid && grant.maxModelRequests > parent.max_model_requests - parent.model_requests || grant.expiresAt > parent.expires_at
          || grant.allowArchiveExcerpts || grant.archiveScopeDigest !== null) {
          return { reserved: false, reason: 'goal-workflow-continuation-recovery-binding-stale' };
        }
        workflowRecoveryTransition = workflowRecovery;
      } else if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()
        && this.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=? AND status='unknown'`).get(input.handoffId)) {
        return { reserved: false, reason: 'goal-workflow-continuation-recovery-review-required' };
      }
      const park = this.getExecutionSlotPark(input.handoffId);
      if ((park?.version ?? null) !== input.parkVersion || (park && (park.sessionId !== input.fromSessionId || park.requestId !== input.fromRequestId))) {
        return { reserved: false, reason: 'park-receipt-changed' };
      }
      const { maxConcurrent, activeCount } = this.getExecutionSettings();
      if (park?.status === 'parked') {
        const unresolved = this.db.prepare("SELECT 1 FROM workbench_agent_session_governance_events WHERE task_id=? AND session_id=? AND status!='resolved' LIMIT 1")
          .get(input.handoffId, input.fromSessionId);
        if (unresolved) return { reserved: false, reason: 'session-governance-assessment-pending' };
        if (activeCount >= maxConcurrent) return { reserved: false, reason: 'execution-slot-full' };
        const changedPark = this.db.prepare(`UPDATE workbench_execution_slot_parks SET status='reclaimed',version=version+1,updated_at=?
          WHERE handoff_id=? AND status='parked' AND session_id=? AND request_id=? AND version=?`)
          .run(new Date().toISOString(), input.handoffId, input.fromSessionId, input.fromRequestId, input.parkVersion);
        if (Number(changedPark.changes) !== 1) return { reserved: false, reason: 'park-receipt-changed' };
        const changedHistory = this.db.prepare(`UPDATE workbench_execution_slot_park_history SET status='reclaimed',updated_at=?
          WHERE handoff_id=? AND version=? AND session_id=? AND request_id=? AND status='parked'`)
          .run(new Date().toISOString(), input.handoffId, input.parkVersion, input.fromSessionId, input.fromRequestId);
        if (Number(changedHistory.changes) !== 1) throw new Error('execution-slot-park-history-conflict');
      } else if (activeCount > maxConcurrent) return { reserved: false, reason: 'execution-slot-full' };
      if (controlled) {
        const rebound = this.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='queued',continuation_receipt_id=?,reason=NULL,updated_at=?
          WHERE occurrence_id=? AND grant_id=? AND handoff_id=? AND native_authorization_id=? AND status='outcome_unknown' AND continuation_receipt_id IS NULL`)
          .run(input.receiptId, new Date().toISOString(), controlled.occurrence_id, controlled.grant_id, input.handoffId, recovery.nativeAuthorizationId);
        if (Number(rebound.changes) !== 1) return { reserved: false, reason: 'ceo-controlled-continuation-reserve-raced' };
      }
      if (workflowRecoveryTransition) {
        if (workflowRecoveryTransition.controlledWait) {
          const parentChanged = this.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='active',reason=NULL,updated_at=?
            WHERE grant_id=? AND status='paused' AND reason='goal-workflow-controlled-wait' AND expires_at>? AND model_requests<max_model_requests`)
            .run(new Date().toISOString(), workflowRecoveryTransition.grantId, Date.now());
          if (Number(parentChanged.changes) !== 1) throw new Error('goal-workflow-controlled-wait-parent-raced');
          const taskChanged = this.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET authorization_id=?,status='queued'
            WHERE request_id=? AND handoff_id=? AND grant_id=? AND status='failed' AND authorization_id IS ?`)
            .run(workflowRecoveryTransition.authorizationId, workflowRecoveryTransition.taskRequestId, input.handoffId,
              workflowRecoveryTransition.grantId, workflowRecoveryTransition.previousAuthorizationId);
          if (Number(taskChanged.changes) !== 1) throw new Error('goal-workflow-controlled-wait-stage-raced');
          const queueChanged = this.db.prepare(`UPDATE workbench_execution_queue SET state='claimed',pause_reason=NULL
            WHERE handoff_id=? AND state='done'`).run(input.handoffId);
          if (Number(queueChanged.changes) !== 1) throw new Error('goal-workflow-controlled-wait-queue-raced');
        } else {
        const parentChanged = this.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='active',reason=NULL,updated_at=?
          WHERE grant_id=? AND status IN ('paused','active') AND expires_at=? AND max_dispatches=? AND dispatches=?
            AND max_model_requests=? AND model_requests=? AND policy_json=?`)
          .run(new Date().toISOString(), workflowRecoveryTransition.grantId, workflowRecoveryTransition.parentExpiresAt,
            workflowRecoveryTransition.parentMaxDispatches, workflowRecoveryTransition.parentDispatches,
            workflowRecoveryTransition.parentMaxModelRequests, workflowRecoveryTransition.parentModelRequests,
            this.db.prepare('SELECT policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?')
              .get(workflowRecoveryTransition.grantId)?.policy_json ?? '');
        if (Number(parentChanged.changes) !== 1) throw new Error('goal-workflow-continuation-recovery-parent-raced');
        const taskChanged = this.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET authorization_id=?,status='queued'
          WHERE request_id=? AND handoff_id=? AND grant_id=? AND status='unknown' AND authorization_id IS ?`)
          .run(workflowRecoveryTransition.authorizationId, workflowRecoveryTransition.taskRequestId, input.handoffId,
            workflowRecoveryTransition.grantId, workflowRecoveryTransition.previousAuthorizationId);
        if (Number(taskChanged.changes) !== 1) throw new Error('goal-workflow-continuation-recovery-stage-raced');
        }
      }
      const changedReceipt = this.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='launch_claimed',updated_at=?
        WHERE receipt_id=? AND status='approved'`).run(new Date().toISOString(), input.receiptId);
      if (Number(changedReceipt.changes) !== 1) throw new Error('continuation-receipt-cas-conflict');
      return { reserved: true, status: 'launch_claimed', parkVersionAfter: this.getExecutionSlotPark(input.handoffId)?.version ?? null };
    });
  }

  startOwnerTaskContinuation({ receiptId, handoffId, fromSessionId, fromRequestId, targetSessionId, targetRequestId, switchIntentId = null }) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    const receiptKey = requiredText(receiptId, 'continuation-receipt-id', 120);
    const taskKey = requiredText(handoffId, 'continuation-handoff-id', 120);
    const fromSession = requiredText(fromSessionId, 'continuation-source-session-id', 120);
    const fromRequest = requiredText(fromRequestId, 'continuation-source-request-id', 120);
    const targetSession = requiredText(targetSessionId, 'continuation-target-session-id', 120);
    const targetRequest = requiredText(targetRequestId, 'continuation-target-request-id', 120);
    if (targetRequest === fromRequest) throw new Error('continuation-request-reuse-forbidden');
    if (switchIntentId || targetSession !== fromSession) {
      return this.transaction(() => {
        const task = this.getHandoff(taskKey);
        if (switchIntentId && isLiveRotationReview(task?.execution.queue?.pauseReason)) {
          const reviewed = this.db.prepare(`SELECT packet_json, binding_version FROM workbench_owner_task_continuation_receipts
            WHERE receipt_id=? AND handoff_id=? AND from_session_id=? AND from_request_id=? AND status='launch_claimed'`)
            .get(receiptKey, taskKey, fromSession, fromRequest);
          if (!reviewed) throw new Error('continuation-execution-binding-invalid');
          const updated = this.db.prepare(`UPDATE workbench_agent_session_switch_intents SET status='ready',
            resume_packet_json=?,blocked_reason='',updated_at=?
            WHERE intent_id=? AND task_id=? AND from_session_id=? AND expected_binding_version=?
              AND status IN ('requested','ready','blocked') AND target_session_id IS NULL AND target_request_id IS NULL`)
            .run(reviewed.packet_json, new Date().toISOString(), switchIntentId, taskKey, fromSession, reviewed.binding_version);
          if (Number(updated.changes) !== 1) throw new Error('continuation-governance-rotation-not-ready');
        }
        return this.rotateAgentSessionExecution({ intentId: switchIntentId, continuationReceiptId: receiptKey,
          expectedSessionId: fromSession, expectedRequestId: fromRequest, sessionId: targetSession, requestId: targetRequest });
      });
    }
    return this.transaction(() => {
      const receipt = this.db.prepare('SELECT * FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(receiptKey);
      const handoff = this.getHandoff(taskKey);
      const binding = handoff && this.db.prepare('SELECT session_id,binding_version FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?')
        .get(handoff.agentId, taskKey);
      const queue = this.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(taskKey);
      const grant = this.getNativeTextAuthorization(taskKey);
      const hasControlledOccurrences = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get());
      const controlled = hasControlledOccurrences
        ? this.db.prepare(`SELECT * FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(taskKey) : null;
      const receiptAuthorization = receipt ? JSON.parse(receipt.authorization_json) : null;
      const recovery = receiptAuthorization?.controlledRecovery ?? null;
      const workflowRecovery = receiptAuthorization?.goalWorkflowRecovery ?? null;
      const workflowTask = workflowRecovery && this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?')
        .get(workflowRecovery.taskRequestId);
      const workflowParent = workflowRecovery && this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?')
        .get(workflowRecovery.grantId);
      const workflowPolicy = workflowParent && JSON.parse(workflowParent.policy_json);
      const workflowParticipant = workflowPolicy?.participants?.[workflowRecovery?.agentId];
      const workflowStep = workflowPolicy?.plan?.find((item) => item.id === workflowRecovery?.stepId);
      const workflowAgentId = workflowRecovery?.role === 'executor' ? workflowStep?.assigneeId : workflowStep?.reviewerAgentId;
      const workflowDecision = workflowRecovery?.controlledWait
        ? this.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(workflowRecovery.controlledWait.decisionId) : null;
      let workflowDecisionReceipt = null;
      try { workflowDecisionReceipt = workflowDecision?.controlled_wait_json ? JSON.parse(workflowDecision.controlled_wait_json) : null; } catch {}
      const controlledWaitStartValid = Boolean(workflowRecovery?.controlledWait && workflowDecision && workflowDecisionReceipt
        && workflowDecision.status === 'answered' && JSON.parse(workflowDecision.answer_json ?? 'null')?.effect === 'continue'
        && workflowDecision.version === workflowRecovery.controlledWait.decisionVersion
        && createHash('sha256').update(JSON.stringify(workflowDecisionReceipt), 'utf8').digest('hex') === workflowRecovery.controlledWait.receiptDigest
        && workflowDecisionReceipt.hostReceipt?.kind === 'native-finalizer-limit-v1'
        && workflowDecisionReceipt.sourceExecutionRequestId === fromRequest && workflowDecisionReceipt.sessionId === fromSession
        && workflowDecisionReceipt.authorizationId === workflowDecision.source_authorization_id
        && workflowDecisionReceipt.handoffId === taskKey && workflowDecisionReceipt.terminalReason === 'error'
        && workflowDecisionReceipt.sourceEvidenceDigest === workflowRecovery.sourceEvidenceDigest);
      const workflowValid = !workflowRecovery || (workflowTask && workflowParent && workflowParticipant && workflowStep
        && workflowParent.grant_id === workflowRecovery.grantId && workflowParent.root_handoff_id === workflowRecovery.rootHandoffId
        && (workflowParent.status === 'active' || workflowRecovery.controlledWait
          && workflowParent.status === 'paused' && workflowParent.reason === 'goal-workflow-controlled-wait')
        && workflowParent.expires_at === workflowRecovery.parentExpiresAt
        && workflowParent.expires_at > Date.now() && workflowParent.max_dispatches === workflowRecovery.parentMaxDispatches
        && workflowParent.dispatches === workflowRecovery.parentDispatches
        && workflowParent.max_model_requests === workflowRecovery.parentMaxModelRequests
        && workflowParent.model_requests === workflowRecovery.parentModelRequests
        && workflowParent.model_requests < workflowParent.max_model_requests
        && workflowTask.root_handoff_id === workflowRecovery.rootHandoffId && workflowTask.grant_id === workflowRecovery.grantId
        && workflowTask.request_id === workflowRecovery.taskRequestId && workflowTask.handoff_id === taskKey
        && workflowTask.step_id === workflowRecovery.stepId && workflowTask.attempt === workflowRecovery.attempt
        && workflowTask.role === workflowRecovery.role && workflowTask.agent_id === workflowRecovery.agentId
        && workflowTask.status === 'queued' && workflowTask.authorization_id === workflowRecovery.authorizationId
        && (!workflowRecovery.controlledWait || controlledWaitStartValid)
        && workflowAgentId === workflowRecovery.agentId && this.getNativeTextAuthorization(taskKey)?.authorizationId === workflowRecovery.authorizationId
        && Boolean(workflowRecovery.fileTools) === grant?.allowDshFileTools
        && (!workflowRecovery.fileTools || workflowStep.executionKind === 'file_write'
          && this.getWorkflowFileRecoverySelection(taskKey, workflowRecovery, grant.authorizationId))
        && createHash('sha256').update(JSON.stringify(workflowPolicy), 'utf8').digest('hex') === workflowRecovery.policyDigest
        && createHash('sha256').update(JSON.stringify(this.getHandoff(workflowRecovery.rootHandoffId)?.snapshot), 'utf8').digest('hex') === workflowRecovery.rootSnapshotDigest
        && createHash('sha256').update(JSON.stringify(workflowParticipant), 'utf8').digest('hex') === workflowRecovery.participantDigest
        && workflowParticipant.provider === grant?.provider && workflowParticipant.model === grant?.model
        && JSON.stringify(workflowParticipant.modelSelection) === JSON.stringify(grant?.modelSelection));
      const parent = recovery && this.db.prepare(`SELECT * FROM workbench_ceo_controlled_grants WHERE grant_id=?`).get(recovery.grantId);
      const parentScope = parent ? JSON.parse(parent.data_scope_json) : null;
      const controlledValid = !controlled && !recovery || (recovery && controlled && controlled.occurrence_id === recovery.occurrenceId
        && controlled.grant_id === recovery.grantId && controlled.project_name === recovery.projectName
        && controlled.schedule_id === recovery.scheduleId && controlled.scheduled_at === recovery.scheduledAt
        && controlled.handoff_id === taskKey && controlled.native_authorization_id === recovery.nativeAuthorizationId
        && controlled.status === 'queued' && controlled.continuation_receipt_id === receiptKey
        && parent && !parent.revoked_at && Date.now() < parent.expires_at
        && parent.model_requests === recovery.modelRequests && parent.max_model_requests === recovery.maxModelRequests
        && parent.expires_at === recovery.expiresAt && parent.data_scope_digest === recovery.dataScopeDigest
        && parent.model_selection_json === JSON.stringify(recovery.modelSelection)
        && parent.model_requests < parent.max_model_requests && parent.model_requests + grant?.maxModelRequests <= parent.max_model_requests
        && grant?.authorizationId === recovery.nativeAuthorizationId && grant.expiresAt <= parent.expires_at
        && grant.provider === parent.provider_id && grant.model === parent.model_id
        && grant.allowArchiveExcerpts === (parentScope?.allowArchiveExcerpts === true)
        && (!grant.allowArchiveExcerpts || grant.archiveScopeDigest === parentScope?.archiveScopeDigest));
      const requiredSourceStatus = workflowRecovery?.controlledWait ? 'failed' : 'interrupted';
      if (!receipt || receipt.status !== 'launch_claimed' || receipt.handoff_id !== taskKey
        || receipt.from_session_id !== fromSession || receipt.from_request_id !== fromRequest
        || !handoff || handoff.execution.status !== requiredSourceStatus || handoff.execution.sessionId !== fromSession
        || handoff.execution.requestId !== fromRequest || handoff.execution.result !== null
        || this.getExecutionSourceId(taskKey, fromRequest, fromSession) !== null
        || binding?.session_id !== fromSession || binding.binding_version !== receipt.binding_version
        || queue?.state !== 'claimed' || grant?.authorizationId !== receipt.authorization_id || !controlledValid || !workflowValid
        || grant.revokedAt || Date.now() >= grant.expiresAt || grant.modelRequests >= grant.maxModelRequests) {
        throw new Error('continuation-start-binding-invalid');
      }
      const unresolved = this.db.prepare("SELECT 1 FROM workbench_agent_session_governance_events WHERE task_id=? AND session_id=? AND status!='resolved' LIMIT 1")
        .get(taskKey, fromSession);
      if (targetSession !== fromSession || switchIntentId || unresolved) throw new Error('continuation-session-change-requires-governance');
      const now = new Date().toISOString();
      if (workflowRecovery?.controlledWait) {
        if (workflowParent.status === 'paused') {
          const activated = this.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='active',reason=NULL,updated_at=?
            WHERE grant_id=? AND status='paused' AND reason='goal-workflow-controlled-wait' AND expires_at>? AND model_requests<max_model_requests AND dispatches<max_dispatches`)
            .run(now, workflowRecovery.grantId, Date.now());
          if (Number(activated.changes) !== 1) throw new Error('goal-workflow-controlled-wait-resume-cas-conflict');
        } else if (workflowParent.status !== 'active' || workflowParent.reason !== null) {
          throw new Error('goal-workflow-controlled-wait-resume-cas-conflict');
        }
      }
      const changedTask = this.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_request_id=?,
        execution_error=NULL,execution_diagnostic_json=NULL,execution_result_json=NULL,execution_started_at=?,execution_completed_at=NULL,execution_host_json=?,
        execution_prompt_intent_at=NULL,execution_prompt_intent_authorization_id=NULL,execution_prompt_intent_session_id=NULL,execution_prompt_intent_request_id=NULL
        WHERE id=? AND execution_status=? AND execution_session_id=? AND execution_request_id=?`)
        .run(targetRequest, now, JSON.stringify(captureTaskExecutionHost(targetRequest)), taskKey, requiredSourceStatus, fromSession, fromRequest);
      if (Number(changedTask.changes) !== 1) throw new Error('continuation-task-binding-conflict');
      const managedRecovery = receiptAuthorization?.managedSessionRecovery ?? null;
      if (managedRecovery) {
        const history = this.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(managedRecovery.grantId);
        const choice = this.getManagedSessionExecutionChoice(taskKey);
        if (!history || history.revoked_at || history.expires_at <= Date.now() || history.expires_at > grant.expiresAt
          || history.target_handoff_id !== taskKey || history.target_employee_id !== handoff.agentId
          || history.source_session_id !== fromSession || history.target_native_authorization_id !== grant.authorizationId
          || history.history_boundary_json !== JSON.stringify(managedRecovery.historyBoundary)
          || history.lineage_json !== JSON.stringify(managedRecovery.lineage)
          || !history.recovery_source_json
          || JSON.parse(history.recovery_source_json).sourceEvidenceDigest !== receipt.source_evidence_digest
          || choice?.mode !== 'reuse' || choice.assignmentId !== managedRecovery.assignmentId
          || choice.nativeAuthorizationId !== managedRecovery.previousNativeAuthorizationId) {
          throw new Error('managed-session-recovery-start-binding-stale');
        }
        const changedReuse = this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments
          SET grant_id=?,target_native_authorization_id=?,history_boundary_json=?,status='starting',updated_at=?
          WHERE assignment_id=? AND grant_id=? AND target_handoff_id=?
            AND source_session_id=? AND target_native_authorization_id=? AND status='unknown'`)
          .run(managedRecovery.grantId, grant.authorizationId, JSON.stringify(managedRecovery.historyBoundary), now,
            managedRecovery.assignmentId, managedRecovery.previousGrantId, taskKey, fromSession,
            managedRecovery.previousNativeAuthorizationId);
        if (Number(changedReuse.changes) !== 1) throw new Error('managed-session-recovery-start-raced');
        const changedChoice = this.db.prepare(`UPDATE workbench_managed_session_execution_choices SET native_authorization_id=?,chosen_at=?
          WHERE handoff_id=? AND employee_id=? AND mode='reuse' AND assignment_id=? AND native_authorization_id=?`)
          .run(grant.authorizationId, now, taskKey, handoff.agentId, managedRecovery.assignmentId, managedRecovery.previousNativeAuthorizationId);
        if (Number(changedChoice.changes) !== 1) throw new Error('managed-session-recovery-choice-raced');
      }
      const currentChoice = this.getManagedSessionExecutionChoice(taskKey);
      const changedReceipt = this.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='bound',target_session_id=?,target_request_id=?,updated_at=?
          WHERE receipt_id=? AND status='launch_claimed'`).run(targetSession, targetRequest, now, receiptKey);
      if (Number(changedReceipt.changes) !== 1) throw new Error('continuation-receipt-bind-conflict');
      if (managedRecovery || currentChoice?.mode === 'new') {
        const context = { handoffId: taskKey, phase: 'create', requestId: targetRequest, sessionId: targetSession };
        const proof = { mode: 'native-text-proof', authorizationId: grant.authorizationId, handoffId: taskKey,
          employeeId: handoff.agentId, snapshotDigest: createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex'),
          instructionsDigest: grant.instructionsDigest, modelSelection: grant.modelSelection, provider: grant.provider, model: grant.model,
          archiveScopeDigest: grant.archiveScopeDigest, allowArchiveExcerpts: grant.allowArchiveExcerpts,
          ...(grant.allowDshFileTools ? { allowDshFileTools: true } : {}),
          maxModelRequests: grant.maxModelRequests, expiresAt: grant.expiresAt,
          ...this.managedSessionChoiceExecutionProof(this.getHandoff(taskKey), grant, context) };
        const reboundQueue = this.db.prepare(`UPDATE workbench_execution_queue SET scope_binding_sha256=?
          WHERE handoff_id=? AND state='claimed'`).run(executionScopeBindingDigest(proof), taskKey);
        if (Number(reboundQueue.changes) !== 1) throw new Error('managed-session-recovery-queue-raced');
        this.assertExecutionIsolation(context);
      }
      return this.getHandoff(taskKey);
    });
  }

  setExecutionConcurrency(maxConcurrent) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new Error('invalid-execution-concurrency');
    return this.transaction(() => {
      const changed = this.db.prepare('UPDATE workbench_execution_settings SET max_concurrent=? WHERE singleton=1').run(maxConcurrent);
      if (Number(changed.changes) !== 1) throw new Error('execution-settings-unavailable');
      return this.getExecutionSettings();
    });
  }

  nextRunnableQueuedHandoffId() {
    const pending = this.db.prepare(`SELECT q.handoff_id,h.snapshot_json,q.scope_binding_sha256 FROM workbench_execution_queue q
      JOIN workbench_handoffs h ON h.id=q.handoff_id
      WHERE q.state='queued' AND h.execution_status='pending' ORDER BY q.seq`);
    while (true) {
      let row;
      for (const candidate of pending.iterate()) {
        if (this.isReservedReviewReworkHandoff(candidate.handoff_id)) continue;
        row = candidate;
        break;
      }
      if (!row) return null;
      if (this.hasAcceptedManualWorkflowDelivery(this.getHandoff(row.handoff_id))) {
        this.db.prepare("UPDATE workbench_execution_queue SET state='queued_paused',pause_reason=? WHERE handoff_id=? AND state='queued'")
          .run('本轮手工成果已终验；此任务未启动', row.handoff_id);
        continue;
      }
      const snapshot = JSON.parse(row.snapshot_json);
      if (snapshot.temporaryAssignment && row.scope_binding_sha256 == null) {
        this.db.prepare(`UPDATE workbench_execution_queue SET state='queued_paused',pause_reason=? WHERE handoff_id=? AND state='queued'`)
          .run('临时指派需等待 B03 权限隔离验证；此任务未启动', row.handoff_id);
        continue;
      }
      return row.handoff_id;
    }
  }

  listColdInterruptedWorkflowExecutions() {
    return this.db.prepare(`SELECT h.id,h.execution_request_id AS requestId
      FROM workbench_handoffs h
      JOIN workbench_execution_queue q ON q.handoff_id=h.id AND q.state='claimed'
      JOIN workbench_goal_workflow_continuation_tasks t ON t.handoff_id=h.id
      JOIN workbench_goal_workflow_continuations w ON w.grant_id=t.grant_id AND w.root_handoff_id=t.root_handoff_id
      WHERE h.execution_status='interrupted' AND h.execution_source_id IS NULL
        AND ${taskArchiveFilter(this.db, 'handoff', 'h.id')}
        AND w.status='paused' AND w.reason='host-restarted'
        AND json_extract(w.policy_json,'$.failedReviewRecovery') IS NULL
        AND json_extract(w.policy_json,'$.deferDiscoveryUntilClaim') IS NOT 1
        AND h.execution_session_id=t.session_id
        AND h.execution_request_id=h.execution_prompt_intent_request_id
        AND h.execution_session_id=h.execution_prompt_intent_session_id
        AND h.execution_prompt_intent_authorization_id=t.authorization_id
      ORDER BY q.seq LIMIT 8`).all().filter(({id,requestId}) => this.inspectTaskExecutionHost(id,requestId).host === 'different_instance')
      .map(({id}) => this.getHandoff(id));
  }

  claimedHandoffIds() {
    return this.db.prepare(`SELECT h.id AS handoff_id FROM workbench_handoffs h
      LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id
      WHERE h.execution_status IN ('starting','running','interrupted')
        AND NOT (h.execution_status='interrupted' AND EXISTS (SELECT 1 FROM workbench_execution_slot_parks p
          WHERE p.handoff_id=h.id AND p.status='parked' AND p.session_id=h.execution_session_id
            AND p.request_id=h.execution_request_id AND h.execution_source_id IS NULL))
      ORDER BY COALESCE(q.seq, 0), h.created_at`).all().map((row) => row.handoff_id);
  }

  pauseQueuedExecutions(reason) {
    this.db.prepare(`UPDATE workbench_execution_queue SET state='queued_paused', pause_reason=? WHERE state='queued'`).run(reason);
  }

  claimNextQueuedExecution(requestId, sessionId, expectedHandoffId = null) {
    const executionRequestId = requiredText(requestId, 'execution-request-id', 80);
    const fallbackSessionId = requiredText(sessionId, 'execution-session-id', 120);
    return this.transaction(() => {
      const { maxConcurrent, activeCount } = this.getExecutionSettings();
      if (activeCount >= maxConcurrent) return null;
      const id = this.nextRunnableQueuedHandoffId();
      if (!id || (expectedHandoffId !== null && id !== expectedHandoffId)) return null;
      const executionSessionId = this.getManagedSessionReuseSessionIdForClaim(id) ?? fallbackSessionId;
      try {
        this.assertExecutionIsolation({ handoffId: id, phase: 'claim', requestId: executionRequestId, sessionId: executionSessionId });
      } catch (error) {
        this.db.prepare(`UPDATE workbench_execution_queue SET state='queued_paused',pause_reason=? WHERE handoff_id=? AND state='queued'`)
          .run(error?.message === 'native-retry-new-session-choice-required'
            ? '旧队列中尚未由负责人选择新会话；任务未启动' : '独立隔离未验证；任务未启动', id);
        return null;
      }
      const hasWorkflowTasks = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get();
      const workflowTask = hasWorkflowTasks && this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
      const workflowParent = workflowTask && this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(workflowTask.grant_id);
      const recovery = workflowParent && JSON.parse(workflowParent.policy_json).failedReviewRecovery;
      if (recovery && (!['claimed','queued'].includes(workflowTask.activation_state)
        || workflowTask.activation_claim_id !== recovery.recoveryId
        || !this.isGoalWorkflowContinuationTaskValid(workflowTask,this.getHandoff(id)))) {
        this.db.prepare(`UPDATE workbench_execution_queue SET state='queued_paused',pause_reason=? WHERE handoff_id=? AND state='queued'`)
          .run('审核恢复授权或冻结证据已变化；任务未启动',id);
        return null;
      }
      const now = new Date().toISOString();
      const queueClaim = this.db.prepare(`UPDATE workbench_execution_queue SET state='claimed', pause_reason=NULL
        WHERE handoff_id=? AND state='queued'`).run(id);
      if (Number(queueClaim.changes) !== 1) return null;
      const executionClaim = this.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting', execution_request_id=?, execution_session_id=?, execution_source_id=NULL,
        execution_error=NULL, execution_diagnostic_json=NULL, execution_result_json=NULL, execution_started_at=?, execution_completed_at=NULL, execution_host_json=?,
        execution_prompt_intent_at=NULL,execution_prompt_intent_authorization_id=NULL,execution_prompt_intent_session_id=NULL,execution_prompt_intent_request_id=NULL
        WHERE id=? AND execution_status='pending'`).run(executionRequestId, executionSessionId, now, JSON.stringify(captureTaskExecutionHost(executionRequestId)), id);
      if (Number(executionClaim.changes) !== 1) throw new Error('queue-claim-execution-conflict');
      if (recovery && workflowTask.activation_state === 'queued') {
        const bound = this.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET activation_state='started',status='running',session_id=?
          WHERE handoff_id=? AND grant_id=? AND activation_state='queued' AND status='queued' AND activation_claim_id=?`)
          .run(executionSessionId,id,workflowParent.grant_id,recovery.recoveryId);
        if (Number(bound.changes) !== 1) throw new Error('failed-review-recovery-queue-claim-conflict');
        this.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_events
          (event_key,root_handoff_id,grant_id,task_handoff_id,task_request_id,event_type,event_json,created_at)
          VALUES (?,?,?,?,?,'failed-review-recovery-started',?,?)`).run(`${recovery.recoveryId}:started`,workflowTask.root_handoff_id,
          workflowParent.grant_id,id,workflowTask.request_id,JSON.stringify({authorizationId:workflowTask.authorization_id,
            sessionId:executionSessionId,requestId:executionRequestId,fromQueue:true}),now);
      }
      const reused = this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='starting',updated_at=?
        WHERE target_handoff_id=? AND source_session_id=? AND status='reserved'`).run(now, id, executionSessionId);
      if (Number(reused.changes) === 1) {
        this.db.prepare("UPDATE workbench_agent_session_records SET stage='active',last_used_at=?,terminal_at=NULL WHERE session_id=?")
          .run(now, executionSessionId);
      }
      return this.getHandoff(id);
    });
  }

  releaseUnstartedExecutionClaim(id, requestId, sessionId) {
    return this.transaction(() => {
      const released = this.db.prepare(`UPDATE workbench_handoffs SET execution_status='pending', execution_request_id=NULL,
        execution_session_id=NULL, execution_source_id=NULL, execution_error=NULL, execution_diagnostic_json=NULL, execution_started_at=NULL, execution_host_json=NULL,
        execution_prompt_intent_at=NULL,execution_prompt_intent_authorization_id=NULL,execution_prompt_intent_session_id=NULL,execution_prompt_intent_request_id=NULL
        WHERE id=? AND execution_status='starting' AND execution_request_id=? AND execution_session_id=?`)
        .run(id, requestId, sessionId);
      if (Number(released.changes) === 1) {
        this.db.prepare(`UPDATE workbench_execution_queue SET state='queued_paused', pause_reason=?
          WHERE handoff_id=? AND state='claimed'`).run('独立隔离未验证；任务未启动', id);
        this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='reserved',updated_at=?
          WHERE target_handoff_id=? AND status='starting'`).run(new Date().toISOString(), id);
        this.db.prepare("UPDATE workbench_agent_session_records SET stage='terminal',last_used_at=?,terminal_at=? WHERE session_id=?")
          .run(new Date().toISOString(), new Date().toISOString(), sessionId);
      }
      return this.getHandoff(id);
    });
  }

  markHandoffPromptIntent(id, requestId, sessionId, authorizationId) {
    this.assertNotReservedReviewReworkHandoff(id);
    return this.transaction(() => {
      const grant = this.getNativeTextAuthorization(id);
      if (!grant || grant.authorizationId !== authorizationId || grant.status === 'revoked' || grant.status === 'expired') {
        throw new Error('execution-prompt-intent-authorization-invalid');
      }
      if (this.getManagedSessionReuseForHandoff(id)) {
        this.assertExecutionIsolation({ handoffId: id, phase: 'prompt', requestId, sessionId });
      }
      const hasControlledOccurrences = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get());
      const workflowTasks = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get());
      if (workflowTasks) {
        const task = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
        if (task && !this.isGoalWorkflowContinuationTaskValid(task, this.getHandoff(id), grant)) {
          throw new Error('goal-workflow-continuation-prompt-intent-invalid');
        }
      }
      if (hasControlledOccurrences) {
        const occurrence = this.db.prepare(`SELECT * FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(id);
        if (occurrence) {
          const parent = this.db.prepare('SELECT * FROM workbench_ceo_controlled_grants WHERE grant_id=?').get(occurrence.grant_id);
          const parentScope = parent ? JSON.parse(parent.data_scope_json) : null;
          const receiptId = occurrence.continuation_receipt_id;
          const receipt = receiptId ? this.db.prepare('SELECT * FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(receiptId) : null;
          const recovery = receipt ? JSON.parse(receipt.authorization_json).controlledRecovery ?? null : null;
          const parentValid = Boolean(parent && parent.project_name === occurrence.project_name
            && parent.agent_id === grant.employeeId && grant.handoffId === id
            && !parent.revoked_at && parent.expires_at > Date.now()
            && parent.model_requests < parent.max_model_requests
            && grant.expiresAt <= parent.expires_at && grant.maxModelRequests <= parent.max_model_requests - parent.model_requests
            && grant.status === 'active' && grant.modelRequests < grant.maxModelRequests
            && grant.provider === parent.provider_id && grant.model === parent.model_id
            && JSON.stringify(grant.modelSelection) === parent.model_selection_json
            && grant.allowArchiveExcerpts === (parentScope?.allowArchiveExcerpts === true)
            && (grant.allowArchiveExcerpts ? grant.archiveScopeDigest === parentScope?.archiveScopeDigest : grant.archiveScopeDigest === null));
          const receiptValid = !receiptId || Boolean(receipt && receipt.status === 'bound'
            && receipt.handoff_id === id && receipt.target_session_id === sessionId && receipt.target_request_id === requestId
            && recovery?.occurrenceId === occurrence.occurrence_id && recovery.grantId === occurrence.grant_id
            && recovery.projectName === occurrence.project_name && recovery.scheduleId === occurrence.schedule_id
            && recovery.scheduledAt === occurrence.scheduled_at && recovery.nativeAuthorizationId === authorizationId
            && recovery.dataScopeDigest === parent?.data_scope_digest);
          if (!['queued', 'running'].includes(occurrence.status) || occurrence.native_authorization_id !== authorizationId
            || !parentValid || !receiptValid) throw new Error('ceo-controlled-prompt-intent-authorization-invalid');
        }
      }
      const now = new Date().toISOString();
      const changed = this.db.prepare(`UPDATE workbench_handoffs SET execution_prompt_intent_at=?,execution_prompt_intent_authorization_id=?,
        execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=?
        WHERE id=? AND execution_status='starting' AND execution_request_id=? AND execution_session_id=?
          AND execution_prompt_intent_at IS NULL AND EXISTS (SELECT 1 FROM workbench_execution_queue q
            WHERE q.handoff_id=workbench_handoffs.id AND q.state='claimed')`).run(now, authorizationId, sessionId, requestId, id, requestId, sessionId);
      if (Number(changed.changes) !== 1) throw new Error('execution-prompt-intent-binding-changed');
      return now;
    });
  }

  isGoalWorkflowContinuationTaskValid(task, handoff, grant = null, { allowBudgetExhausted = false } = {}) {
    if (this.isReservedReviewReworkHandoff(handoff?.id ?? task?.handoff_id)) return false;
    const parent = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(task?.grant_id);
    const root = task && this.getHandoff(task.root_handoff_id);
    const row = task && this.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(task.root_handoff_id);
    const employee = handoff && this.getEnabledAgentProfile(handoff.agentId);
    const org = employee ? this.getOrganizationCatalog() : null;
    const currentAgentContext = employee && org ? { id: employee.id, name: employee.name, description: employee.description,
      projectName: employee.projectName, roleLabel: employee.roleLabel ?? null,
      position: org.positions.find((item) => item.id === employee.positionId) ?? null,
      skills: org.skills.filter((item) => (employee.skillIds ?? []).includes(item.id)) } : null;
    const authorization = grant ?? (handoff && this.getNativeTextAuthorization(handoff.id));
    const policy = parent ? JSON.parse(parent.policy_json) : null;
    const participant = policy?.participants?.[handoff?.agentId];
    const selected = handoff && this.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(handoff.agentId);
    const modelSelection = selected ? { source: 'agent', selection: { provider: selected.provider, model: selected.model } }
      : { source: 'dsh-default', selection: null };
    const currentPlanDigest = row ? goalWorkflowPlanDigest(JSON.parse(row.workflow_json)) : null;
    if (policy?.failedReviewRecovery) {
      if (task.role !== 'reviewer' || policy.failedReviewRecovery.handoffId !== handoff?.id) return false;
      try { verifyFailedReviewRecoveryBinding(this, policy, handoff.id, { allowDecided: true }); } catch { return false; }
    }
    const pausedInFlight = parent?.status === 'paused' && Boolean(handoff?.execution?.promptIntentAt)
      && ['starting','running'].includes(handoff.execution.status);
    return Boolean(parent && (parent.status === 'active' || pausedInFlight) && parent.expires_at > Date.now()
      && (parent.model_requests < parent.max_model_requests || allowBudgetExhausted && parent.model_requests <= parent.max_model_requests)
      && parent.dispatches <= parent.max_dispatches
      && parent.plan_digest === currentPlanDigest && root && policy.rootHandoffId === root.id
      && policy.cardId === root.cardId && policy.projectName === (root.snapshot.card?.projectName ?? null)
      && policy.snapshotDigest === createHash('sha256').update(JSON.stringify(root.snapshot), 'utf8').digest('hex')
      && participant?.agentId === handoff?.agentId && participant.provider === authorization?.provider
      && participant.model === authorization?.model && participant.instructionsDigest === createHash('sha256').update(employee?.instructions ?? '', 'utf8').digest('hex')
      && participant.contextDigest === goalWorkflowAgentContextDigest(currentAgentContext)
      && participant.contextDigest === goalWorkflowAgentContextDigest(handoff?.snapshot.agent)
      && JSON.stringify(participant.modelSelection) === JSON.stringify(modelSelection)
      && task?.authorization_id === authorization?.authorizationId && ['queued','running'].includes(task?.status)
      && authorization?.expiresAt <= parent.expires_at && authorization?.allowArchiveExcerpts === false);
  }

  claimHandoffExecution(id, requestId) {
    this.assertNotReservedReviewReworkHandoff(id);
    return this.transaction(() => {
      const handoff = this.getHandoff(id);
      if (!handoff) throw new Error('handoff-not-found');
      if (handoff.cardId) this.requireActiveCard(handoff.cardId);
      if (this.hasAcceptedManualWorkflowDelivery(handoff)) throw new Error('workflow-manual-delivery-already-accepted');
      if (handoff.snapshot.temporaryAssignment) throw new Error('temporary-assignment-isolation-required');
      this.assertExecutionIsolation({ handoffId: id, phase: 'claim', requestId });
      const { maxConcurrent } = this.getExecutionSettings();
      const activeCount = this.executionSlotCounts().activeCount;
      if (activeCount >= maxConcurrent) return { handoff, claimed: false };
      const now = new Date().toISOString();
      const changed = this.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting', execution_request_id=?, execution_source_id=NULL,
        execution_error=NULL, execution_diagnostic_json=NULL, execution_result_json=NULL, execution_started_at=?, execution_completed_at=NULL, execution_host_json=?
        WHERE id=? AND execution_status='pending'`).run(requestId, now, JSON.stringify(captureTaskExecutionHost(requestId)), id);
      return { handoff: this.getHandoff(id), claimed: Number(changed.changes) === 1 };
    });
  }

  setHandoffSession(id, sessionId) {
    this.assertNotReservedReviewReworkHandoff(id);
    const result = this.db.prepare(`UPDATE workbench_handoffs SET execution_session_id=?
      WHERE id=? AND execution_status='starting' AND execution_session_id IS NULL`).run(sessionId, id);
    if (Number(result.changes) !== 1) throw new Error('handoff-execution-session-conflict');
    return this.getHandoff(id);
  }

  setHandoffExecutionModelSelection(id, requestId, sessionId, modelSelection) {
    this.assertNotReservedReviewReworkHandoff(id);
    if (!modelSelection || !['agent', 'dsh-default'].includes(modelSelection.source)
      || (modelSelection.source === 'agent' && (!modelSelection.selection
        || typeof modelSelection.selection.provider !== 'string' || typeof modelSelection.selection.model !== 'string'))
      || (modelSelection.source === 'dsh-default' && modelSelection.selection !== null)) throw new Error('invalid-execution-model-selection');
    const result = this.db.prepare(`UPDATE workbench_handoffs SET execution_model_selection_json=?
      WHERE id=? AND execution_status='starting' AND execution_request_id=? AND execution_session_id=?
      AND (execution_model_selection_json IS NULL OR execution_model_selection_json=?)`).run(JSON.stringify(modelSelection), id, requestId, sessionId, JSON.stringify(modelSelection));
    if (Number(result.changes) !== 1) throw new Error('handoff-execution-model-selection-conflict');
    return this.getHandoff(id);
  }

  bindExecutionSource(handoffId, requestId, sessionId, runnerId) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    if (typeof runnerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(runnerId)) {
      throw new Error('invalid-execution-source-id');
    }
    return this.transaction(() => {
      const row = this.db.prepare('SELECT execution_status, execution_request_id, execution_session_id, execution_source_id FROM workbench_handoffs WHERE id=?').get(handoffId);
      if (!row || row.execution_status !== 'starting' || row.execution_request_id !== requestId || row.execution_session_id !== sessionId) {
        throw new Error('execution-source-claim-mismatch');
      }
      if (row.execution_source_id !== null && row.execution_source_id !== runnerId) throw new Error('execution-source-conflict');
      const result = this.db.prepare("UPDATE workbench_handoffs SET execution_source_id=? WHERE id=? AND execution_status='starting' AND execution_request_id=? AND execution_session_id=? AND (execution_source_id IS NULL OR execution_source_id=?)")
        .run(runnerId, handoffId, requestId, sessionId, runnerId);
      if (Number(result.changes) !== 1) throw new Error('execution-source-claim-mismatch');
      return runnerId;
    });
  }

  getExecutionSourceId(handoffId, requestId, sessionId) {
    const row = this.db.prepare('SELECT execution_source_id FROM workbench_handoffs WHERE id=? AND execution_request_id IS ? AND execution_session_id IS ?')
      .get(handoffId, requestId, sessionId);
    if (!row) throw new Error('execution-source-claim-mismatch');
    return row.execution_source_id ?? null;
  }

  markHandoffRunning(id) {
    this.assertNotReservedReviewReworkHandoff(id);
    this.transaction(() => {
      this.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=? AND execution_status='starting'").run(id);
      this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='running',updated_at=?
        WHERE target_handoff_id=? AND status='starting'`).run(new Date().toISOString(), id);
    });
    return this.getHandoff(id);
  }

  recordHandoffTelemetry(handoffId, sessionId, requestId, input) {
    const id = requiredText(handoffId, 'handoff-id', 80);
    const session = requiredText(sessionId, 'session-id', 120);
    const request = requiredText(requestId, 'request-id', 120);
    const patch = normalizeExecutionTelemetryPatch(input);
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT execution_status,execution_session_id,execution_request_id,execution_telemetry_json
        FROM workbench_handoffs WHERE id=?`).get(id);
      if (!row || !['starting', 'running', 'interrupted', 'completed'].includes(row.execution_status)
        || row.execution_session_id !== session || row.execution_request_id !== request) return false;
      let telemetry = row.execution_telemetry_json ? JSON.parse(row.execution_telemetry_json) : null;
      if (telemetry?.sessionId !== session || telemetry?.requestId !== request) {
        telemetry = { version: 1, sessionId: session, requestId: request, requestStartedAt: null, firstVisibleAt: null, tokenUsage: null };
      }
      for (const key of ['requestStartedAt', 'firstVisibleAt']) {
        if (patch[key] !== undefined && telemetry[key] === null) telemetry[key] = patch[key];
      }
      if (patch.tokenUsage) {
        if (telemetry.tokenUsage && JSON.stringify(telemetry.tokenUsage) !== JSON.stringify(patch.tokenUsage)) {
          throw new Error('execution-token-usage-conflict');
        }
        telemetry.tokenUsage = patch.tokenUsage;
      }
      const update = this.db.prepare(`UPDATE workbench_handoffs SET execution_telemetry_json=?
        WHERE id=? AND execution_session_id=? AND execution_request_id=? AND execution_status IN ('starting','running','interrupted','completed')`)
        .run(JSON.stringify(telemetry), id, session, request);
      return Number(update.changes) === 1;
    });
  }

  listTaskModelRequestReceipts({ handoffId, beforeSeq = null, limit = 30 } = {}) {
    const id = requiredText(handoffId, 'handoff-id', 80);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50
      || (beforeSeq !== null && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))) throw new Error('invalid-task-model-receipt-page');
    if (!this.db.prepare('SELECT 1 FROM workbench_handoffs WHERE id=?').get(id)) throw new Error('handoff-not-found');
    const receipts = this.db.prepare(`SELECT receipt_seq,session_id,request_id,model_request,provider_id,model_id,
      usage_status,finish_status,usage_json,created_at,finished_at,observed_stream_ms,model_queue_ms
      FROM workbench_native_model_usage_receipts WHERE handoff_id=? AND (? IS NULL OR receipt_seq < ?)
      ORDER BY receipt_seq DESC LIMIT ?`).all(id, beforeSeq, beforeSeq, limit + 1);
    const items = receipts.slice(0, limit).map(row => {
      const usage = readNativeUsageReceipt(row);
      const status = row.usage_status !== 'reported' || usage ? row.usage_status : 'invalid';
      return { seq: row.receipt_seq, sessionId: row.session_id, requestId: row.request_id, modelRequest: row.model_request,
        provider: row.provider_id, model: row.model_id, status, finish: row.finish_status, usage,
        createdAt: row.created_at, finishedAt: row.finished_at,
        modelQueueMilliseconds: row.model_queue_ms, observedMilliseconds: row.observed_stream_ms };
    });
    return { handoffId: id, items, nextBeforeSeq: receipts.length > limit ? items.at(-1).seq : null };
  }

  recordNativeModelUsageAttempt({ attemptId, binding, modelQueueMilliseconds } = {}) {
    const attempt = requiredText(attemptId, 'native-model-usage-attempt-id', 120);
    const handoffId = requiredText(binding?.handoffId, 'native-model-usage-handoff-id', 80);
    const sessionId = requiredText(binding?.sessionId, 'native-model-usage-session-id', 120);
    const requestId = requiredText(binding?.requestId, 'native-model-usage-request-id', 120);
    const authorizationId = requiredText(binding?.authorizationId, 'native-model-usage-authorization-id', 120);
    const provider = requiredText(binding?.provider, 'native-model-usage-provider', 120);
    const model = requiredText(binding?.model, 'native-model-usage-model', 160);
    const modelRequest = binding?.modelRequest;
    if (!Number.isSafeInteger(modelRequest) || modelRequest < 1) throw new Error('invalid-native-model-usage-request-number');
    const queuedMs = Number.isFinite(modelQueueMilliseconds) && modelQueueMilliseconds >= 0
      && modelQueueMilliseconds <= Number.MAX_SAFE_INTEGER ? modelQueueMilliseconds : null;
    return this.transaction(() => {
      const current = this.db.prepare(`SELECT execution_status,execution_session_id,execution_request_id,
        execution_prompt_intent_authorization_id,execution_prompt_intent_session_id,execution_prompt_intent_request_id
        FROM workbench_handoffs WHERE id=?`).get(handoffId);
      const grant = this.db.prepare(`SELECT model_requests,provider_id,model_id FROM workbench_native_text_authorizations
        WHERE handoff_id=? AND authorization_id=?`).get(handoffId, authorizationId);
      if (!current || !['starting','running'].includes(current.execution_status)
        || current.execution_session_id !== sessionId || current.execution_request_id !== requestId
        || current.execution_prompt_intent_authorization_id !== authorizationId
        || current.execution_prompt_intent_session_id !== sessionId || current.execution_prompt_intent_request_id !== requestId
        || !grant || grant.model_requests < modelRequest || grant.provider_id !== provider || grant.model_id !== model) return false;
      const existing = this.db.prepare('SELECT handoff_id,session_id,request_id,authorization_id,model_request,provider_id,model_id FROM workbench_native_model_usage_receipts WHERE attempt_id=?').get(attempt);
      if (existing) return existing.handoff_id === handoffId && existing.session_id === sessionId && existing.request_id === requestId
        && existing.authorization_id === authorizationId && existing.model_request === modelRequest
        && existing.provider_id === provider && existing.model_id === model;
      this.db.prepare(`INSERT INTO workbench_native_model_usage_receipts
        (attempt_id,handoff_id,session_id,request_id,authorization_id,model_request,provider_id,model_id,usage_status,finish_status,created_at,model_queue_ms)
        VALUES(?,?,?,?,?,?,?,?, 'pending','pending',?,?)`).run(attempt, handoffId, sessionId, requestId, authorizationId, modelRequest,
        provider, model, new Date().toISOString(), queuedMs);
      return true;
    });
  }

  recordNativeModelUsageChunk(attemptId, usage) {
    const attempt = requiredText(attemptId, 'native-model-usage-attempt-id', 120);
    const normalized = normalizeDshStreamUsage(usage);
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT usage_status,finish_status,usage_chunks FROM workbench_native_model_usage_receipts
        WHERE attempt_id=?`).get(attempt);
      if (!row || row.finish_status !== 'pending') return false;
      if (row.usage_chunks > 0) {
        this.db.prepare(`UPDATE workbench_native_model_usage_receipts SET usage_status='ambiguous',usage_chunks=usage_chunks+1,
          usage_json=NULL,observed_at=NULL WHERE attempt_id=? AND finish_status='pending'`).run(attempt);
        return true;
      }
      if (!normalized) {
        this.db.prepare(`UPDATE workbench_native_model_usage_receipts SET usage_status='invalid',usage_chunks=1,
          usage_json=NULL,observed_at=NULL WHERE attempt_id=? AND finish_status='pending'`).run(attempt);
        return true;
      }
      this.db.prepare(`UPDATE workbench_native_model_usage_receipts SET usage_status='reported',usage_chunks=1,
        usage_json=?,observed_at=? WHERE attempt_id=? AND finish_status='pending'`)
        .run(JSON.stringify(normalized), new Date().toISOString(), attempt);
      return true;
    });
  }

  finishNativeModelUsageAttempt(attemptId, { finish = 'unknown', trackingError = false, observedMilliseconds } = {}) {
    const attempt = requiredText(attemptId, 'native-model-usage-attempt-id', 120);
    if (!['completed','error','aborted','unknown'].includes(finish) || typeof trackingError !== 'boolean') {
      throw new Error('invalid-native-model-usage-finish');
    }
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT usage_status,finish_status,usage_json FROM workbench_native_model_usage_receipts
        WHERE attempt_id=?`).get(attempt);
      if (!row) return false;
      if (row.finish_status !== 'pending') {
        return row.finish_status === finish && (!trackingError || row.usage_status === 'recording-error');
      }
      const usageStatus = trackingError ? 'recording-error' : row.usage_status === 'pending' ? 'missing' : row.usage_status;
      const usageJson = trackingError || usageStatus !== 'reported' ? null : row.usage_json;
      const observedStreamMilliseconds = finish === 'completed' && !trackingError
        && validObservedStreamMilliseconds(observedMilliseconds) ? observedMilliseconds : null;
      const changed = this.db.prepare(`UPDATE workbench_native_model_usage_receipts SET usage_status=?,usage_json=?,
        finish_status=?,finished_at=?,observed_stream_ms=? WHERE attempt_id=? AND finish_status='pending'`)
        .run(usageStatus, usageJson, finish, new Date().toISOString(), observedStreamMilliseconds, attempt);
      return Number(changed.changes) === 1;
    });
  }

  failHandoffExecution(id, error, status = 'failed', diagnostic = null, expectedBinding = null) {
    if (!['failed', 'interrupted'].includes(status)) throw new Error('invalid-execution-status');
    if (expectedBinding !== null && (!expectedBinding || typeof expectedBinding.sessionId !== 'string' || typeof expectedBinding.requestId !== 'string')) {
      throw new Error('invalid-execution-binding');
    }
    const message = typeof error === 'string' ? error.slice(0, 1000) : String(error?.message ?? error).slice(0, 1000);
    const normalized = normalizeExecutionDiagnostic(diagnostic);
    return this.transaction(() => {
      const update = expectedBinding
        ? this.db.prepare(`UPDATE workbench_handoffs SET execution_status=?, execution_error=?, execution_diagnostic_json=?, execution_completed_at=?
          WHERE id=? AND execution_session_id=? AND execution_request_id=? AND execution_status IN ('starting','running','interrupted')`)
          .run(status, message, normalized ? JSON.stringify(normalized) : null, new Date().toISOString(), id, expectedBinding.sessionId, expectedBinding.requestId)
        : this.db.prepare("UPDATE workbench_handoffs SET execution_status=?, execution_error=?, execution_diagnostic_json=?, execution_completed_at=? WHERE id=? AND execution_status IN ('starting','running','interrupted')")
          .run(status, message, normalized ? JSON.stringify(normalized) : null, new Date().toISOString(), id);
      if (Number(update.changes) === 1 && status === 'failed') {
        this.db.prepare("UPDATE workbench_execution_queue SET state='done', pause_reason=NULL WHERE handoff_id=? AND state='claimed'").run(id);
        if (normalized?.code === 'RATE_LIMIT') {
          this.db.prepare(`UPDATE workbench_execution_queue SET state='queued_paused', pause_reason='模型请求频率超限；需用户明确继续'
            WHERE state='queued'`).run();
        }
      }
      if (Number(update.changes) === 1) this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status=?,updated_at=?
        WHERE target_handoff_id=? AND status IN ('starting','running','unknown')`)
        .run(status === 'interrupted' ? 'unknown' : 'failed', new Date().toISOString(), id);
      return this.getHandoff(id);
    });
  }

  retireContinuationApprovalForCapturedResult(receiptId) {
    this.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='cancelled',updated_at=?
      WHERE status='approved' AND superseded_by_receipt_id IS NULL AND target_session_id IS NULL AND target_request_id IS NULL
        AND (handoff_id,employee_id,from_session_id,from_request_id) = (
          SELECT handoff_id,employee_id,session_id,request_id FROM workbench_owner_task_continuation_result_receipts WHERE receipt_id=?
        )`).run(new Date().toISOString(), receiptId);
  }

  getNativeReviewResultSummaryLimit(id, sessionId, requestId) {
    const authorization = this.getNativeTextAuthorization(id);
    const review = authorization?.goalWorkflowStage;
    if (review?.role !== 'reviewer' || review.finalTextReview !== true || review.handoffId !== id || authorization.grantHandoffId !== id) return null;
    const binding = this.getHandoff(id)?.execution;
    if (!sessionId || !requestId || binding?.sessionId !== sessionId || binding.requestId !== requestId
      || binding.promptIntentAuthorizationId !== authorization.authorizationId
      || binding.promptIntentSessionId !== sessionId || binding.promptIntentRequestId !== requestId) return null;
    const row = this.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(review.rootHandoffId);
    const step = row && JSON.parse(row.workflow_json).steps.find(item => item.id === review.stepId);
    if (!step || step.status !== 'submitted' || step.attempt !== review.attempt) return null;
    // JSON escaping can take six wire characters per stored character. Include the fixed fields for each frozen item.
    const checks = step.acceptanceItems ?? [];
    return 128 + 6 * GOAL_WORKFLOW_REVIEW_NOTE_LIMIT
      + checks.reduce((size, item) => size + 128 + 6 * (item.id.length + GOAL_WORKFLOW_REVIEW_EVIDENCE_LIMIT), 0);
  }

  completeHandoffExecution(id, sessionId, result, expectedRequestId = null, { ownerReviewedSourceEvidence = null } = {}) {
    this.assertNotReservedReviewReworkHandoff(id);
    const handoff = this.getHandoff(id);
    if (!handoff) throw new Error('handoff-not-found');
    if (handoff.execution.sessionId !== sessionId) throw new Error('handoff-execution-session-mismatch');
    if (expectedRequestId !== null && handoff.execution.requestId !== expectedRequestId) throw new Error('handoff-execution-request-mismatch');
    if (handoff.execution.status === 'completed' && !ownerReviewedSourceEvidence) return handoff;
    if (!['starting', 'running', 'interrupted'].includes(handoff.execution.status)
      && !(handoff.execution.status === 'completed' && ownerReviewedSourceEvidence)) throw new Error('handoff-not-running');
    if (ownerReviewedSourceEvidence && (!['interrupted', 'completed'].includes(handoff.execution.status)
      || ownerReviewedSourceEvidence.handoffId !== id || ownerReviewedSourceEvidence.employeeId !== handoff.agentId
      || ownerReviewedSourceEvidence.sessionId !== sessionId || ownerReviewedSourceEvidence.requestId !== handoff.execution.requestId
      || expectedRequestId !== handoff.execution.requestId || !/^[a-f0-9]{64}$/.test(ownerReviewedSourceEvidence.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(ownerReviewedSourceEvidence.originalTurnDigest ?? '')
      || !Number.isSafeInteger(ownerReviewedSourceEvidence.terminalSeq) || !Number.isSafeInteger(ownerReviewedSourceEvidence.snapshotCursor))) {
      throw new Error('owner-reviewed-result-evidence-invalid');
    }
    if (Object.keys(result).some((key) => !['summary', 'metrics'].includes(key))) throw new Error('invalid-execution-result');
    const summary = requiredText(result.summary, 'result-summary', this.getNativeReviewResultSummaryLimit(id, sessionId, expectedRequestId)
      ?? handoffResultSummaryLimit(handoff.snapshot));
    if (!Array.isArray(result.metrics)) throw new Error('invalid-result-metrics');
    if (handoff.snapshot?.purpose === 'query' && result.metrics.length > 0) throw new Error('query-metric-write-forbidden');
    if (handoff.snapshot?.archiveRecovery && result.metrics.length > 0) throw new Error('archive-recovery-metric-write-forbidden');
    const workflowContinuationSchema = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get();
    if (workflowContinuationSchema && this.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id)
      && result.metrics.length > 0) throw new Error('goal-workflow-continuation-metric-write-forbidden');
    const controlledSchema = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get();
    const controlled = controlledSchema && this.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(id)
      || this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_unassigned_target_attribution_handoffs'").get()
        && this.db.prepare('SELECT 1 FROM workbench_unassigned_target_attribution_handoffs WHERE handoff_id=? LIMIT 1').get(id);
    if (controlled && result.metrics.length > 0) throw new Error('ceo-controlled-metrics-write-forbidden');
    const snapshotMetrics = new Map((handoff.snapshot.card?.metrics ?? []).map((metric) => [metric.id, metric]));
    const seen = new Set();
    for (const item of result.metrics) {
      if (!item || !snapshotMetrics.has(item.id) || seen.has(item.id) || !isValidMetricValue(item.value)) throw new Error('invalid-result-metric');
      if (Object.keys(item).some((key) => !['id', 'value', 'period'].includes(key))) throw new Error('invalid-result-metric');
      if (item.period !== undefined && (typeof item.period !== 'string' || item.period.length > 120)) throw new Error('invalid-result-metric');
      seen.add(item.id);
    }
    const normalized = { version: 1, summary, metrics: result.metrics.map(({ id: metricId, value, period }) => ({ id: metricId, value, period: typeof period === 'string' ? period.slice(0, 120) : snapshotMetrics.get(metricId).period })) };
    const at = new Date().toISOString();
    return this.transaction(() => {
      const currentHandoff = this.getHandoff(id);
      if (!currentHandoff || currentHandoff.execution.sessionId !== sessionId
        || expectedRequestId !== null && currentHandoff.execution.requestId !== expectedRequestId) throw new Error('handoff-execution-binding-mismatch');
      const alreadyCompleted = currentHandoff.execution.status === 'completed';
      const resultDigest = ownerReviewedSourceEvidence
        ? createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex') : null;
      if (alreadyCompleted && !ownerReviewedSourceEvidence) return currentHandoff;
      if (!alreadyCompleted && !['starting', 'running', 'interrupted'].includes(currentHandoff.execution.status)) throw new Error('handoff-not-running');
      if (ownerReviewedSourceEvidence && (!['interrupted', 'completed'].includes(currentHandoff.execution.status)
        || currentHandoff.execution.sessionId !== sessionId || currentHandoff.execution.requestId !== ownerReviewedSourceEvidence.requestId
        || (alreadyCompleted
          ? JSON.stringify(currentHandoff.execution.result) !== JSON.stringify(normalized)
          : currentHandoff.execution.result !== null)
        || this.getExecutionSourceId(id, currentHandoff.execution.requestId, sessionId) !== null)) {
        throw new Error('owner-reviewed-result-source-changed');
      }
      const recoveryAssignment = ownerReviewedSourceEvidence?.managedSessionRecovery ?? null;
      const managedAssignment = ownerReviewedSourceEvidence
        ? this.getManagedSessionReuseForHandoff(id) : null;
      if (ownerReviewedSourceEvidence && (managedAssignment
        ? !recoveryAssignment || managedAssignment.assignmentId !== recoveryAssignment.assignmentId
          || managedAssignment.grantId !== recoveryAssignment.grantId
          || managedAssignment.status !== 'unknown' && !(alreadyCompleted && managedAssignment.status === 'completed')
          || managedAssignment.sourceSessionId !== sessionId
          || managedAssignment.targetNativeAuthorizationId !== recoveryAssignment.nativeAuthorizationId
        : recoveryAssignment !== null)) throw new Error('owner-reviewed-result-managed-session-binding-stale');
      if (alreadyCompleted && ownerReviewedSourceEvidence) {
        const at = new Date().toISOString();
        const receipt = this.db.prepare(`INSERT INTO workbench_owner_task_continuation_result_receipts
          (receipt_id,handoff_id,employee_id,session_id,request_id,terminal_seq,terminal_reason,terminal_turn_json,snapshot_cursor,
            source_evidence_digest,original_turn_digest,result_digest,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ownerReviewedSourceEvidence.receiptId, id, ownerReviewedSourceEvidence.employeeId,
          sessionId, ownerReviewedSourceEvidence.requestId, ownerReviewedSourceEvidence.terminalSeq, ownerReviewedSourceEvidence.terminalReason,
          JSON.stringify(ownerReviewedSourceEvidence.terminalTurn), ownerReviewedSourceEvidence.snapshotCursor,
          ownerReviewedSourceEvidence.sourceEvidenceDigest, ownerReviewedSourceEvidence.originalTurnDigest,
          resultDigest, at);
        if (Number(receipt.changes) !== 1) throw new Error('owner-reviewed-result-receipt-conflict');
        this.retireContinuationApprovalForCapturedResult(ownerReviewedSourceEvidence.receiptId);
        if (recoveryAssignment && managedAssignment.status === 'unknown') {
          const sealed = this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='completed',updated_at=?
            WHERE assignment_id=? AND grant_id=? AND target_handoff_id=? AND source_session_id=?
              AND target_native_authorization_id=? AND status='unknown'`).run(at, recoveryAssignment.assignmentId,
            recoveryAssignment.grantId, id, sessionId, recoveryAssignment.nativeAuthorizationId);
          if (Number(sealed.changes) !== 1) throw new Error('owner-reviewed-result-managed-session-cas-conflict');
        }
        return currentHandoff;
      }
      if (currentHandoff.snapshot?.purpose === 'query' && result.metrics.length > 0) throw new Error('query-metric-write-forbidden');
      if (currentHandoff.snapshot?.archiveRecovery && result.metrics.length > 0) throw new Error('archive-recovery-metric-write-forbidden');
      if (workflowContinuationSchema && this.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id)
        && result.metrics.length > 0) throw new Error('goal-workflow-continuation-metric-write-forbidden');
      const pendingGovernance = this.db.prepare(`SELECT 1 FROM workbench_agent_session_governance_events
        WHERE task_id=? AND session_id=? AND status!='resolved' LIMIT 1`).get(id, sessionId);
      const pendingSwitch = this.db.prepare(`SELECT 1 FROM workbench_agent_session_switch_intents
        WHERE task_id=? AND status IN ('requested','ready','blocked','draining')
          AND (from_session_id=? OR target_session_id=?) LIMIT 1`).get(id, sessionId, sessionId);
      if (pendingGovernance || pendingSwitch) throw new Error('execution-session-governance-pending');
      const updates = normalized.metrics.map((item) => {
        const expected = snapshotMetrics.get(item.id);
        const current = this.db.prepare('SELECT * FROM workbench_metrics WHERE id=? AND card_id=?').get(item.id, handoff.cardId);
        if (!current || !matchesMetricBaseline(current, expected)) {
          throw new Error('execution-metric-conflict');
        }
        return { ...item, sourceLabel: `Agent回写 · ${sessionId} · ${at}`.slice(0, 120) };
      });
      for (const item of updates) {
        const current = this.db.prepare('SELECT * FROM workbench_metrics WHERE id=? AND card_id=?').get(item.id, handoff.cardId);
        appendMetricHistory(this.db, current, at);
        const update = this.db.prepare(`UPDATE workbench_metrics SET value=?, period=?, source='agent', source_label=?, updated_at=? WHERE id=? AND card_id=?`)
          .run(item.value, item.period, item.sourceLabel, at, item.id, handoff.cardId);
        if (Number(update.changes) !== 1) throw new Error('execution-metric-not-found');
      }
      const terminal = expectedRequestId === null
        ? this.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed', execution_error=NULL, execution_diagnostic_json=NULL,
          execution_result_json=?, execution_completed_at=? WHERE id=? AND execution_session_id=? AND execution_status IN ('starting','running','interrupted')`)
          .run(JSON.stringify(normalized), at, id, sessionId)
        : this.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed', execution_error=NULL, execution_diagnostic_json=NULL,
          execution_result_json=?, execution_completed_at=? WHERE id=? AND execution_session_id=? AND execution_request_id=? AND execution_status IN ('starting','running','interrupted')`)
          .run(JSON.stringify(normalized), at, id, sessionId, expectedRequestId);
      if (Number(terminal.changes) !== 1) throw new Error('handoff-not-running');
      if (ownerReviewedSourceEvidence) {
        const receipt = this.db.prepare(`INSERT INTO workbench_owner_task_continuation_result_receipts
          (receipt_id,handoff_id,employee_id,session_id,request_id,terminal_seq,terminal_reason,terminal_turn_json,snapshot_cursor,
            source_evidence_digest,original_turn_digest,result_digest,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ownerReviewedSourceEvidence.receiptId, id, ownerReviewedSourceEvidence.employeeId,
          sessionId, ownerReviewedSourceEvidence.requestId, ownerReviewedSourceEvidence.terminalSeq, ownerReviewedSourceEvidence.terminalReason,
          JSON.stringify(ownerReviewedSourceEvidence.terminalTurn), ownerReviewedSourceEvidence.snapshotCursor,
          ownerReviewedSourceEvidence.sourceEvidenceDigest, ownerReviewedSourceEvidence.originalTurnDigest,
          resultDigest, at);
        if (Number(receipt.changes) !== 1) throw new Error('owner-reviewed-result-receipt-conflict');
        this.retireContinuationApprovalForCapturedResult(ownerReviewedSourceEvidence.receiptId);
        if (recoveryAssignment) {
          const sealed = this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='completed',updated_at=?
            WHERE assignment_id=? AND grant_id=? AND target_handoff_id=? AND source_session_id=?
              AND target_native_authorization_id=? AND status='unknown'`).run(at, recoveryAssignment.assignmentId,
            recoveryAssignment.grantId, id, sessionId, recoveryAssignment.nativeAuthorizationId);
          if (Number(sealed.changes) !== 1) throw new Error('owner-reviewed-result-managed-session-cas-conflict');
        }
      }
      this.db.prepare("UPDATE workbench_execution_queue SET state='done', pause_reason=NULL WHERE handoff_id=? AND state='claimed'").run(id);
      this.db.prepare(`UPDATE workbench_managed_session_reuse_assignments SET status='completed',updated_at=?
        WHERE target_handoff_id=? AND status IN ('starting','running')`).run(at, id);
      this.db.prepare("UPDATE workbench_agent_session_records SET stage='terminal',last_used_at=?,terminal_at=? WHERE session_id=?")
        .run(at, at, sessionId);
      return this.getHandoff(id);
    });
  }

  getMobileSharingPreview() {
    const ownsTransaction = !this.db.isTransaction;
    if (ownsTransaction) this.db.exec('BEGIN DEFERRED');
    try {
      const limit = 100;
      const rows = this.db.prepare(`SELECT h.id,h.card_id,h.agent_id,h.created_at,
        h.execution_session_id,h.execution_request_id,h.execution_started_at,h.execution_completed_at,
        h.execution_telemetry_json,h.execution_prompt_intent_at,h.execution_prompt_intent_authorization_id,
        h.execution_prompt_intent_session_id,h.execution_prompt_intent_request_id,
        CASE WHEN COALESCE(h.execution_status,'pending')='pending' AND q.state IN ('queued','queued_paused','cancelled')
          THEN q.state ELSE COALESCE(h.execution_status,'pending') END AS mobile_execution_status,
        q.state AS queue_state,q.requested_at AS queue_requested_at,c.title AS card_title,a.name AS agent_name,
        ${CURRENT_NATIVE_AUTHORIZATION_SQL} AS current_native_text_authorization_id
        FROM workbench_handoffs h LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id
        LEFT JOIN workbench_cards c ON c.id=h.card_id LEFT JOIN agents a ON a.id=h.agent_id
        ORDER BY CASE WHEN mobile_execution_status IN ('pending','queued','queued_paused','starting','running','interrupted')
          THEN 0 ELSE 1 END,h.created_at DESC,h.id LIMIT ?`).all(limit + 1);
      const selected = rows.slice(0, limit);
      const handoffs = selected.map((row) => {
        let saved;
        try { saved = row.execution_telemetry_json ? JSON.parse(row.execution_telemetry_json) : null; } catch { saved = null; }
        const sessionId = row.execution_session_id ?? null;
        const requestId = row.execution_request_id ?? null;
        const telemetry = saved?.sessionId === sessionId && saved?.requestId === requestId ? {
          version: 1, sessionId, requestId, requestStartedAt: saved.requestStartedAt ?? null,
          firstVisibleAt: saved.firstVisibleAt ?? null, tokenUsage: saved.tokenUsage ?? null,
        } : null;
        const promptMatches = row.execution_prompt_intent_at && row.execution_prompt_intent_session_id === sessionId
          && row.execution_prompt_intent_request_id === requestId
          && row.execution_prompt_intent_authorization_id === row.current_native_text_authorization_id;
        return { id: row.id, cardId: row.card_id, agentId: row.agent_id, createdAt: row.created_at,
          execution: { status: row.mobile_execution_status, sessionId, requestId,
            startedAt: row.execution_started_at ?? null, completedAt: row.execution_completed_at ?? null,
            queue: row.queue_state ? { requestedAt: row.queue_requested_at } : null, telemetry,
            promptIntentAuthorizationId: promptMatches ? row.execution_prompt_intent_authorization_id : null } };
      });
      this.attachNativeModelUsage(handoffs);
      const snapshot = projectMobileStatusSnapshot({
        cards: selected.map((row) => ({ id: row.card_id, title: row.card_title })),
        agents: selected.map((row) => ({ id: row.agent_id, name: row.agent_name })), handoffs,
      }, { asOf: new Date().toISOString() });
      return { mode: 'local-preview-only', snapshot, coverage: { limit, hasMore: rows.length > limit } };
    } finally {
      if (ownsTransaction) this.db.exec('ROLLBACK');
    }
  }

  listPatrolHandoffFacts() {
    return this.db.prepare(`SELECT h.id,h.goal,h.execution_status,h.execution_session_id,h.execution_request_id,h.execution_source_id,
      q.state AS queue_state,q.pause_reason,
      p.status AS slot_park_status,p.session_id AS slot_park_session_id,p.request_id AS slot_park_request_id,p.version AS slot_park_version
      FROM workbench_handoffs h LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id
      LEFT JOIN workbench_execution_slot_parks p ON p.handoff_id=h.id
      ORDER BY h.created_at DESC`).all().map((row) => ({
      id: row.id, goal: row.goal, status: handoffExecutionStatus(row), queueState: row.queue_state,
      pauseReason: row.pause_reason ?? null,
      parkVersion: row.slot_park_status === 'parked' && hasCurrentExecutionSlotPark(row) ? Number(row.slot_park_version) : null,
    }));
  }

  listHandoffs({ onInvalidJson = null, includeNativeUsage = true, cardId, agentId, handoffIds, persistedExecutionStatuses,
    compactResults = false, fullResultCardId, fullResultHandoffIds, visibleOnly = false } = {}) {
    const handoffs = [];
    const clauses = [];
    const bindings = [];
    if (visibleOnly) clauses.push(taskArchiveFilter(this.db, 'handoff', 'h.id'));
    if (cardId !== undefined) { clauses.push('h.card_id IS ?'); bindings.push(cardId); }
    if (agentId !== undefined) { clauses.push('h.agent_id=?'); bindings.push(agentId); }
    if (handoffIds !== undefined) {
      if (!handoffIds.length) return handoffs;
      clauses.push('h.id IN (SELECT value FROM json_each(?))');
      bindings.push(JSON.stringify(handoffIds));
    }
    if (persistedExecutionStatuses !== undefined) {
      clauses.push('h.execution_status IN (SELECT value FROM json_each(?))');
      bindings.push(JSON.stringify(persistedExecutionStatuses));
    }
    const scope = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const statement = this.db.prepare(`${HANDOFF_SELECT}${scope} ORDER BY h.created_at DESC`);
    const readCachedSummary = compactResults ? cachedReviewSummaryFor(this) : null;
    const decode = (row) => {
      let handoff;
      try {
        const needsFullResult = fullResultHandoffIds ? fullResultHandoffIds.has(row.id)
          : fullResultCardId !== undefined && row.card_id === fullResultCardId;
        const summary = needsFullResult ? undefined : readCachedSummary?.(row);
        handoff = toHandoff(row, summary === undefined ? undefined : { summary });
      } catch (error) {
        if (!(error instanceof SyntaxError) || !onInvalidJson) throw error;
        onInvalidJson({ handoffId: row.id, goal: row.goal, cardId: row.card_id, agentId: row.agent_id });
        return;
      }
      handoffs.push(handoff);
    };
    if (!bindings.length && typeof statement.setReturnArrays === 'function' && typeof statement.columns === 'function') {
      // Full history scans can reuse one field-name view instead of allocating a named object per result.
      statement.setReturnArrays(true);
      let values;
      const row = Object.create(null);
      for (const [index, { name }] of statement.columns().entries()) {
        Object.defineProperty(row, name, { get: () => values[index] });
      }
      for (values of statement.all(...bindings)) decode(row);
    } else {
      for (const row of statement.all(...bindings)) decode(row);
    }
    return includeNativeUsage ? this.attachNativeModelUsage(handoffs) : handoffs;
  }

  listAgentSessionUsages(agentId, { unreadableHandoffIds = null, taskId, taskIds, statuses, cardId, sessionId } = {}) {
    if (agentId !== undefined && (typeof agentId !== 'string' || !agentId.trim() || agentId.length > 240)) {
      throw new Error('invalid-agent-session-usage-agent-id');
    }
    if (taskIds?.length === 0) return [];
    const taskScope = taskId === undefined ? '' : ' AND h.id=?';
    const tasksScope = taskIds === undefined ? '' : ' AND h.id IN (SELECT value FROM json_each(?))';
    const statusScope = statuses === undefined ? '' : ' AND h.execution_status IN (SELECT value FROM json_each(?))';
    const cardScope = cardId === undefined ? '' : ' AND h.card_id IS ?';
    const sessionScope = sessionId === undefined ? '' : ' AND h.execution_session_id=?';
    const bindings = [agentId ?? null, agentId ?? null];
    if (taskId !== undefined) bindings.push(taskId);
    if (taskIds !== undefined) bindings.push(JSON.stringify(taskIds));
    if (statuses !== undefined) bindings.push(JSON.stringify(statuses));
    if (cardId !== undefined) bindings.push(cardId);
    if (sessionId !== undefined) bindings.push(sessionId);
    const rows = this.db.prepare(`SELECT h.agent_id AS employeeId, h.id AS taskId,
      h.execution_session_id AS sessionId, h.execution_request_id AS requestId,
      h.execution_model_selection_json AS modelSelection, h.execution_status AS status,
      h.execution_started_at AS startedAt
      FROM workbench_handoffs h
      WHERE h.execution_session_id IS NOT NULL AND h.execution_request_id IS NOT NULL
        AND h.execution_source_id IS NULL AND (? IS NULL OR h.agent_id=?)${taskScope}${tasksScope}${statusScope}${cardScope}${sessionScope}
      ORDER BY h.execution_started_at DESC, h.id`).all(...bindings);
    const readableRows = unreadableHandoffIds?.size ? rows.filter((row) => !unreadableHandoffIds.has(row.taskId)) : rows;
    return readableRows.map((row) => ({
      ...row,
      sessionStatus: row.modelSelection ? 'created' : 'assigned_unverified',
      modelSelection: row.modelSelection ? JSON.parse(row.modelSelection) : null,
    }));
  }

  listReviewRequests(options) { return listReviewRequests(this, options); }

  listPatrolExecutionPermissionFacts() {
    return this.db.prepare(`SELECT id, handoff_id AS handoffId, status
      FROM workbench_execution_permission_requests WHERE status='recorded_unverified'
      ORDER BY created_at DESC, id`).all();
  }

  listExecutionPermissionRequests({ summary = false, cardId, handoffId, handoffIds } = {}) {
    if (handoffIds?.length === 0) return [];
    const requestColumns = summary ? 'r.id, r.handoff_id, r.status, r.created_at' : 'r.*';
    const filters = [];
    const bindings = [];
    if (cardId !== undefined) {
      filters.push('r.handoff_id IN (SELECT id FROM workbench_handoffs WHERE card_id IS ?)');
      bindings.push(cardId);
    }
    if (handoffId !== undefined) {
      filters.push('r.handoff_id=?');
      bindings.push(handoffId);
    }
    if (handoffIds !== undefined) {
      filters.push('r.handoff_id IN (SELECT value FROM json_each(?))');
      bindings.push(JSON.stringify(handoffIds));
    }
    const scope = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const requests = this.db.prepare(`SELECT ${requestColumns} FROM workbench_execution_permission_requests r${scope}
      ORDER BY r.created_at DESC, r.id`).all(...bindings);
    if (!requests.length) return [];
    const grantColumns = summary ? 'g.handoff_id, g.permission_request_id, g.expires_at' : 'g.*';
    const grants = this.db.prepare(`SELECT ${grantColumns}
      FROM workbench_execution_permission_requests r
      INNER JOIN workbench_execution_permission_grants g ON g.rowid=(
        SELECT latest.rowid FROM workbench_execution_permission_grants latest
        WHERE latest.handoff_id=r.handoff_id AND latest.permission_request_id=r.id
        ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1
      )${scope}`).all(...bindings);
    const grantByRequest = new Map(grants.map((row) => [JSON.stringify([row.handoff_id, row.permission_request_id]),
      summary ? { expiresAt: row.expires_at, expired: row.expires_at <= Date.now() } : toExecutionPermissionGrant(row)]));
    return requests.map((row) => ({
      ...(summary ? { id: row.id, handoffId: row.handoff_id, status: row.status, createdAt: row.created_at }
        : toExecutionPermissionRequest(row)),
      grant: grantByRequest.get(JSON.stringify([row.handoff_id, row.id])) ?? null,
    }));
  }

  getExecutionPermissionRequest(handoffId, permissionRequestId) {
    const row = this.db.prepare('SELECT * FROM workbench_execution_permission_requests WHERE id=? AND handoff_id=?')
      .get(permissionRequestId, handoffId);
    return row ? { ...toExecutionPermissionRequest(row), grant: this.getExecutionPermissionGrant(handoffId, permissionRequestId) } : null;
  }

  getExecutionPermissionGrant(handoffId, permissionRequestId, grantId = null) {
    const row = this.db.prepare(`SELECT * FROM workbench_execution_permission_grants
      WHERE handoff_id=? AND permission_request_id=? AND (? IS NULL OR grant_id=?)
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(handoffId, permissionRequestId, grantId, grantId);
    if (!row) return null;
    return toExecutionPermissionGrant(row);
  }

  getExecutionPermissionApprovalReceipt({ handoffId, permissionRequestId, selectionId, expectedPreviewDigest, expiresAt }) {
    const grant = this.getExecutionPermissionGrant(handoffId, permissionRequestId, selectionId);
    if (!grant) return null;
    if (grant.expiresAt !== expiresAt || executionPermissionApprovalDigest(grant) !== expectedPreviewDigest) {
      throw new Error('execution-permission-approval-replay-mismatch');
    }
    return grant;
  }

  hasCurrentOsExecutionGrant(handoffId) {
    return Boolean(this.db.prepare(`SELECT 1 FROM workbench_execution_permission_grants
      WHERE handoff_id=? AND status IN ('active','consumed') LIMIT 1`).get(handoffId));
  }

  getExecutionPermissionApprovalPreview({ handoffId, permissionRequestId, projectRoot } = {}) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    if (typeof this.osExecutionPlanResolver !== 'function') throw new Error('os-execution-plan-resolver-unavailable');
    const handoff = this.getHandoff(requiredText(handoffId, 'handoff-id', 120));
    if (!handoff || handoff.execution.status !== 'pending' || handoff.execution.queue) throw new Error('execution-permission-approval-requires-unstarted-handoff');
    const action = this.db.prepare('SELECT * FROM workbench_os_action_proposals WHERE child_handoff_id=?').get(handoff.id);
    if (action) {
      const source = this.getHandoff(action.source_handoff_id);
      if (!source || source.execution.status !== 'completed' || source.agentId !== action.source_agent_id
        || action.revoked_at
        || source.execution.sessionId !== action.source_session_id || source.execution.requestId !== action.source_request_id
        || createHash('sha256').update(JSON.stringify(source.snapshot), 'utf8').digest('hex') !== action.source_snapshot_digest) {
        throw new Error('os-action-source-not-currently-completed');
      }
    }
    if (this.getNativeTextAuthorizationPreflight?.(handoff.id)?.current === true) throw new Error('os-execution-on-native-authorized-handoff-unsupported');
    const row = this.db.prepare('SELECT * FROM workbench_execution_permission_requests WHERE id=? AND handoff_id=?')
      .get(requiredText(permissionRequestId, 'permission-request-id', 120), handoff.id);
    if (!row || row.status !== 'recorded_unverified') throw new Error('execution-permission-request-unavailable');
    if (action && row.id !== action.permission_request_id) throw new Error('os-action-proposal-scope-binding-changed');
    const scope = prepareExecutionPermissionScope({ handoffId: row.handoff_id, tools: JSON.parse(row.tools_json),
      terminalCommands: JSON.parse(row.terminal_commands_json ?? '[]'), directories: JSON.parse(row.directories_json),
      domains: JSON.parse(row.domains_json), sideEffects: JSON.parse(row.side_effects_json) });
    if (scope.terminalCommands.length !== 1 || !scope.tools.includes('terminal')) throw new Error('os-runner-requires-one-exact-command');
    const snapshotDigest = createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex');
    const plan = this.osExecutionPlanResolver(scope, projectRoot);
    const previewDigest = executionPermissionApprovalDigest({ handoffId: handoff.id, permissionRequestId: row.id,
      snapshotDigest, scopeSignature: row.scope_signature, planDigest: plan.planDigest });
    return { handoffId: handoff.id, permissionRequestId: row.id, handoffGoal: row.handoff_goal,
      scope, scopeSignature: row.scope_signature, snapshotDigest, previewDigest,
      runnerId: plan.runnerId, policySignature: plan.policySignature, hostPlatform: plan.hostPlatform,
      projectRoot: plan.projectRoot, directories: plan.directories, command: plan.command, planDigest: plan.planDigest };
  }

  approveExecutionPermissionRequest({ handoffId, permissionRequestId, projectRoot, expectedPreviewDigest, expiresAt, confirmed, grantId = randomUUID() } = {}) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    if (confirmed !== true || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 8 * 60 * 60 * 1000) {
      throw new Error('execution-permission-approval-invalid');
    }
    return this.transaction(() => {
      const preview = this.getExecutionPermissionApprovalPreview({ handoffId, permissionRequestId, projectRoot });
      if (preview.previewDigest !== expectedPreviewDigest) throw new Error('execution-permission-approval-preview-stale');
      const existing = this.db.prepare(`SELECT status FROM workbench_execution_permission_grants
        WHERE permission_request_id=? AND status IN ('active','consumed')`).get(preview.permissionRequestId);
      if (existing) throw new Error('execution-permission-grant-already-active');
      const handoffGrant = this.db.prepare(`SELECT grant_id FROM workbench_execution_permission_grants
        WHERE handoff_id=? AND status IN ('active','consumed')`).get(preview.handoffId);
      if (handoffGrant) throw new Error('execution-permission-handoff-grant-already-active');
      const createdAt = new Date().toISOString();
      this.db.prepare(`INSERT INTO workbench_execution_permission_grants
        (grant_id,handoff_id,permission_request_id,snapshot_digest,scope_signature,runner_id,policy_signature,host_platform,project_root,plan_digest,expires_at,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'active',?)`).run(grantId, preview.handoffId, preview.permissionRequestId,
        preview.snapshotDigest, preview.scopeSignature, preview.runnerId, preview.policySignature, preview.hostPlatform,
        preview.projectRoot, preview.planDigest, expiresAt, createdAt);
      return this.getExecutionPermissionGrant(preview.handoffId, preview.permissionRequestId, grantId);
    });
  }

  revokeExecutionPermissionGrant({ handoffId, permissionRequestId, grantId, confirmed } = {}) {
    if (confirmed !== true) throw new Error('execution-permission-revoke-confirmation-required');
    handoffId = requiredText(handoffId, 'handoff-id', 120);
    permissionRequestId = requiredText(permissionRequestId, 'permission-request-id', 120);
    grantId = requiredText(grantId, 'grant-id', 120);
    return this.transaction(() => {
      const prior = this.getExecutionPermissionGrant(handoffId, permissionRequestId, grantId);
      if (prior?.status === 'revoked') return { revoked: true, alreadyRevoked: true, grant: prior };
      const revokedAt = new Date().toISOString();
      const result = this.db.prepare(`UPDATE workbench_execution_permission_grants SET status='revoked',revoked_at=?
        WHERE grant_id=? AND handoff_id=? AND permission_request_id=? AND status IN ('active','consumed')`)
        .run(revokedAt, grantId, handoffId, permissionRequestId);
      if (Number(result.changes) === 1) this.db.prepare(`UPDATE workbench_os_action_proposals SET revoked_at=COALESCE(revoked_at,?)
        WHERE child_handoff_id=? AND permission_request_id=?`).run(revokedAt, handoffId, permissionRequestId);
      return { revoked: Number(result.changes) === 1,
        grant: this.getExecutionPermissionGrant(handoffId, permissionRequestId, grantId) };
    });
  }

  getOsExecutionPreparedPlan(handoffId) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    const handoff = this.getHandoff(requiredText(handoffId, 'handoff-id', 120));
    if (!handoff || handoff.execution.status !== 'pending' || handoff.execution.queue
      || this.getNativeTextAuthorizationPreflight(handoff.id)?.current === true
      || typeof this.osExecutionPlanResolver !== 'function') return null;
    const grant = this.db.prepare(`SELECT * FROM workbench_execution_permission_grants
      WHERE handoff_id=? AND status='active' ORDER BY created_at DESC LIMIT 1`).get(handoff.id);
    if (!grant || grant.expires_at <= Date.now()) return null;
    const permission = this.db.prepare('SELECT * FROM workbench_execution_permission_requests WHERE id=? AND handoff_id=?')
      .get(grant.permission_request_id, handoff.id);
    if (!permission) return null;
    try {
      const scope = prepareExecutionPermissionScope({ handoffId: permission.handoff_id, tools: JSON.parse(permission.tools_json),
        terminalCommands: JSON.parse(permission.terminal_commands_json ?? '[]'), directories: JSON.parse(permission.directories_json),
        domains: JSON.parse(permission.domains_json), sideEffects: JSON.parse(permission.side_effects_json) });
      const scopeSignature = executionPermissionScopeSignature(scope);
      const snapshotDigest = createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex');
      const plan = this.osExecutionPlanResolver(scope, grant.project_root);
      if (scopeSignature !== grant.scope_signature || snapshotDigest !== grant.snapshot_digest
        || plan.planDigest !== grant.plan_digest || plan.hostPlatform !== grant.host_platform
        || plan.runnerId !== grant.runner_id || plan.policySignature !== grant.policy_signature) return null;
      let environmentSnapshot = null;
      if (typeof this.getOsExecutionEnvironmentEvidence === 'function') {
        try {
          environmentSnapshot = captureOsExecutionEvidence({ mode: 'os-prepared-proof',
        hostPlatform: grant.host_platform, hostOsVersion: os.version(), supportedOsVersion: os.version(),
        handoffId: handoff.id, grantId: grant.grant_id, permissionRequestId: permission.id,
        scopeSignature, planDigest: grant.plan_digest, policySignature: grant.policy_signature,
        runnerId: grant.runner_id, authorizationRef: `owner-grant:${grant.grant_id}`, expiresAt: grant.expires_at, scope },
          this.getOsExecutionEnvironmentEvidence(grant.plan_digest), { hostPlatform: grant.host_platform, hostOsVersion: os.version() });
        } catch { environmentSnapshot = null; }
      }
      const action = this.db.prepare('SELECT proposal_id FROM workbench_os_action_proposals WHERE child_handoff_id=?').get(handoff.id);
      return { mode: 'os-prepared-proof', handoffId: handoff.id, permissionRequestId: permission.id, grantId: grant.grant_id,
        scope, scopeSignature, snapshotDigest, runnerId: grant.runner_id, policySignature: grant.policy_signature,
        planDigest: grant.plan_digest, projectRoot: grant.project_root, hostPlatform: grant.host_platform,
        command: scope.terminalCommands[0], ...(action ? { osActionProposalId: action.proposal_id } : {}), authorizationRef: `owner-grant:${grant.grant_id}`,
        ...(environmentSnapshot ? { ...environmentSnapshot.identity, environmentEvidenceDigest: environmentSnapshot.digest } : {}),
        authorizationVerified: true, preparedEnforcementPlan: true, isolationApplied: false, expiresAt: grant.expires_at };
    } catch { return null; }
  }

  markOsExecutionPromptIntent({ handoffId, requestId, sessionId, grantId, planDigest } = {}) {
    this.assertNotReservedReviewReworkHandoff(handoffId);
    return this.transaction(() => {
      const handoff = this.getHandoff(requiredText(handoffId, 'handoff-id', 120));
      if (!handoff || handoff.execution.status !== 'starting' || handoff.execution.requestId !== requestId
        || handoff.execution.sessionId !== sessionId) throw new Error('os-execution-prompt-intent-binding-invalid');
      const row = this.db.prepare(`SELECT * FROM workbench_execution_permission_grants WHERE grant_id=? AND handoff_id=?`)
        .get(requiredText(grantId, 'grant-id', 120), handoff.id);
      if (!row || row.status !== 'consumed' || row.request_id !== requestId || row.plan_digest !== planDigest
        || row.expires_at <= Date.now() || row.prompt_intent_id) throw new Error('os-execution-prompt-intent-replayed-or-stale');
      const intentId = randomUUID();
      const intentAt = new Date().toISOString();
      const changed = this.db.prepare(`UPDATE workbench_execution_permission_grants SET prompt_intent_id=?,prompt_intent_at=?,prompt_session_id=?
        WHERE grant_id=? AND status='consumed' AND request_id=? AND prompt_intent_id IS NULL`)
        .run(intentId, intentAt, sessionId, row.grant_id, requestId);
      if (Number(changed.changes) !== 1) throw new Error('os-execution-prompt-intent-conflict');
      return { intentId, intentAt, grantId: row.grant_id, handoffId: handoff.id, requestId, sessionId, planDigest };
    });
  }

  createOsActionProposal({ sourceHandoffId, sourceAgentId, sourceSessionId, sourceRequestId, sourceAuthorizationId, intent, scope } = {}) {
    this.assertNotReservedReviewReworkHandoff(sourceHandoffId);
    const intentText = requiredText(intent, 'os-action-intent', 500);
    const normalized = prepareExecutionPermissionScope({ handoffId: 'proposal-preview', ...scope });
    const proposalDigest = createHash('sha256').update(JSON.stringify({ intent: intentText, tools: normalized.tools,
      terminalCommands: normalized.terminalCommands, directories: normalized.directories,
      domains: normalized.domains, sideEffects: normalized.sideEffects }), 'utf8').digest('hex');
    const row = this.transaction(() => {
      const handoff = this.getHandoff(requiredText(sourceHandoffId, 'source-handoff-id', 120));
      const native = this.getNativeTextAuthorization(sourceHandoffId);
      const promptToolWindow = handoff?.execution.status === 'starting' && handoff.execution.promptIntentAt
        && handoff.execution.promptIntentAuthorizationId === sourceAuthorizationId
        && handoff.execution.promptIntentSessionId === sourceSessionId
        && handoff.execution.promptIntentRequestId === sourceRequestId;
      if (!handoff || (handoff.execution.status !== 'running' && !promptToolWindow) || handoff.agentId !== sourceAgentId
        || handoff.execution.sessionId !== sourceSessionId || handoff.execution.requestId !== sourceRequestId
        || handoff.snapshot?.purpose === 'query' || !native || native.authorizationId !== sourceAuthorizationId
        || !['active','exhausted'].includes(native.status) || native.revokedAt || native.expiresAt <= Date.now()) {
        throw new Error('os-action-source-binding-invalid');
      }
      const snapshotDigest = createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex');
      const existing = this.db.prepare(`SELECT * FROM workbench_os_action_proposals
        WHERE source_handoff_id=? AND source_snapshot_digest=? AND proposal_digest=?`)
        .get(sourceHandoffId, snapshotDigest, proposalDigest);
      if (existing) {
        if (existing.source_agent_id !== sourceAgentId) {
          throw new Error('os-action-proposal-provenance-conflict');
        }
        return existing;
      }
      const proposalId = randomUUID();
      const childRequestId = randomUUID();
      this.db.prepare(`INSERT INTO workbench_os_action_proposals
        (proposal_id,source_handoff_id,source_agent_id,source_session_id,source_request_id,source_authorization_id,
          source_snapshot_digest,proposal_digest,intent_text,proposed_scope_json,child_request_id,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(proposalId, handoff.id, sourceAgentId, sourceSessionId, sourceRequestId,
          sourceAuthorizationId, snapshotDigest, proposalDigest, intentText, JSON.stringify({ tools: normalized.tools,
            terminalCommands: normalized.terminalCommands, directories: normalized.directories,
            domains: normalized.domains, sideEffects: normalized.sideEffects }), childRequestId, new Date().toISOString());
      return this.db.prepare('SELECT * FROM workbench_os_action_proposals WHERE proposal_id=?').get(proposalId);
    });

    let child = row.child_handoff_id ? this.getHandoff(row.child_handoff_id) : null;
    let permission = row.permission_request_id ? this.db.prepare('SELECT * FROM workbench_execution_permission_requests WHERE id=?').get(row.permission_request_id) : null;
    if (!child) {
      const source = this.getHandoff(row.source_handoff_id);
      if (!source || createHash('sha256').update(JSON.stringify(source.snapshot), 'utf8').digest('hex') !== row.source_snapshot_digest) {
        throw new Error('os-action-source-snapshot-stale');
      }
      child = this.createHandoff({ requestId: row.child_request_id, goal: `本机动作待Owner确认（${row.proposal_id}）`,
        cardId: source.cardId, agentId: row.source_agent_id });
    }
    if (!permission) {
      const proposed = JSON.parse(row.proposed_scope_json);
      permission = this.createExecutionPermissionRequest({ handoffId: child.id, ...proposed });
    }
    this.transaction(() => {
      const current = this.db.prepare('SELECT * FROM workbench_os_action_proposals WHERE proposal_id=?').get(row.proposal_id);
      if (current.child_handoff_id && current.child_handoff_id !== child.id) throw new Error('os-action-child-binding-conflict');
      if (current.permission_request_id && current.permission_request_id !== permission.id) throw new Error('os-action-permission-binding-conflict');
      this.db.prepare('UPDATE workbench_os_action_proposals SET child_handoff_id=?,permission_request_id=? WHERE proposal_id=?')
        .run(child.id, permission.id, row.proposal_id);
    });
    return this.getOsActionProposal(row.proposal_id);
  }

  getOsActionProposal(proposalId) {
    const row = this.db.prepare(`${OS_ACTION_PROPOSAL_SELECT} WHERE p.proposal_id=?`).get(requiredText(proposalId, 'proposal-id', 120));
    return row ? toOsActionProposal(row) : null;
  }

  listOsActionProposals(sourceHandoffId = null) {
    const rows = typeof sourceHandoffId === 'string'
      ? this.db.prepare(`${OS_ACTION_PROPOSAL_SELECT} WHERE p.source_handoff_id=? ORDER BY p.created_at,p.proposal_id`).all(sourceHandoffId)
      : this.db.prepare(`${OS_ACTION_PROPOSAL_SELECT} ORDER BY p.created_at,p.proposal_id`).all();
    return rows.map(toOsActionProposal);
  }

  revokeOsActionProposal(proposalId, confirmed) {
    if (confirmed !== true) throw new Error('os-action-proposal-revoke-confirmation-required');
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM workbench_os_action_proposals WHERE proposal_id=?').get(requiredText(proposalId, 'proposal-id', 120));
      const handoff = row?.child_handoff_id ? this.getHandoff(row.child_handoff_id) : null;
      const grant = row?.child_handoff_id ? this.db.prepare('SELECT 1 FROM workbench_execution_permission_grants WHERE handoff_id=?').get(row.child_handoff_id) : null;
      if (!row || handoff && handoff.execution.status !== 'pending' || grant) throw new Error('os-action-proposal-not-revokable');
      this.db.prepare('UPDATE workbench_os_action_proposals SET revoked_at=COALESCE(revoked_at,?) WHERE proposal_id=?')
        .run(new Date().toISOString(), row.proposal_id);
      return this.getOsActionProposal(row.proposal_id);
    });
  }

  recordOsActionLocalReceipt({ proposalId = null, childHandoffId, requestId, sessionId, status, exitCode = null, stdout = '', stderr = '' } = {}) {
    const allowedStatus = ['completed','failed','timed_out','cancelled','unknown'];
    if ((proposalId !== null && typeof proposalId !== 'string') || typeof childHandoffId !== 'string'
      || typeof requestId !== 'string' || typeof sessionId !== 'string' || !sessionId
      || !allowedStatus.includes(status) || (exitCode !== null && !Number.isSafeInteger(exitCode))
      || typeof stdout !== 'string' || typeof stderr !== 'string') throw new Error('os-action-local-receipt-invalid');
    return this.transaction(() => {
      const proposal = proposalId === null ? null
        : this.db.prepare('SELECT * FROM workbench_os_action_proposals WHERE proposal_id=? AND child_handoff_id=?').get(proposalId, childHandoffId);
      if (proposalId !== null && !proposal) throw new Error('os-action-local-receipt-proposal-binding-invalid');
      const handoff = this.getHandoff(childHandoffId);
      if (!handoff || handoff.execution.requestId !== requestId || handoff.execution.sessionId !== sessionId
        || this.getExecutionSourceId(childHandoffId, requestId, sessionId) !== OS_RUNNER_ID
        || !['starting','running','completed','failed','interrupted'].includes(handoff.execution.status)) {
        throw new Error('os-action-local-receipt-binding-invalid');
      }
      const prior = this.db.prepare('SELECT * FROM workbench_os_action_local_receipts WHERE child_handoff_id=?').get(childHandoffId);
      if (prior) {
        if (prior.child_handoff_id !== childHandoffId || prior.request_id !== requestId || prior.session_id !== sessionId
          || (prior.proposal_id ?? null) !== (proposal?.proposal_id ?? null)) throw new Error('os-action-local-receipt-conflict');
        return { receiptId: prior.receipt_id, proposalId, childHandoffId, status: prior.status, exitCode: prior.exit_code };
      }
      const receiptId = randomUUID();
      this.db.prepare(`INSERT INTO workbench_os_action_local_receipts
        (receipt_id,proposal_id,child_handoff_id,request_id,session_id,status,exit_code,stdout,stderr,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(receiptId, proposal?.proposal_id ?? null, childHandoffId, requestId, sessionId, status, exitCode,
          stdout, stderr, new Date().toISOString());
      return { receiptId, proposalId, childHandoffId, status, exitCode };
    });
  }

  getOsExecutionLocalReceipt(handoffId) {
    const row = this.db.prepare(`SELECT r.receipt_id AS receiptId,r.proposal_id AS proposalId,h.id AS handoffId,
      r.request_id AS requestId,r.session_id AS sessionId,r.status,r.exit_code AS exitCode,r.stdout,r.stderr,r.created_at AS createdAt
      FROM workbench_handoffs h JOIN workbench_os_action_local_receipts r ON r.child_handoff_id=h.id
        AND r.request_id=h.execution_request_id AND r.session_id=h.execution_session_id
      WHERE h.id=? AND h.execution_source_id=?`).get(requiredText(handoffId, 'handoff-id', 120), OS_RUNNER_ID);
    return row ?? null;
  }

  inspectOsExecutionLocalReceipt(handoffId, requestId, sessionId) {
    if (!requestId || !sessionId) return null;
    const row = this.db.prepare(`SELECT r.receipt_id AS receiptId,r.status,r.created_at AS createdAt
      FROM workbench_handoffs h LEFT JOIN workbench_os_action_local_receipts r ON r.child_handoff_id=h.id
        AND r.request_id=h.execution_request_id AND r.session_id=h.execution_session_id
      WHERE h.id=? AND h.execution_request_id=? AND h.execution_session_id=? AND h.execution_source_id=?`)
      .get(handoffId, requestId, sessionId, OS_RUNNER_ID);
    return row ? { handoffId, requestId, sessionId, receiptId: row.receiptId, status: row.status ?? 'unrecorded', createdAt: row.createdAt } : null;
  }

  createExecutionPermissionRequest(input) {
    this.assertNotReservedReviewReworkHandoff(input?.handoffId);
    const scope = prepareExecutionPermissionScope(input);
    const scopeSignature = executionPermissionScopeSignature(scope);
    return this.transaction(() => {
      const handoff = this.getHandoff(scope.handoffId);
      if (!handoff) throw new Error('handoff-not-found');
      if (!isUnstartedHandoffExecution(handoff)) {
        throw new Error('execution-permission-request-requires-unstarted-handoff');
      }
      const action = this.db.prepare('SELECT permission_request_id FROM workbench_os_action_proposals WHERE child_handoff_id=?').get(handoff.id);
      if (action?.permission_request_id) {
        const bound = this.db.prepare('SELECT scope_signature FROM workbench_execution_permission_requests WHERE id=?')
          .get(action.permission_request_id);
        if (!bound || bound.scope_signature !== scopeSignature) throw new Error('os-action-proposal-scope-change-requires-new-proposal');
      }
      const existing = this.db.prepare('SELECT * FROM workbench_execution_permission_requests WHERE handoff_id=? AND scope_signature=?').get(handoff.id, scopeSignature);
      if (existing) return toExecutionPermissionRequest(existing);
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      this.db.prepare(`INSERT INTO workbench_execution_permission_requests
        (id,handoff_id,handoff_goal,scope_signature,tools_json,terminal_commands_json,directories_json,domains_json,side_effects_json,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, handoff.id, handoff.goal, scopeSignature, JSON.stringify(scope.tools), JSON.stringify(scope.terminalCommands), JSON.stringify(scope.directories), JSON.stringify(scope.domains), JSON.stringify(scope.sideEffects), 'recorded_unverified', createdAt);
      return toExecutionPermissionRequest(this.db.prepare('SELECT * FROM workbench_execution_permission_requests WHERE id=?').get(id));
    });
  }

  assertExecutionIsolation(context) {
    this.assertNotReservedReviewReworkHandoff(context?.handoffId);
    if (!context || !['queue', 'claim', 'create', 'prompt'].includes(context.phase)
      || typeof context.handoffId !== 'string' || !context.handoffId) throw new Error('execution-isolation-unverified');
    if (taskIsHidden(this.db, 'handoff', context.handoffId)) throw new Error('task-lifecycle-hidden');
    const handoff = this.getHandoff(context.handoffId);
    if (!handoff) throw new Error('execution-isolation-unverified');
    const action = this.db.prepare('SELECT * FROM workbench_os_action_proposals WHERE child_handoff_id=?').get(handoff.id);
    if (action) {
      const source = this.getHandoff(action.source_handoff_id);
      if (!source || source.execution.status !== 'completed' || source.agentId !== action.source_agent_id
        || action.revoked_at
        || source.execution.sessionId !== action.source_session_id || source.execution.requestId !== action.source_request_id
        || createHash('sha256').update(JSON.stringify(source.snapshot), 'utf8').digest('hex') !== action.source_snapshot_digest) {
        throw new Error('os-action-source-binding-stale');
      }
    }
    if (handoff.snapshot?.purpose === 'query'
      && (!this.getNativeTextAuthorization(context.handoffId) || handoff.snapshot.temporaryAssignment)) {
      throw new Error('query-native-authorization-required');
    }
    let assignmentBinding;
    try { assignmentBinding = this.executionAssignmentBinding(handoff); } catch { throw new Error('execution-isolation-unverified'); }
    if (handoff.snapshot?.purpose === 'query' && assignmentBinding) throw new Error('query-native-authorization-required');
    const osGrantRow = this.db.prepare(`SELECT g.* FROM workbench_execution_permission_grants g
      WHERE g.handoff_id=? AND g.status IN ('active','consumed') ORDER BY g.created_at DESC LIMIT 1`).get(context.handoffId);
    const native = this.getNativeTextAuthorizationRow(context.handoffId);
    if (handoff.snapshot?.archiveRecovery && (!native || native.allow_archive_excerpts || native.allow_dsh_file_tools || assignmentBinding || osGrantRow)) {
      throw new Error('archive-recovery-text-scope-required');
    }
    const currentNative = native && !assignmentBinding
      && this.getNativeTextAuthorizationPreflight(context.handoffId)?.current === true;
    if (osGrantRow && currentNative) throw new Error('os-execution-native-authorization-conflict');
    if (native && !assignmentBinding && !osGrantRow) {
      try {
        const employee = this.getEnabledAgentProfile(handoff.agentId);
        const authorizationHandoff = this.getHandoff(native.handoff_id);
        const currentSelection = this.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(handoff.agentId);
        const selection = currentSelection ? { source: 'agent', selection: { provider: currentSelection.provider, model: currentSelection.model } }
          : { source: 'dsh-default', selection: null };
        const queryThread = handoff.snapshot?.purpose === 'query' && handoff.snapshot.queryThread?.threadId
          ? this.getQueryThread(handoff.snapshot.queryThread.threadId) : null;
        if (!employee || !authorizationHandoff || native.employee_id !== handoff.agentId || native.revoked_at || native.expires_at <= Date.now()
          || native.model_requests >= native.max_model_requests || handoff.snapshot.temporaryAssignment
          || native.snapshot_digest !== createHash('sha256').update(JSON.stringify(authorizationHandoff.snapshot), 'utf8').digest('hex')
          || handoff.snapshot?.purpose === 'query' && handoff.snapshot.queryThread?.threadId && (!queryThread || queryThread.nativeAuthorizationId !== native.authorization_id
            || queryThread.agentId !== handoff.agentId || queryThread.scopeDigest !== queryThreadScopeDigest(handoff.snapshot))
          || native.instructions_digest !== createHash('sha256').update(employee.instructions ?? '', 'utf8').digest('hex')
          || native.model_selection_json !== JSON.stringify(selection)) throw new Error('native-text-authorization-changed');
        const proof = { mode: 'native-text-proof', authorizationId: native.authorization_id, handoffId: handoff.id,
          employeeId: native.employee_id, snapshotDigest: createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex'), instructionsDigest: native.instructions_digest,
          modelSelection: selection, provider: native.provider_id, model: native.model_id,
          archiveScopeDigest: native.archive_scope_digest,
          allowArchiveExcerpts: native.allow_archive_excerpts === 1,
          ...(native.allow_dsh_file_tools === 1 ? { allowDshFileTools: true } : {}),
          maxModelRequests: native.max_model_requests, expiresAt: native.expires_at };
        const managedChoice = this.managedSessionChoiceExecutionProof(handoff, this.getNativeTextAuthorization(handoff.id), context);
        if (handoff.snapshot?.archiveRecovery && managedChoice?.managedSessionReuseDigest) throw new Error('archive-recovery-new-session-required');
        if (managedChoice) Object.assign(proof, managedChoice);
        const queue = this.db.prepare('SELECT state,scope_binding_sha256 FROM workbench_execution_queue WHERE handoff_id=?').get(handoff.id);
        const executionRow = this.db.prepare('SELECT execution_status,execution_request_id,execution_session_id FROM workbench_handoffs WHERE id=?').get(handoff.id);
        if (context.phase === 'queue' && (executionRow.execution_status !== 'pending' || !queue || !['queued','queued_paused'].includes(queue.state))) {
          if (queue) throw new Error('native-text-authorization-claim-state-invalid');
        }
        if (context.phase === 'claim' && (!queue || queue.state !== 'queued' || executionRow.execution_status !== 'pending')) throw new Error('native-text-authorization-claim-state-invalid');
        if (context.phase === 'create' || context.phase === 'prompt') {
          if (!queue || queue.state !== 'claimed' || executionRow.execution_status !== 'starting'
            || executionRow.execution_request_id !== context.requestId || executionRow.execution_session_id !== context.sessionId) throw new Error('native-text-authorization-claim-binding-invalid');
        }
        const digest = executionScopeBindingDigest(proof);
        if (['claim','create','prompt'].includes(context.phase) && queue.scope_binding_sha256 !== digest) throw new Error('native-text-authorization-binding-changed');
        return { ...proof, phase: context.phase, requestId: context.requestId ?? null, sessionId: context.sessionId ?? null,
          authorizationVerified: true, bindingDigest: digest };
      } catch (error) {
        if (error?.message === 'native-retry-new-session-choice-required') throw error;
        throw new Error('native-text-authorization-unverified');
      }
    }
    if (osGrantRow) {
      try {
        if (assignmentBinding || typeof this.osExecutionPlanResolver !== 'function'
          || typeof this.getOsExecutionEnvironmentEvidence !== 'function') throw new Error('os-runner-unavailable');
        const permissionRow = this.db.prepare(`SELECT * FROM workbench_execution_permission_requests WHERE id=? AND handoff_id=?`)
          .get(osGrantRow.permission_request_id, context.handoffId);
        if (action && osGrantRow.permission_request_id !== action.permission_request_id) throw new Error('os-action-proposal-scope-binding-changed');
        const scope = permissionRow && prepareExecutionPermissionScope({ handoffId: permissionRow.handoff_id,
          tools: JSON.parse(permissionRow.tools_json), terminalCommands: JSON.parse(permissionRow.terminal_commands_json ?? '[]'),
          directories: JSON.parse(permissionRow.directories_json), domains: JSON.parse(permissionRow.domains_json),
          sideEffects: JSON.parse(permissionRow.side_effects_json) });
        const scopeSignature = scope && executionPermissionScopeSignature(scope);
        const snapshotDigest = createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex');
        const plan = scope && this.osExecutionPlanResolver(scope, osGrantRow.project_root);
        const environment = this.getOsExecutionEnvironmentEvidence(osGrantRow.plan_digest);
        const environmentSnapshot = captureOsExecutionEvidence({ mode: 'os-prepared-proof',
          hostPlatform: osGrantRow.host_platform, hostOsVersion: os.version(), supportedOsVersion: os.version(),
          handoffId: handoff.id, grantId: osGrantRow.grant_id, permissionRequestId: permissionRow?.id,
          scopeSignature, planDigest: plan?.planDigest, policySignature: osGrantRow.policy_signature,
          runnerId: osGrantRow.runner_id, authorizationRef: `owner-grant:${osGrantRow.grant_id}`,
          expiresAt: osGrantRow.expires_at, scope }, environment,
        { hostPlatform: osGrantRow.host_platform, hostOsVersion: os.version() });
        if (!permissionRow || permissionRow.status !== 'recorded_unverified' || !scope || scopeSignature !== osGrantRow.scope_signature
          || snapshotDigest !== osGrantRow.snapshot_digest || plan?.planDigest !== osGrantRow.plan_digest
          || plan?.runnerId !== osGrantRow.runner_id || plan?.policySignature !== osGrantRow.policy_signature
          || plan?.hostPlatform !== osGrantRow.host_platform
          || osGrantRow.runner_id !== OS_RUNNER_ID || osGrantRow.policy_signature !== OS_RUNNER_POLICY_SIGNATURE
          || osGrantRow.expires_at <= Date.now()) {
          throw new Error('os-execution-preflight-unverified');
        }
        const queue = this.db.prepare('SELECT state,scope_binding_sha256 FROM workbench_execution_queue WHERE handoff_id=?').get(handoff.id);
        const executionRow = this.db.prepare('SELECT execution_status,execution_request_id,execution_session_id FROM workbench_handoffs WHERE id=?').get(handoff.id);
        if (context.phase === 'queue' && queue && (!['queued','queued_paused'].includes(queue.state) || executionRow.execution_status !== 'pending')) throw new Error('os-execution-queue-state-invalid');
        if (context.phase === 'claim' && (!queue || queue.state !== 'queued' || executionRow.execution_status !== 'pending')) throw new Error('os-execution-claim-state-invalid');
        if (['create','prompt'].includes(context.phase) && (!queue || queue.state !== 'claimed' || executionRow.execution_status !== 'starting'
          || executionRow.execution_request_id !== context.requestId || executionRow.execution_session_id !== context.sessionId)) throw new Error('os-execution-claim-binding-invalid');
        if (context.phase === 'claim') {
          if (osGrantRow.status === 'active') {
            const changed = this.db.prepare(`UPDATE workbench_execution_permission_grants SET status='consumed',request_id=?,consumed_at=?
              WHERE grant_id=? AND status='active'`).run(context.requestId, new Date().toISOString(), osGrantRow.grant_id);
            if (Number(changed.changes) !== 1) throw new Error('os-execution-grant-consume-conflict');
          } else if (osGrantRow.status !== 'consumed' || osGrantRow.request_id !== context.requestId) {
            throw new Error('os-execution-grant-replay');
          }
        } else if (context.phase === 'create' || context.phase === 'prompt') {
          if (osGrantRow.status !== 'consumed' || osGrantRow.request_id !== context.requestId) throw new Error('os-execution-grant-request-mismatch');
        }
        const proof = { mode: 'os-prepared-proof', phase: context.phase, handoffId: handoff.id,
          requestId: context.requestId ?? null, sessionId: context.sessionId ?? null,
          grantId: osGrantRow.grant_id, permissionRequestId: permissionRow.id, scope, scopeSignature,
          snapshotDigest, runnerId: osGrantRow.runner_id, policySignature: osGrantRow.policy_signature,
          planDigest: osGrantRow.plan_digest, projectRoot: osGrantRow.project_root, hostPlatform: osGrantRow.host_platform,
          command: scope.terminalCommands[0], ...(action ? { osActionProposalId: action.proposal_id } : {}),
          ...environmentSnapshot.identity, environmentEvidenceDigest: environmentSnapshot.digest,
          authorizationRef: `owner-grant:${osGrantRow.grant_id}`,
          authorizationVerified: true, preparedEnforcementPlan: true, expiresAt: osGrantRow.expires_at };
        const binding = executionScopeBindingDigest(proof);
        if (['claim','create','prompt'].includes(context.phase) && queue.scope_binding_sha256 !== binding) throw new Error('os-execution-binding-changed');
        return { ...proof, bindingDigest: binding };
      } catch { throw new Error('execution-isolation-unverified'); }
    }
    const adapter = this.executionScopeProofAdapter;
    if (!adapter) {
      try {
        if (assignmentBinding) throw new Error('execution-isolation-unverified');
        if (typeof this.syntheticExecutionIsolation === 'function' && this.syntheticExecutionIsolation(context) === true) {
          if (context.phase === 'claim' || context.phase === 'create' || context.phase === 'prompt') {
            const queue = this.db.prepare('SELECT state, scope_binding_sha256 FROM workbench_execution_queue WHERE handoff_id=?').get(context.handoffId);
            if (queue?.scope_binding_sha256 != null) throw new Error('permission-scope-binding-changed');
            if (context.phase !== 'claim') {
              const active = this.db.prepare('SELECT execution_status, execution_request_id, execution_session_id FROM workbench_handoffs WHERE id=?').get(context.handoffId);
              if (!active || active.execution_status !== 'starting' || active.execution_request_id !== context.requestId
                || active.execution_session_id !== context.sessionId) throw new Error('execution-claim-binding-changed');
            }
          }
          return { mode: 'synthetic' };
        }
      } catch { /* Synthetic test gates fail closed. */ }
      throw new Error('execution-isolation-unverified');
    }
    if (typeof adapter.selectPermissionRequestId !== 'function' || typeof adapter.proveExecutionScope !== 'function') {
      throw new Error('execution-isolation-unverified');
    }
    try {
      if (context.phase !== 'queue' && (typeof context.requestId !== 'string' || !context.requestId
        || typeof context.sessionId !== 'string' || !context.sessionId)) throw new Error('execution-claim-identity-required');
      const selection = adapter.selectPermissionRequestId({ ...context, ...(assignmentBinding ? structuredClone(assignmentBinding) : {}) });
      if (isPromise(selection)) { Promise.prototype.then.call(selection, undefined, () => {}); throw new Error('async-permission-request-selection'); }
      const permissionRequestId = selection;
      if (typeof permissionRequestId !== 'string' || !permissionRequestId) throw new Error('invalid-permission-request-id');
      const row = this.db.prepare('SELECT * FROM workbench_execution_permission_requests WHERE id=? AND handoff_id=?')
        .get(permissionRequestId, context.handoffId);
      if (!row || row.status !== 'recorded_unverified') throw new Error('permission-request-unavailable');
      const scope = prepareExecutionPermissionScope({
        handoffId: row.handoff_id,
        tools: JSON.parse(row.tools_json),
        terminalCommands: JSON.parse(row.terminal_commands_json ?? '[]'),
        directories: JSON.parse(row.directories_json),
        domains: JSON.parse(row.domains_json),
        sideEffects: JSON.parse(row.side_effects_json),
      });
      const scopeSignature = executionPermissionScopeSignature(scope);
      if (scopeSignature !== row.scope_signature) throw new Error('permission-scope-signature-mismatch');
      let activeQueue;
      if (context.phase === 'claim') {
        activeQueue = this.db.prepare('SELECT state, scope_binding_sha256 FROM workbench_execution_queue WHERE handoff_id=?').get(context.handoffId);
        if (!activeQueue || activeQueue.state !== 'queued') throw new Error('execution-queue-binding-changed');
      }
      if (context.phase === 'create' || context.phase === 'prompt') {
        activeQueue = this.db.prepare(`SELECT h.execution_status, h.execution_request_id, h.execution_session_id, q.state, q.scope_binding_sha256
          FROM workbench_handoffs h JOIN workbench_execution_queue q ON q.handoff_id=h.id WHERE h.id=?`).get(context.handoffId);
        if (!activeQueue || activeQueue.execution_status !== 'starting' || activeQueue.execution_request_id !== context.requestId
          || activeQueue.execution_session_id !== context.sessionId || activeQueue.state !== 'claimed') throw new Error('execution-claim-binding-changed');
      }
      const evidence = {
        phase: context.phase,
        handoffId: context.handoffId,
        requestId: context.requestId ?? null,
        sessionId: context.sessionId ?? null,
        permissionRequestId,
        permissionRequestStatus: row.status,
        scope,
        scopeSignature,
        ...(assignmentBinding ?? {}),
      };
      const proof = adapter.proveExecutionScope(structuredClone(evidence));
      if (isPromise(proof)) { Promise.prototype.then.call(proof, undefined, () => {}); throw new Error('async-execution-scope-proof'); }
      if (!proof || typeof proof !== 'object' || proof.authorizationVerified !== true || typeof proof.authorizationRef !== 'string' || !proof.authorizationRef.trim() || proof.authorizationRef.length > 200
        || proof.isolationApplied !== true
        || proof.phase !== evidence.phase || proof.handoffId !== evidence.handoffId
        || proof.requestId !== evidence.requestId || proof.sessionId !== evidence.sessionId
        || proof.permissionRequestId !== permissionRequestId || proof.scopeSignature !== scopeSignature
        || typeof proof.runnerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(proof.runnerId)
        || (assignmentBinding && proof.assignmentDigest !== assignmentBinding.assignmentDigest)
        || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= Date.now()) {
        throw new Error('invalid-execution-scope-proof');
      }
      const bindingDigest = executionScopeBindingDigest({ mode: 'trusted-scope-proof', permissionRequestId, scopeSignature, authorizationRef: proof.authorizationRef, expiresAt: proof.expiresAt, runnerId: proof.runnerId, ...(assignmentBinding ?? {}) });
      if ((context.phase === 'claim' || context.phase === 'create' || context.phase === 'prompt')
        && activeQueue?.scope_binding_sha256 !== bindingDigest) throw new Error('permission-scope-binding-changed');
      return {
        mode: 'trusted-scope-proof', ...evidence, authorizationVerified: true,
        authorizationRef: proof.authorizationRef, isolationApplied: true, expiresAt: proof.expiresAt, runnerId: proof.runnerId,
      };
    } catch {
      throw new Error('execution-isolation-unverified');
    }
  }

  authorizeNativeModelRequest({ sessionId, requestId, provider, model, archiveBindingId = null, attemptId = null }) {
    const runtime = recoveredReworkRuntimeRegistry.get(this);
    if (runtime && this.db.prepare('SELECT id FROM workbench_handoffs WHERE execution_session_id=?').all(sessionId).some(row => this.isReservedReviewReworkHandoff(row.id)))
      return runtime.authorize('authorizeNativeModelRequest',{sessionId,requestId,provider,model,archiveBindingId,attemptId});
    if (![sessionId, provider, model].every((value) => typeof value === 'string' && value.trim())) return { authorized: false };
    return this.transaction(() => {
      if (this.db.prepare('SELECT id FROM workbench_handoffs WHERE execution_session_id=?').all(sessionId)
        .some((row) => this.isReservedReviewReworkHandoff(row.id))) return { authorized: false, covered: true };
      const currentRows = this.db.prepare(`SELECT h.id,h.agent_id,h.snapshot_json,h.execution_model_selection_json,h.execution_status,
        h.execution_session_id,h.execution_request_id,h.execution_prompt_intent_at,h.execution_prompt_intent_authorization_id,
        h.execution_prompt_intent_session_id,h.execution_prompt_intent_request_id,q.scope_binding_sha256,q.state AS queue_state FROM workbench_handoffs h
        JOIN workbench_execution_queue q ON q.handoff_id=h.id WHERE h.execution_session_id=? AND h.execution_status IN ('starting','running')`).all(sessionId);
      if (!currentRows.length) return this.isNativeTextControlledSession(sessionId)
        ? { authorized: false, covered: true } : { authorized: true, covered: false };
      if (currentRows.length !== 1) return { authorized: false };
      const handoffRow = currentRows[0];
      if (this.isReservedReviewReworkHandoff(handoffRow.id)) return { authorized: false, covered: true };
      if (typeof requestId !== 'string' || handoffRow.execution_request_id !== requestId
        || !['starting','running'].includes(handoffRow.execution_status) || handoffRow.queue_state !== 'claimed'
        || !handoffRow.execution_model_selection_json
        || !handoffRow.execution_prompt_intent_at
        || handoffRow.execution_prompt_intent_session_id !== sessionId
        || handoffRow.execution_prompt_intent_request_id !== handoffRow.execution_request_id) return { authorized: false };
      const binding = this.db.prepare(`SELECT 1 FROM workbench_agent_session_bindings b JOIN workbench_agent_session_records s
        ON s.session_id=b.session_id WHERE b.employee_id=? AND b.task_id=? AND b.session_id=? AND s.stage='active'`)
        .get(handoffRow.agent_id, handoffRow.id, sessionId);
      if (!binding) return { authorized: false };
      const handoff = this.getHandoff(handoffRow.id);
      const employee = this.getEnabledAgentProfile(handoffRow.agent_id);
      const currentSelection = this.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(handoffRow.agent_id);
      const selection = currentSelection ? { source: 'agent', selection: { provider: currentSelection.provider, model: currentSelection.model } }
        : { source: 'dsh-default', selection: null };
      const row = this.getNativeTextAuthorizationRow(handoffRow.id);
      if (!row) return this.isNativeTextControlledSession(sessionId)
        ? { authorized: false, covered: true } : { authorized: true, covered: false };
      const authorizationHandoff = this.getHandoff(row.handoff_id);
      const queryThread = handoff.snapshot?.purpose === 'query' && handoff.snapshot.queryThread?.threadId
        ? this.getQueryThread(handoff.snapshot.queryThread.threadId) : null;
      let managedChoice = null;
      try { managedChoice = this.managedSessionChoiceExecutionProof(handoff, this.getNativeTextAuthorization(handoffRow.id),
        { phase: 'model', requestId, sessionId }); }
      catch { return { authorized: false, covered: true }; }
      if (!employee || row.revoked_at || row.employee_id !== handoffRow.agent_id || row.expires_at <= Date.now() || row.model_requests >= row.max_model_requests
        || row.provider_id !== provider || row.model_id !== model
        || handoff.snapshot.temporaryAssignment
        || row.instructions_digest !== createHash('sha256').update(employee.instructions ?? '', 'utf8').digest('hex')
        || row.model_selection_json !== JSON.stringify(selection)
        || !authorizationHandoff || row.snapshot_digest !== createHash('sha256').update(JSON.stringify(authorizationHandoff.snapshot), 'utf8').digest('hex')
        || handoff.snapshot?.purpose === 'query' && handoff.snapshot.queryThread?.threadId && (!queryThread || queryThread.nativeAuthorizationId !== row.authorization_id
          || queryThread.agentId !== handoff.agentId || queryThread.scopeDigest !== queryThreadScopeDigest(handoff.snapshot))
        || row.model_selection_json !== handoffRow.execution_model_selection_json) return { authorized: false };
      const proof = { mode: 'native-text-proof', authorizationId: row.authorization_id, handoffId: handoffRow.id,
        employeeId: row.employee_id, snapshotDigest: createHash('sha256').update(handoffRow.snapshot_json, 'utf8').digest('hex'), instructionsDigest: row.instructions_digest,
        modelSelection: JSON.parse(row.model_selection_json), provider: row.provider_id, model: row.model_id,
        archiveScopeDigest: row.archive_scope_digest,
        allowArchiveExcerpts: row.allow_archive_excerpts === 1,
        ...(row.allow_dsh_file_tools === 1 ? { allowDshFileTools: true } : {}),
        maxModelRequests: row.max_model_requests, expiresAt: row.expires_at };
      if (managedChoice) Object.assign(proof, managedChoice);
      if (handoffRow.execution_prompt_intent_authorization_id !== row.authorization_id) return { authorized: false };
      if (row.allow_archive_excerpts === 1 && (!archiveBindingId
        || row.archive_scope_digest !== this.getNativeTextArchiveScopeDigest(handoffRow.id, archiveBindingId))) return { authorized: false };
      if (handoffRow.scope_binding_sha256 !== executionScopeBindingDigest(proof)) return { authorized: false };
      const hasWorkflowDecisions = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_decisions'").get();
      if (hasWorkflowDecisions) {
        const pendingDecision = this.db.prepare(`SELECT * FROM workbench_goal_workflow_decisions
          WHERE task_handoff_id=? AND source_execution_request_id=? AND source_authorization_id=? AND session_id=? AND status='pending_user'
          ORDER BY version DESC LIMIT 1`).get(handoffRow.id, requestId, row.authorization_id, sessionId);
        if (pendingDecision && row.model_requests >= pendingDecision.source_model_request_baseline + 1) {
          const task = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffRow.id);
          const parent = task && this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(task.grant_id);
          const root = parent && this.getHandoff(parent.root_handoff_id);
          const workflowRow = parent && this.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(parent.root_handoff_id);
          const workflow = workflowRow ? JSON.parse(workflowRow.workflow_json) : null;
          const checkpoint = this.db.prepare('SELECT version,checkpoint_json FROM workbench_context_governance WHERE handoff_id=?').get(handoffRow.id);
          const remaining = workflow?.steps?.filter((step) => step.status !== 'accepted').map((step) => ({ id: step.id, status: step.status, attempt: step.attempt }));
          if (!attemptId || !pendingDecision || !task || task.status !== 'running' || !parent || !root || !workflow || !checkpoint
            || parent.plan_digest !== pendingDecision.plan_digest || goalWorkflowPlanDigest(workflow) !== parent.plan_digest
            || pendingDecision.task_request_id !== task.request_id || pendingDecision.grant_id !== task.grant_id
            || pendingDecision.source_execution_request_id !== requestId || pendingDecision.source_authorization_id !== row.authorization_id
            || pendingDecision.session_id !== sessionId || !Number.isSafeInteger(pendingDecision.source_model_request_baseline)) {
            return { authorized: false, covered: true };
          }
          const proof = { kind: 'native-finalizer-limit-v1', attemptId, decisionId: pendingDecision.decision_id,
            decisionVersion: pendingDecision.version, rootHandoffId: parent.root_handoff_id, grantId: parent.grant_id,
            planDigest: parent.plan_digest, rootSnapshotDigest: createHash('sha256').update(JSON.stringify(root.snapshot), 'utf8').digest('hex'),
            taskRequestId: task.request_id, handoffId: handoffRow.id, employeeId: row.employee_id,
            authorizationId: row.authorization_id, sessionId, sourceExecutionRequestId: requestId,
            sourceModelRequestBaseline: pendingDecision.source_model_request_baseline, deniedAtModelRequest: row.model_requests + 1,
            checkpointVersion: checkpoint.version,
            checkpointDigest: createHash('sha256').update(checkpoint.checkpoint_json, 'utf8').digest('hex'),
            remainingDigest: createHash('sha256').update(JSON.stringify(remaining), 'utf8').digest('hex') };
          proof.receiptDigest = createHash('sha256').update(JSON.stringify(proof), 'utf8').digest('hex');
          const saved = this.db.prepare(`UPDATE workbench_goal_workflow_decisions SET controlled_wait_json=?,updated_at=?
            WHERE decision_id=? AND version=? AND status='pending_user' AND controlled_wait_json IS NULL`)
            .run(JSON.stringify(proof), new Date().toISOString(), pendingDecision.decision_id, pendingDecision.version);
          if (Number(saved.changes) !== 1) return { authorized: false, covered: true };
          return { authorized: false, covered: true };
        }
      }
      const changed = this.db.prepare(`UPDATE workbench_native_text_authorizations SET model_requests=model_requests+1
        WHERE authorization_id=? AND revoked_at IS NULL AND expires_at>? AND model_requests<max_model_requests AND model_requests=?`)
        .run(row.authorization_id, Date.now(), row.model_requests);
      if (Number(changed.changes) !== 1) return { authorized: false };
      const hasWorkflowContinuation = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get();
      const workflowTask = hasWorkflowContinuation
        ? this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffRow.id) : null;
      if (workflowTask) {
        const parent = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(workflowTask.grant_id);
        if (!this.isGoalWorkflowContinuationTaskValid(workflowTask, handoff, this.getNativeTextAuthorization(handoff.id))
          || parent.model_requests >= parent.max_model_requests || parent.plan_digest !== goalWorkflowPlanDigest(JSON.parse(
            this.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(workflowTask.root_handoff_id)?.workflow_json ?? 'null'))) {
          this.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=model_requests-1 WHERE authorization_id=? AND model_requests=?')
            .run(row.authorization_id, row.model_requests + 1);
          return { authorized: false };
        }
        const parentChanged = this.db.prepare(`UPDATE workbench_goal_workflow_continuations SET model_requests=model_requests+1,updated_at=?
          WHERE grant_id=? AND (status='active' OR (status='paused' AND reason='dispatch-budget-exhausted'
            AND EXISTS (SELECT 1 FROM workbench_goal_workflow_continuation_tasks t WHERE t.handoff_id=? AND t.grant_id=?
              AND t.status='running' AND t.authorization_id=?)))
            AND expires_at>? AND model_requests<max_model_requests AND model_requests=?`)
          .run(new Date().toISOString(), parent.grant_id, handoffRow.id, parent.grant_id, row.authorization_id, Date.now(), parent.model_requests);
        if (Number(parentChanged.changes) !== 1) {
          this.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=model_requests-1 WHERE authorization_id=? AND model_requests=?')
            .run(row.authorization_id, row.model_requests + 1);
          return { authorized: false };
        }
      }
      return { authorized: true, authorizationId: row.authorization_id, modelRequest: row.model_requests + 1, maxModelRequests: row.max_model_requests,
        modelUsageBinding: { handoffId: handoffRow.id, sessionId, requestId, authorizationId: row.authorization_id,
          modelRequest: row.model_requests + 1, provider, model },
        ...(workflowTask ? { parentModelRequests: this.db.prepare('SELECT model_requests FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(workflowTask.grant_id)?.model_requests ?? 0 } : {}) };
    });
  }

  authorizeNativeModelRoute({ sessionId, requestId, provider, model, archiveBindingId = null }) {
    const runtime = recoveredReworkRuntimeRegistry.get(this);
    if (runtime && this.db.prepare('SELECT id FROM workbench_handoffs WHERE execution_session_id=?').all(sessionId).some(row => this.isReservedReviewReworkHandoff(row.id)))
      return runtime.authorize('authorizeNativeModelRoute',{sessionId,requestId,provider,model,archiveBindingId});
    const row = this.db.prepare(`SELECT h.id,h.execution_status,h.execution_model_selection_json,h.snapshot_json,
      h.execution_prompt_intent_at,h.execution_prompt_intent_authorization_id,h.execution_prompt_intent_session_id,
      h.execution_prompt_intent_request_id,q.state AS queue_state,q.scope_binding_sha256
      FROM workbench_handoffs h LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id
      WHERE h.execution_session_id=? AND h.execution_request_id=?`).get(sessionId, requestId);
    if (!row) return { authorized: false };
    if (this.isReservedReviewReworkHandoff(row.id)) return { authorized: false, covered: true };
    const grantRow = this.getNativeTextAuthorizationRow(row.id);
    if (!grantRow) return this.isNativeTextControlledSession(sessionId) ? { authorized: false, covered: true }
      : { authorized: true, covered: false };
    const handoff = this.getHandoff(row.id);
    const authorizationHandoff = this.getHandoff(grantRow.handoff_id);
    const queryThread = handoff?.snapshot?.purpose === 'query' && handoff.snapshot.queryThread?.threadId
      ? this.getQueryThread(handoff.snapshot.queryThread.threadId) : null;
    const employee = this.getEnabledAgentProfile(handoff?.agentId);
    const selected = this.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(handoff?.agentId);
    const modelSelection = selected ? { source: 'agent', selection: { provider: selected.provider, model: selected.model } }
      : { source: 'dsh-default', selection: null };
    const statusReady = row.execution_status === 'running' || (row.execution_status === 'starting'
      && row.queue_state === 'claimed' && row.execution_prompt_intent_at
      && row.execution_prompt_intent_authorization_id === grantRow.authorization_id
      && row.execution_prompt_intent_session_id === sessionId && row.execution_prompt_intent_request_id === requestId);
    const proof = { mode: 'native-text-proof', authorizationId: grantRow.authorization_id, handoffId: row.id,
      employeeId: grantRow.employee_id, snapshotDigest: createHash('sha256').update(row.snapshot_json, 'utf8').digest('hex'), instructionsDigest: grantRow.instructions_digest,
      modelSelection: JSON.parse(grantRow.model_selection_json), provider: grantRow.provider_id, model: grantRow.model_id,
      archiveScopeDigest: grantRow.archive_scope_digest, allowArchiveExcerpts: grantRow.allow_archive_excerpts === 1,
      ...(grantRow.allow_dsh_file_tools === 1 ? { allowDshFileTools: true } : {}),
      maxModelRequests: grantRow.max_model_requests, expiresAt: grantRow.expires_at };
    let managedChoice = null;
    try { managedChoice = this.managedSessionChoiceExecutionProof(handoff, this.getNativeTextAuthorization(row.id),
      { phase: 'route', sessionId, requestId }); }
    catch { return { authorized: false, covered: true }; }
    if (managedChoice) Object.assign(proof, managedChoice);
    if (!statusReady || !employee || grantRow.revoked_at || grantRow.expires_at <= Date.now() || grantRow.employee_id !== handoff?.agentId
      || handoff.snapshot.temporaryAssignment
      || !authorizationHandoff || grantRow.snapshot_digest !== createHash('sha256').update(JSON.stringify(authorizationHandoff.snapshot), 'utf8').digest('hex')
      || handoff?.snapshot?.purpose === 'query' && handoff.snapshot.queryThread?.threadId && (!queryThread || queryThread.nativeAuthorizationId !== grantRow.authorization_id
        || queryThread.agentId !== handoff.agentId || queryThread.scopeDigest !== queryThreadScopeDigest(handoff.snapshot))
      || grantRow.instructions_digest !== createHash('sha256').update(employee.instructions ?? '', 'utf8').digest('hex')
      || grantRow.model_selection_json !== JSON.stringify(modelSelection) || row.execution_model_selection_json !== grantRow.model_selection_json
      || grantRow.provider_id !== provider || grantRow.model_id !== model
      || (grantRow.allow_archive_excerpts === 1 && (!archiveBindingId
        || grantRow.archive_scope_digest !== this.getNativeTextArchiveScopeDigest(row.id, archiveBindingId)))
      || row.scope_binding_sha256 !== executionScopeBindingDigest(proof)) return { authorized: false, covered: true };
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()) {
      const workflowTask = this.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(row.id);
      if (workflowTask && !this.isGoalWorkflowContinuationTaskValid(workflowTask, handoff, this.getNativeTextAuthorization(row.id))) {
        if (this.isGoalWorkflowContinuationTaskValid(workflowTask, handoff, this.getNativeTextAuthorization(row.id), { allowBudgetExhausted: true })) {
          return { authorized: false, covered: true, reason: 'model-request-budget-exhausted' };
        }
        return { authorized: false, covered: true };
      }
    }
    return { authorized: true, covered: true, authorizationId: grantRow.authorization_id };
  }

  readReviewableResult(handoffId, stale = false) {
    if (taskIsHidden(this.db, 'handoff', handoffId)) throw new Error('task-lifecycle-hidden');
    const row = this.db.prepare(`SELECT id, execution_status, execution_session_id, execution_result_json
      FROM workbench_handoffs WHERE id=?`).get(handoffId);
    return reviewableResultFromRow(row, stale);
  }

  assertReviewResultCurrent(request) {
    const current = this.readReviewableResult(request.handoffId, true);
    if (current.sessionId !== request.sessionId || current.resultDigest !== request.resultDigest) throw new Error('review-result-stale');
    return current;
  }

  createReviewRequest(input, onSaved = null) {
    if (onSaved !== null && typeof onSaved !== 'function') throw new Error('review-request-callback-invalid');
    const handoffId = requiredText(input?.handoffId, 'handoff-id', 80);
    const risk = input?.risk;
    if (!['ordinary', 'important', 'irreversible', 'outside_scope'].includes(risk)) throw new Error('invalid-review-risk');
    const rationale = requiredText(input.rationale, 'review-rationale', 1000);
    const authorizationRef = optionalText(input.authorizationRef, 'authorization-ref', 240);
    const escalateRequestId = input.escalateRequestId == null ? null : requiredText(input.escalateRequestId, 'review-request-id', 80);
    if (!escalateRequestId && risk === 'ordinary' && !authorizationRef) throw new Error('review-authorization-required');
    if (escalateRequestId && risk === 'ordinary') throw new Error('invalid-review-escalation');
    return this.transaction(() => {
      const current = this.readReviewableResult(handoffId);
      if (input.expectedResultDigest !== undefined && input.expectedResultDigest !== current.resultDigest) throw new Error('review-result-stale');
      const existing = this.db.prepare('SELECT * FROM workbench_review_requests WHERE handoff_id=?').get(handoffId);
      if (escalateRequestId) {
        if (hasReviewRequestHistory(this.db) && this.db.prepare('SELECT 1 FROM workbench_review_request_history WHERE id=?').get(escalateRequestId)) throw new Error('review-result-stale');
        if (!existing || existing.id !== escalateRequestId) throw new Error('review-request-conflict');
        if (existing.session_id !== current.sessionId || existing.result_digest !== current.resultDigest) throw new Error('review-result-stale');
        if (existing.status === 'pending_user' && existing.escalated_at && existing.risk === risk && existing.escalation_reason === rationale) {
          const request = toReviewRequest(existing);
          onSaved?.(request);
          return request;
        }
        if (existing.risk !== 'ordinary' || existing.status !== 'pending_review' || existing.decided_at !== null) throw new Error('review-request-conflict');
        const updated = this.db.prepare("UPDATE workbench_review_requests SET risk=?,status='pending_user',escalation_reason=?,escalated_at=?,reviewer_id=NULL,review_evidence=NULL,review_signature=NULL,reviewer_key_fingerprint=NULL WHERE id=? AND risk='ordinary' AND status='pending_review' AND decided_at IS NULL AND session_id=? AND result_digest=?").run(risk, rationale, new Date().toISOString(), escalateRequestId, current.sessionId, current.resultDigest);
        if (Number(updated.changes) !== 1) throw new Error('review-request-conflict');
        const request = toReviewRequest(this.db.prepare('SELECT * FROM workbench_review_requests WHERE id=?').get(escalateRequestId));
        onSaved?.(request);
        return request;
      }
      if (existing) {
        if (existing.session_id !== current.sessionId || existing.result_digest !== current.resultDigest) {
          if (input.expectedResultDigest !== current.resultDigest) throw new Error('review-result-stale');
          this.db.exec(REVIEW_REQUEST_HISTORY_DDL);
          this.db.prepare(`INSERT INTO workbench_review_request_history (${REVIEW_REQUEST_COLUMNS},archived_at)
            SELECT ${REVIEW_REQUEST_COLUMNS},? FROM workbench_review_requests WHERE id=?`)
            .run(new Date().toISOString(), existing.id);
          this.db.prepare('DELETE FROM workbench_review_requests WHERE id=?').run(existing.id);
        } else {
          if (existing.risk !== risk || existing.rationale !== rationale || existing.authorization_ref !== authorizationRef) throw new Error('review-request-conflict');
          const request = toReviewRequest(existing);
          onSaved?.(request);
          return request;
        }
      }
      const id = randomUUID();
      this.db.prepare(`INSERT INTO workbench_review_requests
        (id,handoff_id,session_id,result_digest,result_summary,risk,rationale,authorization_ref,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
        id, handoffId, current.sessionId, current.resultDigest, current.resultSummary, risk, rationale, authorizationRef,
        risk === 'ordinary' ? 'pending_review' : 'pending_user', new Date().toISOString(),
      );
      const request = toReviewRequest(this.db.prepare('SELECT * FROM workbench_review_requests WHERE id=?').get(id));
      onSaved?.(request);
      return request;
    });
  }

  decideReviewRequest(input) {
    const id = requiredText(input?.id, 'review-request-id', 80);
    const decision = input?.decision;
    if (!['accept', 'reject'].includes(decision)) throw new Error('invalid-review-decision');
    const reason = requiredText(input.reason, 'review-reason', 1000);
    return this.transaction(() => {
      const request = this.db.prepare('SELECT * FROM workbench_review_requests WHERE id=?').get(id);
      if (!request) throw new Error(hasReviewRequestHistory(this.db) && this.db.prepare('SELECT 1 FROM workbench_review_request_history WHERE id=?').get(id) ? 'review-result-stale' : 'review-request-not-found');
      if (request.risk === 'ordinary') throw new Error('review-independent-review-required');
      if (request.status === 'pending_review') throw new Error('review-independent-review-required');
      if (request.status !== 'pending_user') {
        const expectedStatus = decision === 'accept' ? 'accepted' : 'rejected';
        if (request.status !== expectedStatus || request.decided_by !== 'owner' || request.reason !== reason) throw new Error('review-request-conflict');
        this.assertReviewResultCurrent(toReviewRequest(request));
        return toReviewRequest(request);
      }
      this.assertReviewResultCurrent(toReviewRequest(request));
      const updated = this.db.prepare(`UPDATE workbench_review_requests SET status=?,decided_at=?,decided_by='owner',reason=?
        WHERE id=? AND status='pending_user'`).run(decision === 'accept' ? 'accepted' : 'rejected', new Date().toISOString(), reason, id);
      if (Number(updated.changes) !== 1) throw new Error('review-request-already-decided');
      return toReviewRequest(this.db.prepare('SELECT * FROM workbench_review_requests WHERE id=?').get(id));
    });
  }

  submitIndependentReview(input) {
    const id = requiredText(input?.id, 'review-request-id', 80);
    const reviewerId = requiredText(input?.reviewerId, 'reviewer-id', 80);
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(reviewerId)) throw new Error('invalid-reviewer-id');
    const decision = input?.decision;
    if (!['accept', 'reject'].includes(decision)) throw new Error('invalid-review-decision');
    const evidence = requiredText(input.evidence, 'review-evidence', 1000);
    const signature = input.signature;
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM workbench_review_requests WHERE id=?').get(id);
      if (!row) throw new Error(hasReviewRequestHistory(this.db) && this.db.prepare('SELECT 1 FROM workbench_review_request_history WHERE id=?').get(id) ? 'review-result-stale' : 'review-request-not-found');
      if (row.risk !== 'ordinary') throw new Error('review-independent-not-allowed');
      if (row.status !== 'pending_review') {
        const expectedStatus = decision === 'accept' ? 'accepted' : 'rejected';
        if (row.status !== expectedStatus || row.decided_by !== 'independent' || row.reviewer_id !== reviewerId
          || row.review_evidence !== evidence || row.review_signature !== signature) throw new Error('review-request-conflict');
        this.assertReviewResultCurrent(toReviewRequest(row));
        const payload = independentReviewPayload(toReviewRequest(row), { reviewerId, decision, evidence });
        verifyIndependentReviewSignature(this.reviewers, reviewerId, payload, signature);
        return toReviewRequest(row);
      }
      this.assertReviewResultCurrent(toReviewRequest(row));
      const request = toReviewRequest(row);
      const payload = independentReviewPayload(request, { reviewerId, decision, evidence });
      const fingerprint = verifyIndependentReviewSignature(this.reviewers, reviewerId, payload, signature);
      const updated = this.db.prepare(`UPDATE workbench_review_requests SET status=?,decided_at=?,decided_by='independent',reason=?,
        reviewer_id=?,review_evidence=?,review_signature=?,reviewer_key_fingerprint=? WHERE id=? AND status='pending_review' AND risk='ordinary'`)
        .run(decision === 'accept' ? 'accepted' : 'rejected', new Date().toISOString(), evidence, reviewerId, evidence, signature, fingerprint, id);
      if (Number(updated.changes) !== 1) throw new Error('review-request-already-decided');
      return toReviewRequest(this.db.prepare('SELECT * FROM workbench_review_requests WHERE id=?').get(id));
    });
  }

  requireEligibleAgent(agentId, projectName) {
    const agent = this.org.listAgents().find((row) => row.id === agentId);
    if (!agent || agent.status !== 'enabled') throw new Error('agent-unavailable');
    if (agent.projectName !== null && agent.projectName !== projectName) throw new Error('agent-project-mismatch');
    return agent;
  }

  subscribeExecutionCapacity(listener) {
    if(this.closed || typeof listener!=='function') throw new Error('execution-capacity-listener-invalid');
    let channel=executionCapacityChannels.get(this);
    if(!channel) {channel={listeners:new Set(),pending:false};executionCapacityChannels.set(this,channel);}
    channel.listeners.add(listener);
    return ()=>channel.listeners.delete(listener);
  }

  notifyExecutionCapacityChanged() {
    const channel=executionCapacityChannels.get(this);
    if(this.closed || !channel?.listeners.size) return;
    channel.revision=Symbol();
    if(channel.pending) return;
    channel.pending=true;
    queueMicrotask(()=>{
      channel.pending=false;
      if(this.closed) return;
      const revision=channel.revision;
      for(const listener of [...channel.listeners]) {
        if(!channel.listeners.has(listener)) continue;
        try {Promise.resolve(listener(revision)).catch(()=>{});} catch {}
      }
    });
  }

  transaction(fn) {
    if (this.db.isTransaction) {
      this.db.exec('SAVEPOINT workbench_nested');
      try {
        const value = fn();
        this.db.exec('RELEASE workbench_nested');
        return value;
      } catch (error) {
        this.db.exec('ROLLBACK TO workbench_nested; RELEASE workbench_nested');
        throw error;
      }
    }
    // Observe capacity only while schedulers subscribe. Publish after COMMIT, never on rollback.
    const observing=executionCapacityChannels.get(this)?.listeners.size>0;
    const before=observing?{ids:this.claimedHandoffIds(),max:this.getMaxExecutionConcurrency()}:null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      const after=observing?{ids:new Set(this.claimedHandoffIds()),max:this.getMaxExecutionConcurrency()}:null;
      this.db.exec('COMMIT');
      if(before && (after.max>before.max || before.ids.some(id=>!after.ids.has(id)))) this.notifyExecutionCapacityChanged();
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearReviewDigestCache(this);
    executionCapacityChannels.get(this)?.listeners.clear();
    this.syntheticArchiveDrill.close();
    this.syntheticReadBroker.close();
    this.syntheticOfflineTrial.close();
    this.db.close();
  }
}
