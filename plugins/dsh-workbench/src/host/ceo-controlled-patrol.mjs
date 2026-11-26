import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { MAX_CEO_PATROL_GRANT_DAYS } from '../shared/contracts.mjs';
import { execAtomicSchema } from './sqlite-schema-batch.mjs';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS workbench_ceo_controlled_grants (
    grant_id TEXT PRIMARY KEY,
    project_name TEXT NOT NULL,
    card_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    model_selection_json TEXT NOT NULL,
    data_scope_json TEXT NOT NULL,
    data_scope_digest TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    max_patrols INTEGER NOT NULL CHECK (max_patrols BETWEEN 1 AND 1000),
    max_dispatches INTEGER NOT NULL CHECK (max_dispatches BETWEEN 0 AND 1000),
    max_model_requests INTEGER NOT NULL CHECK (max_model_requests BETWEEN 1 AND 1000),
    patrols INTEGER NOT NULL DEFAULT 0 CHECK (patrols >= 0),
    dispatches INTEGER NOT NULL DEFAULT 0 CHECK (dispatches >= 0),
    model_requests INTEGER NOT NULL DEFAULT 0 CHECK (model_requests >= 0),
    issued_by TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    revoked_by TEXT,
    revoked_at TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_ceo_controlled_active_project
    ON workbench_ceo_controlled_grants(project_name) WHERE revoked_at IS NULL;
  CREATE TABLE IF NOT EXISTS workbench_ceo_controlled_occurrences (
    occurrence_id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES workbench_ceo_controlled_grants(grant_id),
    project_name TEXT NOT NULL,
    trigger_source TEXT NOT NULL DEFAULT 'dsh-schedule' CHECK (trigger_source IN ('dsh-schedule','plugin-lifecycle')),
    schedule_id TEXT NOT NULL,
    scheduled_at TEXT NOT NULL,
    business_fingerprint TEXT,
    handoff_id TEXT UNIQUE,
    native_authorization_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('reserved','queued','running','blocked','outcome_unknown','completed','cancelled')),
    reason TEXT,
    closed_by TEXT,
    resume_claimed_by TEXT,
    resume_claimed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_ceo_controlled_project_single_flight
    ON workbench_ceo_controlled_occurrences(project_name)
    WHERE status IN ('reserved','queued','running','blocked','outcome_unknown');
  CREATE TABLE IF NOT EXISTS workbench_ceo_controlled_dispatches (
    dispatch_id TEXT PRIMARY KEY,
    parent_handoff_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL REFERENCES workbench_ceo_controlled_occurrences(occurrence_id),
    grant_id TEXT NOT NULL REFERENCES workbench_ceo_controlled_grants(grant_id),
    project_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('reserved','completed','outcome_unknown')),
    assignment_id TEXT,
    handoff_id TEXT,
    result_kind TEXT NOT NULL DEFAULT 'assignment' CHECK (result_kind IN ('assignment','no-work','blocked')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_ceo_controlled_model_claims (
    attempt_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    grant_id TEXT NOT NULL REFERENCES workbench_ceo_controlled_grants(grant_id),
    occurrence_id TEXT NOT NULL REFERENCES workbench_ceo_controlled_occurrences(occurrence_id),
    status TEXT NOT NULL CHECK (status IN ('reserved','authorized','denied','outcome_unknown')),
    created_at TEXT NOT NULL,
    UNIQUE(session_id,request_id,attempt_id)
  ) STRICT;
`;

const requiredText = (value, max, code) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(code);
  return value.trim();
};
const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const normalizeDataScope = (value) => {
  if (!isRecord(value) || Reflect.ownKeys(value).some((key) => !['allowArchiveExcerpts','archiveBindingId','archiveScopeDigest'].includes(key))
    || Reflect.ownKeys(value).some((key) => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))
    || typeof value.allowArchiveExcerpts !== 'boolean') throw new Error('ceo-controlled-data-scope-invalid');
  if (!value.allowArchiveExcerpts) {
    if (value.archiveBindingId != null || value.archiveScopeDigest != null) throw new Error('ceo-controlled-data-scope-invalid');
    return { allowArchiveExcerpts: false, archiveBindingId: null, archiveScopeDigest: null };
  }
  if (typeof value.archiveBindingId !== 'string' || !value.archiveBindingId.trim()
    || typeof value.archiveScopeDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(value.archiveScopeDigest)) {
    throw new Error('ceo-controlled-data-scope-invalid');
  }
  return { allowArchiveExcerpts: true, archiveBindingId: value.archiveBindingId.trim(), archiveScopeDigest: value.archiveScopeDigest };
};
const normalizeModelSelection = (value) => {
  if (!isRecord(value) || Reflect.ownKeys(value).length !== 2
    || !Reflect.ownKeys(value).every((key) => ['source', 'selection'].includes(key))
    || Reflect.ownKeys(value).some((key) => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))) {
    throw new Error('ceo-controlled-model-selection-invalid');
  }
  const source = value.source;
  if (source === 'dsh-default' && value.selection === null) return { source, selection: null };
  if (source === 'agent' && isRecord(value.selection) && Reflect.ownKeys(value.selection).length === 2
    && Reflect.ownKeys(value.selection).every((key) => ['provider', 'model'].includes(key))
    && Reflect.ownKeys(value.selection).every((key) => Object.hasOwn(Object.getOwnPropertyDescriptor(value.selection, key) ?? {}, 'value'))) {
    return { source, selection: {
      provider: requiredText(value.selection.provider, 120, 'ceo-controlled-model-selection-invalid'),
      model: requiredText(value.selection.model, 160, 'ceo-controlled-model-selection-invalid'),
    } };
  }
  throw new Error('ceo-controlled-model-selection-invalid');
};
const scopeJson = (value) => {
  if (!isRecord(value)) throw new Error('ceo-controlled-data-scope-invalid');
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string' || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))) {
    throw new Error('ceo-controlled-data-scope-invalid');
  }
  return JSON.stringify(Object.fromEntries(keys.sort().map((key) => [key, value[key]])));
};
const previewDigest = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

export function createCeoControlledPatrolService({ store, isOwnerAction, verifyScheduledOccurrence,
  resolveFrozenScope, issueTaskNativeAuthorization, authorizeNativeRequest, enqueueHandoff,
  verifyCEORequest, dispatchRequiredArchiveMaintenance: runArchiveMaintenanceDispatch, now = Date.now } = {}) {
  if (!store?.db || typeof store.createHandoff !== 'function' || typeof store.getHandoff !== 'function'
    || typeof isOwnerAction !== 'function' || typeof verifyScheduledOccurrence !== 'function'
    || typeof resolveFrozenScope !== 'function' || typeof issueTaskNativeAuthorization !== 'function'
    || typeof authorizeNativeRequest !== 'function' || typeof enqueueHandoff !== 'function'
    || typeof verifyCEORequest !== 'function' || typeof runArchiveMaintenanceDispatch !== 'function'
    || typeof now !== 'function') {
    throw new Error('ceo-controlled-patrol-dependencies-invalid');
  }
  execAtomicSchema(store.db, SCHEMA);
  const dispatchColumns = store.db.prepare('PRAGMA table_info(workbench_ceo_controlled_dispatches)').all().map((column) => column.name);
  if (!dispatchColumns.includes('result_kind')) store.db.exec("ALTER TABLE workbench_ceo_controlled_dispatches ADD COLUMN result_kind TEXT NOT NULL DEFAULT 'assignment' CHECK (result_kind IN ('assignment','no-work','blocked'))");
  const occurrenceColumns = store.db.prepare('PRAGMA table_info(workbench_ceo_controlled_occurrences)').all().map((column) => column.name);
  if (!occurrenceColumns.includes('trigger_source')) store.db.exec("ALTER TABLE workbench_ceo_controlled_occurrences ADD COLUMN trigger_source TEXT NOT NULL DEFAULT 'dsh-schedule' CHECK (trigger_source IN ('dsh-schedule','plugin-lifecycle'))");
  if (!occurrenceColumns.includes('closed_by')) store.db.exec('ALTER TABLE workbench_ceo_controlled_occurrences ADD COLUMN closed_by TEXT');
  if (!occurrenceColumns.includes('resume_claimed_by')) store.db.exec('ALTER TABLE workbench_ceo_controlled_occurrences ADD COLUMN resume_claimed_by TEXT');
  if (!occurrenceColumns.includes('resume_claimed_at')) store.db.exec('ALTER TABLE workbench_ceo_controlled_occurrences ADD COLUMN resume_claimed_at TEXT');
  if (!occurrenceColumns.includes('continuation_receipt_id')) store.db.exec('ALTER TABLE workbench_ceo_controlled_occurrences ADD COLUMN continuation_receipt_id TEXT');
  if (!occurrenceColumns.includes('business_fingerprint')) store.db.exec('ALTER TABLE workbench_ceo_controlled_occurrences ADD COLUMN business_fingerprint TEXT');
  store.db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_ceo_controlled_occurrences_grant ON workbench_ceo_controlled_occurrences(grant_id)');

  const owner = () => {
    let actor;
    try { actor = isOwnerAction(); } catch { actor = null; }
    if (!actor?.authorized || typeof actor.actorId !== 'string' || !actor.actorId.trim()) throw new Error('ceo-controlled-owner-required');
    return actor.actorId.trim();
  };
  const grantRow = (grantId) => store.db.prepare(`SELECT grant_id AS grantId,project_name AS projectName,card_id AS cardId,
    agent_id AS agentId,provider_id AS provider,model_id AS model,model_selection_json AS modelSelectionJson,
    data_scope_json AS dataScopeJson,data_scope_digest AS dataScopeDigest,expires_at AS expiresAt,
      max_patrols AS maxPatrols,max_dispatches AS maxDispatches,max_model_requests AS maxModelRequests,
    patrols,dispatches,model_requests AS modelRequests,issued_by AS issuedBy,issued_at AS issuedAt,
    revoked_by AS revokedBy,revoked_at AS revokedAt FROM workbench_ceo_controlled_grants WHERE grant_id=?`).get(grantId) ?? null;
  const getGrant = (grantId) => {
    const row = grantRow(grantId);
    return row ? { ...row, modelSelection: JSON.parse(row.modelSelectionJson), dataScope: JSON.parse(row.dataScopeJson),
      status: row.revokedAt ? 'revoked' : now() >= row.expiresAt ? 'expired'
        : row.patrols >= row.maxPatrols ? 'exhausted' : 'active' } : null;
  };
  const currentScope = async (grant) => {
    let live;
    try { live = await resolveFrozenScope(grant); } catch { throw new Error('ceo-controlled-scope-unavailable'); }
    if (!live || live.projectName !== grant.projectName || live.cardId !== grant.cardId || live.agentId !== grant.agentId
      || live.agentId !== DEFAULT_CEO_AGENT_ID || live.provider !== grant.provider || live.model !== grant.model
      || JSON.stringify(normalizeModelSelection(live.modelSelection)) !== grant.modelSelectionJson
      || scopeJson(normalizeDataScope(live.dataScope)) !== grant.dataScopeJson
      || previewDigest(normalizeDataScope(live.dataScope)) !== grant.dataScopeDigest) {
      throw new Error('ceo-controlled-scope-changed');
    }
    return live;
  };
  const assertGrantActive = (grant) => {
    if (!grant || grant.revokedAt) throw new Error('ceo-controlled-grant-revoked');
    if (now() >= grant.expiresAt) throw new Error('ceo-controlled-grant-expired');
  };

  async function interruptedContinuationBinding(handoffId, { phase = 'renew', receiptId = null } = {}) {
    owner();
    const occurrence = store.db.prepare(`SELECT occurrence_id AS occurrenceId,grant_id AS grantId,project_name AS projectName,
      schedule_id AS scheduleId,scheduled_at AS scheduledAt,handoff_id AS handoffId,native_authorization_id AS nativeAuthorizationId,
      continuation_receipt_id AS continuationReceiptId,reason,status
      FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(handoffId);
    const handoff = store.getHandoff(handoffId);
    const native = store.getNativeTextAuthorization?.(handoffId);
    const expectedStatus = phase === 'launch' ? 'queued' : 'outcome_unknown';
    if (!occurrence || occurrence.status !== expectedStatus
      || (phase === 'launch' ? occurrence.continuationReceiptId !== receiptId
        : ['reserve','validate'].includes(phase) && occurrence.continuationReceiptId != null)
      || !handoff || handoff.agentId !== DEFAULT_CEO_AGENT_ID
      || handoff.execution?.status !== 'interrupted' || handoff.execution?.result != null
      || !native || native.authorizationId !== occurrence.nativeAuthorizationId) {
      throw new Error('ceo-controlled-interrupted-recovery-binding-invalid');
    }
    const grant = getGrant(occurrence.grantId);
    assertGrantActive(grant);
    if (grant.modelRequests >= grant.maxModelRequests || grant.projectName !== occurrence.projectName
      || grant.provider !== native.provider || grant.model !== native.model
      || JSON.stringify(grant.modelSelection) !== JSON.stringify(native.modelSelection)
      || grant.dataScope.allowArchiveExcerpts !== native.allowArchiveExcerpts
      || (grant.dataScope.allowArchiveExcerpts && grant.dataScope.archiveScopeDigest !== native.archiveScopeDigest)
      || (!grant.dataScope.allowArchiveExcerpts && native.archiveScopeDigest !== null)) {
      throw new Error('ceo-controlled-interrupted-recovery-authorization-invalid');
    }
    await currentScope(grant);
    const latest = getGrant(occurrence.grantId);
    assertGrantActive(latest);
    if (latest.modelRequests >= latest.maxModelRequests) throw new Error('ceo-controlled-budget-model-requests-exhausted');
    const current = store.db.prepare(`SELECT occurrence_id AS occurrenceId,grant_id AS grantId,project_name AS projectName,
      handoff_id AS handoffId,native_authorization_id AS nativeAuthorizationId,
      continuation_receipt_id AS continuationReceiptId,status FROM workbench_ceo_controlled_occurrences
      WHERE occurrence_id=?`).get(occurrence.occurrenceId);
    if (!current || current.status !== expectedStatus || current.grantId !== latest.grantId
      || current.handoffId !== handoff.id || current.nativeAuthorizationId !== native.authorizationId
      || (phase === 'launch' && current.continuationReceiptId !== receiptId)
      || (['reserve','validate'].includes(phase) && current.continuationReceiptId != null)
      || (phase === 'renew' && current.continuationReceiptId !== occurrence.continuationReceiptId)) {
      throw new Error('ceo-controlled-interrupted-recovery-binding-stale');
    }
    return { occurrenceId: occurrence.occurrenceId, grantId: latest.grantId, projectName: latest.projectName,
      scheduleId: occurrence.scheduleId, scheduledAt: occurrence.scheduledAt, handoffId: occurrence.handoffId,
      nativeAuthorizationId: native.authorizationId, provider: latest.provider, model: latest.model,
      modelSelection: latest.modelSelection, dataScopeDigest: latest.dataScopeDigest,
      expiresAt: latest.expiresAt, maxModelRequests: latest.maxModelRequests, modelRequests: latest.modelRequests,
      continuationReceiptId: occurrence.continuationReceiptId,
      nativeRenewed: occurrence.status === 'outcome_unknown' && occurrence.reason === 'owner-renewed-native-authorization'
        && occurrence.continuationReceiptId == null };
  }

  async function previewOwnerGrant(input) {
    owner();
    if (!isRecord(input) || Reflect.ownKeys(input).some((key) => !['projectName','cardId','agentId',
      'modelSelection','dataScope','expiresAt','maxPatrols','maxDispatches','maxModelRequests'].includes(key))) {
      throw new Error('ceo-controlled-grant-invalid');
    }
    const projectName = requiredText(input.projectName, 120, 'ceo-controlled-grant-invalid');
    const cardId = requiredText(input.cardId, 80, 'ceo-controlled-grant-invalid');
    const agentId = requiredText(input.agentId, 80, 'ceo-controlled-grant-invalid');
    const modelSelection = normalizeModelSelection(input.modelSelection);
    const modelSelectionJson = JSON.stringify(modelSelection);
    const dataScope = normalizeDataScope(input.dataScope);
    const dataScopeJson = scopeJson(dataScope);
    if (agentId !== DEFAULT_CEO_AGENT_ID
      || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now()
      || input.expiresAt > now() + MAX_CEO_PATROL_GRANT_DAYS * 86_400_000
      || !Number.isSafeInteger(input.maxPatrols) || input.maxPatrols < 1 || input.maxPatrols > 1000
      || !Number.isSafeInteger(input.maxDispatches) || input.maxDispatches < 0 || input.maxDispatches > 1000
      || !Number.isSafeInteger(input.maxModelRequests) || input.maxModelRequests < 1 || input.maxModelRequests > 1000) {
      throw new Error('ceo-controlled-grant-invalid');
    }
    const card = store.getCard?.(cardId);
    const profile = store.getEnabledAgentProfile?.(agentId);
    if (!card || card.projectName !== projectName || !profile) throw new Error('ceo-controlled-project-binding-invalid');
    let live;
    try { live = await resolveFrozenScope({ projectName, cardId, agentId, modelSelection, dataScope }); }
    catch { throw new Error('ceo-controlled-scope-unavailable'); }
    if (!live || typeof live.provider !== 'string' || typeof live.model !== 'string'
      || JSON.stringify(normalizeModelSelection(live.modelSelection)) !== modelSelectionJson
      || scopeJson(normalizeDataScope(live.dataScope)) !== dataScopeJson) {
      throw new Error('ceo-controlled-scope-invalid');
    }
    const preview = { projectName, cardId, agentId, provider: live.provider, model: live.model,
      modelSelection, dataScope, dataScopeDigest: previewDigest(dataScope),
      expiresAt: input.expiresAt, maxPatrols: input.maxPatrols, maxDispatches: input.maxDispatches,
      maxModelRequests: input.maxModelRequests };
    return { ...preview, previewDigest: previewDigest(preview) };
  }

  async function issueOwnerGrant(input) {
    const issuedBy = owner();
    if (!isRecord(input) || Reflect.ownKeys(input).some((key) => !['projectName','cardId','agentId',
      'modelSelection','dataScope','expiresAt','maxPatrols','maxDispatches','maxModelRequests','expectedPreviewDigest'].includes(key))
      || typeof input.expectedPreviewDigest !== 'string') throw new Error('ceo-controlled-grant-invalid');
    const preview = await previewOwnerGrant(Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'expectedPreviewDigest')));
    if (input.expectedPreviewDigest !== preview.previewDigest) throw new Error('ceo-controlled-grant-preview-stale');
    const grantId = randomUUID();
    const issuedAt = new Date(now()).toISOString();
    store.db.prepare(`INSERT INTO workbench_ceo_controlled_grants
      (grant_id,project_name,card_id,agent_id,provider_id,model_id,model_selection_json,data_scope_json,data_scope_digest,
       expires_at,max_patrols,max_dispatches,max_model_requests,issued_by,issued_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(grantId, preview.projectName, preview.cardId, preview.agentId, preview.provider, preview.model,
        JSON.stringify(preview.modelSelection), JSON.stringify(preview.dataScope), preview.dataScopeDigest,
        preview.expiresAt, preview.maxPatrols, preview.maxDispatches, preview.maxModelRequests, issuedBy, issuedAt);
    return getGrant(grantId);
  }

  function revokeOwnerGrant(grantId) {
    const revokedBy = owner();
    requiredText(grantId, 80, 'ceo-controlled-grant-id-invalid');
    const changed = store.db.prepare(`UPDATE workbench_ceo_controlled_grants SET revoked_by=?,revoked_at=?
      WHERE grant_id=? AND revoked_at IS NULL`).run(revokedBy, new Date(now()).toISOString(), grantId);
    return { revoked: Number(changed.changes) === 1, grant: getGrant(grantId) };
  }

  function listOwnerState() {
    owner();
    const grants = store.db.prepare('SELECT grant_id AS grantId FROM workbench_ceo_controlled_grants ORDER BY issued_at DESC').all()
      .map(({ grantId }) => getGrant(grantId));
    const occurrences = store.db.prepare(`SELECT occurrence_id AS occurrenceId,grant_id AS grantId,project_name AS projectName,
      trigger_source AS triggerSource,schedule_id AS scheduleId,scheduled_at AS scheduledAt,handoff_id AS handoffId,native_authorization_id AS nativeAuthorizationId,
      status,reason,closed_by AS closedBy,resume_claimed_by AS resumeClaimedBy,resume_claimed_at AS resumeClaimedAt,
      created_at AS createdAt,updated_at AS updatedAt
      FROM workbench_ceo_controlled_occurrences ORDER BY created_at DESC LIMIT 100`).all();
    return { grants, occurrences };
  }

  function resolveOwnerCheckHistory(checks) {
    owner();
    const lookup = store.db.prepare(`SELECT handoff_id AS handoffId,status AS occurrenceStatus
      FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`);
    return checks.map((check) => {
      const occurrence = check.relatedOccurrenceId ? lookup.get(check.relatedOccurrenceId) : null;
      return occurrence ? { ...check, ...occurrence } : check;
    });
  }

  function closeKnownBlockedOccurrence(occurrenceId) {
    const closedBy = owner();
    requiredText(occurrenceId, 200, 'ceo-controlled-occurrence-invalid');
    const row = store.db.prepare('SELECT handoff_id AS handoffId,status,reason FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?').get(occurrenceId);
    const knownPreflightReason = typeof row?.reason === 'string'
      && ['ceo-controlled-budget-model-requests-exhausted', 'ceo-controlled-grant-expired', 'ceo-controlled-grant-revoked',
        'ceo-controlled-scope-changed', 'ceo-controlled-scope-unavailable', 'ceo-controlled-task-native-grant-invalid'].includes(row.reason);
    if (!row || row.status !== 'blocked' || row.handoffId || !knownPreflightReason) throw new Error('ceo-controlled-occurrence-not-closable');
    const updated = store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='cancelled',closed_by=?,updated_at=?
      WHERE occurrence_id=? AND status='blocked' AND handoff_id IS NULL AND reason=?`).run(closedBy, new Date(now()).toISOString(), occurrenceId, row.reason);
    return { closed: Number(updated.changes) === 1, occurrenceId, closedBy };
  }

  function unstartedTuple(occurrence, { requireActiveNative = true } = {}) {
    if (!occurrence?.handoffId) return null;
    const handoff = store.getHandoff(occurrence.handoffId);
    const native = store.getNativeTextAuthorization?.(occurrence.handoffId);
    if (!handoff || handoff.agentId !== DEFAULT_CEO_AGENT_ID || !['pending','queued','queued_paused'].includes(handoff.execution?.status)
      || handoff.execution?.sessionId || handoff.execution?.requestId || handoff.execution?.promptIntentAt
      || handoff.execution?.promptIntentSessionId || handoff.execution?.promptIntentRequestId
      || !['queued','queued_paused'].includes(handoff.execution?.queue?.state) || !native || native.authorizationId !== occurrence.nativeAuthorizationId
      || native.employeeId !== handoff.agentId || native.modelRequests !== 0
      || requireActiveNative && (native.revokedAt || native.status !== 'active' || now() >= native.expiresAt)) return null;
    return { handoff, native };
  }

  async function resumeKnownPendingOccurrence(occurrenceId) {
    const resumedBy = owner();
    requiredText(occurrenceId, 200, 'ceo-controlled-occurrence-invalid');
    const occurrence = store.db.prepare(`SELECT occurrence_id AS occurrenceId,grant_id AS grantId,handoff_id AS handoffId,
      native_authorization_id AS nativeAuthorizationId,status,resume_claimed_at AS resumeClaimedAt
      FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get(occurrenceId);
    if (!occurrence || occurrence.status !== 'queued' || occurrence.resumeClaimedAt) throw new Error('ceo-controlled-pending-resume-unavailable');
    let tuple = unstartedTuple(occurrence);
    if (!tuple) throw new Error('ceo-controlled-pending-resume-evidence-invalid');
    const grant = getGrant(occurrence.grantId);
    try {
      assertGrantActive(grant);
      if (grant.modelRequests >= grant.maxModelRequests) throw new Error('ceo-controlled-budget-model-requests-exhausted');
      await currentScope(grant);
    } catch (error) { throw new Error(error?.message || 'ceo-controlled-pending-resume-authorization-stale'); }
    const latestGrant = getGrant(occurrence.grantId);
    assertGrantActive(latestGrant);
    if (latestGrant.modelRequests >= latestGrant.maxModelRequests) throw new Error('ceo-controlled-budget-model-requests-exhausted');
    tuple = unstartedTuple(occurrence);
    if (!tuple || tuple.handoff.id !== occurrence.handoffId
      || tuple.native.authorizationId !== occurrence.nativeAuthorizationId) throw new Error('ceo-controlled-pending-resume-evidence-invalid');
    const claimed = store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET resume_claimed_by=?,resume_claimed_at=?,updated_at=?
      WHERE occurrence_id=? AND grant_id=? AND handoff_id=? AND native_authorization_id=? AND status='queued' AND resume_claimed_at IS NULL`)
      .run(resumedBy, new Date(now()).toISOString(), new Date(now()).toISOString(), occurrenceId, occurrence.grantId,
        occurrence.handoffId, occurrence.nativeAuthorizationId);
    if (Number(claimed.changes) !== 1) throw new Error('ceo-controlled-pending-resume-raced');
    try {
      const queued = await enqueueHandoff({ handoff: tuple.handoff, occurrenceId, grantId: latestGrant.grantId, ownerResume: true });
      const latest = store.getHandoff(occurrence.handoffId);
      if (queued !== true || ['pending','queued_paused'].includes(latest?.execution?.status)) {
        throw new Error('ceo-controlled-pending-resume-not-started');
      }
      return { status: latest.execution.status === 'completed' ? 'completed'
        : latest.execution.status === 'queued' ? 'queued' : 'started', occurrenceId,
        handoffId: occurrence.handoffId, resumedBy };
    } catch (error) {
      const latest = store.getHandoff(occurrence.handoffId);
      const noPrompt = ['pending','queued','queued_paused'].includes(latest?.execution?.status)
        && !latest.execution.sessionId && !latest.execution.requestId
        && !latest.execution.promptIntentAt && store.getNativeTextAuthorization(occurrence.handoffId)?.modelRequests === 0;
      store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status=?,reason=?,updated_at=?
        WHERE occurrence_id=? AND status='queued' AND resume_claimed_at IS NOT NULL`)
        .run(noPrompt ? 'blocked' : 'outcome_unknown', noPrompt ? 'ceo-controlled-resume-known-not-started' : 'ceo-controlled-resume-outcome-unknown',
          new Date(now()).toISOString(), occurrenceId);
      return { status: noPrompt ? 'blocked' : 'outcome_unknown', reason: noPrompt
        ? 'ceo-controlled-resume-known-not-started' : 'ceo-controlled-resume-outcome-unknown', occurrenceId, handoffId: occurrence.handoffId };
    }
  }

  function closeKnownUnstartedOccurrence(occurrenceId) {
    const closedBy = owner();
    requiredText(occurrenceId, 200, 'ceo-controlled-occurrence-invalid');
    const occurrence = store.db.prepare(`SELECT occurrence_id AS occurrenceId,grant_id AS grantId,handoff_id AS handoffId,
      native_authorization_id AS nativeAuthorizationId,status,reason,resume_claimed_at AS resumeClaimedAt
      FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get(occurrenceId);
    if (!occurrence || !['queued','blocked'].includes(occurrence.status)
      || occurrence.status === 'queued' && occurrence.resumeClaimedAt
      || occurrence.status === 'blocked' && occurrence.reason !== 'ceo-controlled-resume-known-not-started'
      || !unstartedTuple(occurrence, { requireActiveNative: false })) {
      throw new Error('ceo-controlled-pending-close-evidence-invalid');
    }
    return store.transaction(() => {
      const current = store.db.prepare(`SELECT status,handoff_id AS handoffId,native_authorization_id AS nativeAuthorizationId,
        reason,resume_claimed_at AS resumeClaimedAt
        FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get(occurrenceId);
      if (!current || !['queued','blocked'].includes(current.status) || current.handoffId !== occurrence.handoffId
        || current.nativeAuthorizationId !== occurrence.nativeAuthorizationId
        || current.status === 'queued' && current.resumeClaimedAt
        || current.status === 'blocked' && current.reason !== 'ceo-controlled-resume-known-not-started'
        || !unstartedTuple(occurrence, { requireActiveNative: false })) {
        throw new Error('ceo-controlled-pending-close-raced');
      }
      store.db.prepare(`UPDATE workbench_execution_queue SET state='cancelled',pause_reason=NULL
        WHERE handoff_id=? AND state IN ('queued','queued_paused')
          AND EXISTS (SELECT 1 FROM workbench_handoffs WHERE id=? AND execution_status='pending')`)
        .run(occurrence.handoffId, occurrence.handoffId);
      const cancelled = store.getHandoff(occurrence.handoffId);
      if (cancelled.execution?.status !== 'cancelled') throw new Error('ceo-controlled-pending-close-task-not-cancelled');
      store.revokeNativeTextAuthorization(occurrence.handoffId, occurrence.nativeAuthorizationId);
      const updated = store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='cancelled',closed_by=?,updated_at=?
        WHERE occurrence_id=? AND handoff_id=? AND native_authorization_id=? AND status=?`)
        .run(closedBy, new Date(now()).toISOString(), occurrenceId, occurrence.handoffId, occurrence.nativeAuthorizationId, current.status);
      if (Number(updated.changes) !== 1) throw new Error('ceo-controlled-pending-close-raced');
      return { closed: true, occurrenceId, handoffId: occurrence.handoffId, closedBy };
    });
  }

  async function acceptVerifiedOccurrence(verified, { assertCurrent = () => {}, assertSourceCurrent = () => {},
    assertAdmissionCurrent = () => {}, businessFingerprint = null, readScheduleFingerprint = () => null, onBudgetReserved } = {}) {
    const assertLive = () => { assertCurrent(); assertSourceCurrent(); };
    assertLive();
    if (!isRecord(verified) || !['dsh-schedule','plugin-lifecycle'].includes(verified.triggerSource ?? 'dsh-schedule')) {
      throw new Error('ceo-controlled-occurrence-invalid');
    }
    const occurrenceId = requiredText(verified.occurrenceId, 200, 'ceo-controlled-occurrence-invalid');
    const scheduleId = requiredText(verified.scheduleId, 120, 'ceo-controlled-occurrence-invalid');
    const scheduledAt = requiredText(verified.scheduledAt, 80, 'ceo-controlled-occurrence-invalid');
    if (!Number.isFinite(Date.parse(scheduledAt)) || verified.verified !== true
      || verified.occurrenceId !== occurrenceId
      || verified.scheduleId !== scheduleId || verified.scheduledAt !== scheduledAt
      || typeof verified.projectName !== 'string') throw new Error('ceo-controlled-occurrence-unverified');
    const triggerSource = verified.triggerSource ?? 'dsh-schedule';
    if (businessFingerprint !== null && (typeof businessFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(businessFingerprint))) {
      throw new Error('ceo-controlled-business-fingerprint-invalid');
    }
    const replay = () => {
      const existing = store.db.prepare(`SELECT status,schedule_id AS scheduleId,scheduled_at AS scheduledAt,trigger_source AS triggerSource
        FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get(occurrenceId);
      if (!existing) return null;
      if (existing.scheduleId !== scheduleId || existing.triggerSource !== triggerSource
        || (triggerSource !== 'plugin-lifecycle' && existing.scheduledAt !== scheduledAt)) throw new Error('ceo-controlled-occurrence-tuple-changed');
      return { status: existing.status === 'outcome_unknown' ? 'outcome_unknown' : 'duplicate', occurrenceId, handoff: null };
    };
    const existing = replay();
    if (existing && triggerSource === 'dsh-schedule') return existing;
    const grant = verified.grantId
      ? store.db.prepare(`SELECT grant_id AS grantId FROM workbench_ceo_controlled_grants
        WHERE project_name=? AND grant_id=? AND revoked_at IS NULL`).get(verified.projectName, verified.grantId)
      : store.db.prepare(`SELECT grant_id AS grantId FROM workbench_ceo_controlled_grants
        WHERE project_name=? AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1`).get(verified.projectName);
    if (!grant) return { status: 'blocked', reason: 'ceo-controlled-grant-missing', occurrenceId };
    const current = getGrant(grant.grantId);
    try { assertGrantActive(current); await currentScope(current); assertLive(); assertAdmissionCurrent(); }
    catch (error) { return { status: 'blocked', reason: error.message, occurrenceId }; }
    const priorActive = store.db.prepare(`SELECT occurrence_id AS occurrenceId FROM workbench_ceo_controlled_occurrences
      WHERE project_name=? AND status IN ('reserved','queued','running','blocked','outcome_unknown') LIMIT 1`).get(current.projectName);
    if (priorActive) reconcileOccurrence(priorActive.occurrenceId);
    const nowIso = new Date(now()).toISOString();
    try {
      store.db.exec('BEGIN IMMEDIATE');
      assertLive();
      const latest = getGrant(current.grantId);
      assertGrantActive(latest);
      assertAdmissionCurrent();
      if (businessFingerprint !== null) {
        const prior = store.db.prepare(`SELECT occurrence_id AS occurrenceId, trigger_source AS triggerSource,
          schedule_id AS scheduleId, scheduled_at AS scheduledAt, business_fingerprint AS businessFingerprint, status
          FROM workbench_ceo_controlled_occurrences WHERE grant_id=? ORDER BY rowid DESC LIMIT 1`).get(latest.grantId);
        if (prior && prior.triggerSource !== triggerSource) {
          // Legacy lifecycle IDs bind the fingerprint; legacy schedule rows require an exact intake receipt.
          const fingerprintMatches = prior.businessFingerprint !== null ? prior.businessFingerprint === businessFingerprint
            : prior.triggerSource === 'plugin-lifecycle'
              ? prior.scheduleId === 'plugin-lifecycle' && prior.occurrenceId === lifecycleOccurrenceId(latest.grantId, businessFingerprint)
              : readScheduleFingerprint(prior) === businessFingerprint;
          if (fingerprintMatches) {
            store.db.exec('ROLLBACK');
            return { status: prior.status === 'outcome_unknown' ? 'outcome_unknown' : 'duplicate',
              occurrenceId, sharedOccurrenceId: prior.occurrenceId, grantId: latest.grantId,
              reason: prior.status === 'outcome_unknown' ? 'ceo-controlled-shared-outcome-unknown' : 'ceo-controlled-change-already-claimed' };
          }
        }
      }
      const repeated = replay();
      if (repeated) {
        store.db.exec('ROLLBACK');
        return repeated;
      }
      const active = store.db.prepare(`SELECT occurrence_id AS occurrenceId FROM workbench_ceo_controlled_occurrences
        WHERE project_name=? AND status IN ('reserved','queued','running','blocked','outcome_unknown') LIMIT 1`).get(latest.projectName);
      if (active) {
        store.db.exec('ROLLBACK');
        return { status: 'blocked', reason: 'ceo-controlled-project-busy', occurrenceId, activeOccurrenceId: active.occurrenceId };
      }
      if (latest.patrols >= latest.maxPatrols) throw new Error('ceo-controlled-budget-patrols-exhausted');
      const result = store.db.prepare(`INSERT INTO workbench_ceo_controlled_occurrences
        (occurrence_id,grant_id,project_name,trigger_source,schedule_id,scheduled_at,business_fingerprint,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'reserved',?,?) ON CONFLICT(occurrence_id) DO NOTHING`)
        .run(occurrenceId, latest.grantId, latest.projectName, triggerSource, scheduleId, scheduledAt, businessFingerprint, nowIso, nowIso);
      if (Number(result.changes) !== 1) {
        store.db.exec('ROLLBACK');
        const prior = replay();
        if (prior) return prior;
        const active = store.db.prepare(`SELECT occurrence_id AS occurrenceId FROM workbench_ceo_controlled_occurrences
          WHERE project_name=? AND status IN ('reserved','queued','running','blocked','outcome_unknown') LIMIT 1`).get(latest.projectName);
        return { status: 'blocked', reason: 'ceo-controlled-project-busy', occurrenceId, activeOccurrenceId: active?.occurrenceId ?? null };
      }
      const spent = store.db.prepare(`UPDATE workbench_ceo_controlled_grants SET patrols=patrols+1
        WHERE grant_id=? AND revoked_at IS NULL AND expires_at>? AND patrols<max_patrols`).run(latest.grantId, now());
      if (Number(spent.changes) !== 1) throw new Error('ceo-controlled-grant-stale');
      store.db.exec('COMMIT');
      onBudgetReserved?.();
    } catch (error) {
      try { store.db.exec('ROLLBACK'); } catch {}
      if (['ceo-controlled-budget-patrols-exhausted','ceo-controlled-grant-stale','schedule-business-state-changed',
        'ceo-lifecycle-business-state-changed'].includes(error?.message)) {
        return { status: 'blocked', reason: error.message, occurrenceId };
      }
      const active = store.db.prepare(`SELECT occurrence_id AS occurrenceId,status FROM workbench_ceo_controlled_occurrences
        WHERE project_name=? AND status IN ('reserved','queued','running','blocked','outcome_unknown') LIMIT 1`).get(verified.projectName);
      if (active) return { status: 'blocked', reason: 'ceo-controlled-project-busy', occurrenceId, activeOccurrenceId: active.occurrenceId };
      throw error;
    }

    const reservedOccurrence = store.db.prepare('SELECT status,handoff_id AS handoffId FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?').get(occurrenceId);
    if (!reservedOccurrence || reservedOccurrence.status !== 'reserved' || reservedOccurrence.handoffId) return { status: 'outcome_unknown', occurrenceId };
    let handoff;
    let latest;
    let live;
    try {
      latest = getGrant(current.grantId);
      assertGrantActive(latest);
      if (latest.modelRequests >= latest.maxModelRequests) throw new Error('ceo-controlled-budget-model-requests-exhausted');
      live = await currentScope(latest);
      assertLive();
    } catch (error) {
      store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='blocked',reason=?,updated_at=?
        WHERE occurrence_id=? AND status='reserved' AND handoff_id IS NULL`)
        .run(error?.message || 'ceo-controlled-preflight-blocked', new Date(now()).toISOString(), occurrenceId);
      return { status: 'blocked', reason: error?.message || 'ceo-controlled-preflight-blocked', occurrenceId };
    }
    try {
      handoff = store.createHandoff({ requestId: randomUUID(), cardId: latest.cardId, agentId: latest.agentId,
        goal: `CEO 定时巡查分析。Occurrence: ${occurrenceId}。仅按已批准项目范围整理当前任务状态、风险和待确认事项；不得扩大数据范围、创建外部副作用或自行授予授权。` }, (created) => {
        const linked = store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET handoff_id=?,updated_at=?
          WHERE occurrence_id=? AND status='reserved' AND handoff_id IS NULL`).run(created.id, new Date(now()).toISOString(), occurrenceId);
        if (Number(linked.changes) !== 1) throw new Error('ceo-controlled-occurrence-link-failed');
      });
      await issueTaskNativeAuthorization({ handoff, grant: latest, occurrenceId, liveScope: live, assertCurrent: assertLive,
        expiresAt: latest.expiresAt, maxModelRequests: Math.min(100, latest.maxModelRequests - latest.modelRequests) });
      assertLive();
      const taskAuthorization = store.getNativeTextAuthorization?.(handoff.id);
      if (!taskAuthorization || taskAuthorization.handoffId !== handoff.id || taskAuthorization.employeeId !== latest.agentId
        || taskAuthorization.provider !== latest.provider || taskAuthorization.model !== latest.model
        || JSON.stringify(taskAuthorization.modelSelection) !== latest.modelSelectionJson
        || taskAuthorization.expiresAt > latest.expiresAt || taskAuthorization.expiresAt <= now()
        || taskAuthorization.maxModelRequests > Math.min(100, latest.maxModelRequests - latest.modelRequests)
        || taskAuthorization.allowArchiveExcerpts !== latest.dataScope.allowArchiveExcerpts
        || (latest.dataScope.allowArchiveExcerpts && taskAuthorization.archiveScopeDigest !== latest.dataScope.archiveScopeDigest)
        || (!latest.dataScope.allowArchiveExcerpts && taskAuthorization.archiveScopeDigest !== null)
        || taskAuthorization.status !== 'active') throw new Error('ceo-controlled-task-native-grant-invalid');
      store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET native_authorization_id=?,updated_at=?
        WHERE occurrence_id=? AND handoff_id=? AND status='reserved'`)
        .run(taskAuthorization.authorizationId, new Date(now()).toISOString(), occurrenceId, handoff.id);
      const claimed = store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='queued',updated_at=?
        WHERE occurrence_id=? AND handoff_id=? AND native_authorization_id=? AND status='reserved'`)
        .run(new Date(now()).toISOString(), occurrenceId, handoff.id, taskAuthorization.authorizationId);
      if (Number(claimed.changes) !== 1) throw new Error('ceo-controlled-launch-claim-failed');
      assertLive();
      const queued = await enqueueHandoff({ handoff, occurrenceId, grantId: latest.grantId });
      if (queued !== true) throw new Error('ceo-controlled-enqueue-not-confirmed');
      handoff = store.getHandoff(handoff.id) ?? handoff;
      return { status: 'queued', occurrenceId, grantId: latest.grantId, handoff };
    } catch {
      store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='outcome_unknown',reason=?,updated_at=?
        WHERE occurrence_id=? AND status IN ('reserved','queued')`).run('ceo-controlled-attempt-outcome-unknown', new Date(now()).toISOString(), occurrenceId);
      return { status: 'outcome_unknown', occurrenceId, handoffId: handoff?.id ?? null };
    }
  }

  async function acceptVerifiedTick(input, options = {}) {
    const assertCurrent = options.assertCurrent ?? (() => {});
    const assertLive = () => { assertCurrent(); options.assertSourceCurrent?.(); };
    assertLive();
    if (!isRecord(input) || Reflect.ownKeys(input).some((key) => !['occurrenceId','scheduleId','scheduledAt'].includes(key))) {
      throw new Error('ceo-controlled-occurrence-invalid');
    }
    const occurrenceId = requiredText(input.occurrenceId, 200, 'ceo-controlled-occurrence-invalid');
    const scheduleId = requiredText(input.scheduleId, 120, 'ceo-controlled-occurrence-invalid');
    const scheduledAt = requiredText(input.scheduledAt, 80, 'ceo-controlled-occurrence-invalid');
    if (!Number.isFinite(Date.parse(scheduledAt))) throw new Error('ceo-controlled-occurrence-invalid');
    let verified;
    try { verified = await (options.verify ?? verifyScheduledOccurrence)({ occurrenceId, scheduleId, scheduledAt }); }
    catch { verified = null; }
    assertLive();
    if (!verified || verified.verified !== true || verified.occurrenceId !== occurrenceId
      || verified.scheduleId !== scheduleId || verified.scheduledAt !== scheduledAt
      || typeof verified.projectName !== 'string') throw new Error('ceo-controlled-occurrence-unverified');
    return acceptVerifiedOccurrence(verified, options);
  }

  const lifecycleOccurrenceId = (grantId, businessFingerprint) =>
    createHash('sha256').update(`plugin-lifecycle:${grantId}:${businessFingerprint}`).digest('hex');

  function createLifecycleTickExecutor(readAuthorization, readScheduleFingerprint) {
    if (typeof readAuthorization !== 'function') throw new Error('ceo-controlled-lifecycle-authorization-reader-required');
    return async ({ trigger, businessFingerprint, scheduledAt, assertCurrent = () => {}, assertAdmissionCurrent = () => {} } = {}) => {
      if (!['startup','interval'].includes(trigger) || typeof businessFingerprint !== 'string'
        || !/^[a-f0-9]{64}$/u.test(businessFingerprint) || typeof scheduledAt !== 'string'
        || !Number.isFinite(Date.parse(scheduledAt))) throw new Error('ceo-controlled-lifecycle-tick-invalid');
      const initial = readAuthorization();
      if (!initial?.enabled || typeof initial.grantId !== 'string' || !initial.grantId.trim()
        || typeof initial.updatedAt !== 'string') return { status: 'blocked', reason: 'ceo-controlled-lifecycle-authorization-unavailable' };
      let patrolReserved = false;
      const assertLifecycleCurrent = () => {
        assertCurrent();
        const current = readAuthorization();
        if (!current?.enabled || current.grantId !== initial.grantId || current.updatedAt !== initial.updatedAt) {
          throw new Error('ceo-controlled-lifecycle-authorization-revoked');
        }
        const grant = getGrant(initial.grantId);
        assertGrantActive(grant);
        if ((!patrolReserved && grant.patrols >= grant.maxPatrols)
          || (patrolReserved && grant.patrols > grant.maxPatrols) || grant.modelRequests >= grant.maxModelRequests) {
          throw new Error('ceo-controlled-lifecycle-budget-exhausted');
        }
      };
      let grant;
      try { assertLifecycleCurrent(); grant = getGrant(initial.grantId); }
      catch (error) { return { status: 'blocked', reason: error?.message ?? 'ceo-controlled-lifecycle-authorization-unavailable' }; }
      const sourceId = 'plugin-lifecycle';
      const occurrenceId = lifecycleOccurrenceId(initial.grantId, businessFingerprint);
      assertLifecycleCurrent();
      return acceptVerifiedOccurrence({ verified: true, triggerSource: 'plugin-lifecycle', occurrenceId,
        scheduleId: sourceId, scheduledAt, projectName: grant.projectName, grantId: grant.grantId },
      { assertCurrent, assertSourceCurrent: assertLifecycleCurrent, assertAdmissionCurrent, businessFingerprint, readScheduleFingerprint,
        onBudgetReserved: () => { patrolReserved = true; } });
    };
  }

  function reconcileOccurrence(occurrenceId) {
    const occurrence = store.db.prepare(`SELECT handoff_id AS handoffId,status FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get(occurrenceId);
    if (!occurrence?.handoffId) return { updated: false, occurrence: occurrence ?? null };
    if (['completed','cancelled'].includes(occurrence.status)) return { updated: false, occurrence };
    const handoff = store.getHandoff(occurrence.handoffId);
    if (!handoff) return { updated: false, occurrence: { ...occurrence, reason: 'source-handoff-unavailable' } };
    const execution = handoff.execution;
    let status = null;
    if (execution?.status === 'cancelled') status = 'cancelled';
    else if (execution?.status === 'completed' && execution.result
      && (typeof execution.result.summary === 'string' || typeof execution.result.content === 'string')) status = 'completed';
    else if ((execution?.status === 'running' || execution?.status === 'starting') && occurrence.status === 'queued') status = 'running';
    else if ((execution?.status === 'interrupted' || execution?.status === 'failed') && ['queued','running'].includes(occurrence.status)) status = 'outcome_unknown';
    else return { updated: false, occurrence: { ...occurrence, executionStatus: execution?.status ?? 'unknown' } };
    const changed = store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status=?,reason=NULL,updated_at=?
      WHERE occurrence_id=? AND handoff_id=? AND status IN ('queued','running','blocked','outcome_unknown')
        AND ((? IN ('completed','cancelled')) OR (?='running' AND status='queued') OR (?='outcome_unknown' AND status IN ('queued','running')))`)
      .run(status, new Date(now()).toISOString(), occurrenceId, occurrence.handoffId, status, status, status);
    return { updated: Number(changed.changes) === 1,
      occurrence: store.db.prepare('SELECT * FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?').get(occurrenceId) ?? null };
  }

  async function authorizeNativeModelRequest({ attemptId, sessionId, requestId, provider, model } = {}) {
    if (typeof attemptId !== 'string' || !attemptId.trim() || attemptId.length > 120) {
      return { authorized: false, covered: true, reason: 'ceo-controlled-model-attempt-id-invalid' };
    }
    const binding = store.getNativeModelRequestBinding?.(sessionId);
    if (!binding) return { authorized: false, covered: false };
    const occurrence = store.db.prepare(`SELECT occurrence_id AS occurrenceId,grant_id AS grantId,handoff_id AS handoffId,
      native_authorization_id AS authorizationId,status
      FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(binding.handoffId);
    if (!occurrence) return { authorized: false, covered: false };
    if (binding.requestId !== requestId) return { authorized: false, covered: true, reason: 'ceo-controlled-request-binding-invalid' };
    if (!occurrence || !['queued','running'].includes(occurrence.status)) return { authorized: false, covered: true, reason: 'ceo-controlled-occurrence-inactive' };
    const grant = getGrant(occurrence.grantId);
    try { assertGrantActive(grant); await currentScope(grant); } catch (error) {
      store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='blocked',reason=?,updated_at=?
        WHERE occurrence_id=? AND handoff_id=? AND status IN ('queued','running')`)
        .run(error.message, new Date(now()).toISOString(), occurrence.occurrenceId, occurrence.handoffId);
      return { authorized: false, covered: true, reason: error.message };
    }
    if (grant.provider !== provider || grant.model !== model) return { authorized: false, covered: true, reason: 'ceo-controlled-route-changed' };
    const taskAuthorization = store.getNativeTextAuthorization?.(occurrence.handoffId);
    if (!taskAuthorization || taskAuthorization.authorizationId !== occurrence.authorizationId
      || taskAuthorization.handoffId !== occurrence.handoffId || taskAuthorization.employeeId !== grant.agentId
      || taskAuthorization.provider !== grant.provider || taskAuthorization.model !== grant.model
      || JSON.stringify(taskAuthorization.modelSelection) !== grant.modelSelectionJson
      || taskAuthorization.expiresAt > grant.expiresAt || taskAuthorization.status !== 'active'
      || taskAuthorization.allowArchiveExcerpts !== grant.dataScope.allowArchiveExcerpts
      || (grant.dataScope.allowArchiveExcerpts && taskAuthorization.archiveScopeDigest !== grant.dataScope.archiveScopeDigest)
      || (!grant.dataScope.allowArchiveExcerpts && taskAuthorization.archiveScopeDigest !== null)) {
      return { authorized: false, covered: true, reason: 'ceo-controlled-task-native-grant-invalid' };
    }
    const currentTask = store.getHandoff(occurrence.handoffId);
    const execution = currentTask?.execution;
    if (!execution || !['starting','running'].includes(execution.status) || execution.requestId !== requestId
      || !execution.sessionId || !execution.promptIntentAt
      || execution.promptIntentAuthorizationId !== taskAuthorization.authorizationId) {
      return { authorized: false, covered: true, reason: 'ceo-controlled-native-prompt-intent-invalid' };
    }
    const prior = store.db.prepare('SELECT grant_id AS grantId,occurrence_id AS occurrenceId FROM workbench_ceo_controlled_model_claims WHERE attempt_id=?')
      .get(attemptId);
    if (prior) {
      return { authorized: false, covered: true, reason: 'ceo-controlled-model-attempt-reused' };
    }
    try {
      store.db.exec('BEGIN IMMEDIATE');
      const spent = store.db.prepare(`UPDATE workbench_ceo_controlled_grants SET model_requests=model_requests+1
        WHERE grant_id=? AND revoked_at IS NULL AND expires_at>? AND model_requests<max_model_requests`).run(grant.grantId, now());
      if (Number(spent.changes) !== 1) throw new Error('ceo-controlled-budget-model-requests-exhausted');
      store.db.prepare(`INSERT INTO workbench_ceo_controlled_model_claims(attempt_id,session_id,request_id,grant_id,occurrence_id,status,created_at)
        VALUES(?,?,?,?,?,'reserved',?)`).run(attemptId, sessionId, requestId, grant.grantId, occurrence.occurrenceId, new Date(now()).toISOString());
      store.db.exec('COMMIT');
    } catch (error) {
      try { store.db.exec('ROLLBACK'); } catch {}
      return { authorized: false, reason: error?.message === 'ceo-controlled-budget-model-requests-exhausted'
        ? error.message : 'ceo-controlled-model-request-reservation-failed', covered: true };
    }
    let result;
    try { result = await authorizeNativeRequest({ sessionId, requestId, provider, model, handoffId: occurrence.handoffId }); }
    catch {
      store.db.prepare(`UPDATE workbench_ceo_controlled_model_claims SET status='outcome_unknown' WHERE attempt_id=? AND status='reserved'`).run(attemptId);
      store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='outcome_unknown',reason='native-authorization-outcome-unknown',updated_at=?
        WHERE occurrence_id=? AND handoff_id=? AND status IN ('queued','running')`)
        .run(new Date(now()).toISOString(), occurrence.occurrenceId, occurrence.handoffId);
      return { authorized: false, covered: true, reason: 'native-authorization-outcome-unknown' };
    }
    if (result?.authorized !== true) {
      store.db.prepare(`UPDATE workbench_ceo_controlled_model_claims SET status='denied' WHERE attempt_id=? AND status='reserved'`).run(attemptId);
      return { authorized: false, covered: true, reason: result?.reason ?? 'native-authorization-denied' };
    }
    let stillAuthorized = true;
    try {
      const beforeScope = getGrant(occurrence.grantId);
      assertGrantActive(beforeScope);
      await currentScope(beforeScope);
      const latestGrant = getGrant(occurrence.grantId);
      assertGrantActive(latestGrant);
      if (latestGrant.modelRequests > latestGrant.maxModelRequests) throw new Error('ceo-controlled-budget-model-requests-exhausted');
      const latestOccurrence = store.db.prepare(`SELECT grant_id AS grantId,handoff_id AS handoffId,
        native_authorization_id AS authorizationId,status FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`)
        .get(occurrence.occurrenceId);
      const latestBinding = store.getNativeModelRequestBinding?.(sessionId);
      const latestNative = store.getNativeTextAuthorization?.(occurrence.handoffId);
      const latestTask = store.getHandoff(occurrence.handoffId);
      const latestExecution = latestTask?.execution;
      if (!latestOccurrence || latestOccurrence.grantId !== latestGrant.grantId || latestOccurrence.handoffId !== occurrence.handoffId
        || latestOccurrence.authorizationId !== occurrence.authorizationId || !['queued','running'].includes(latestOccurrence.status)
        || latestBinding?.handoffId !== occurrence.handoffId || latestBinding.requestId !== requestId
        || !latestNative || latestNative.authorizationId !== occurrence.authorizationId
        || !['active','exhausted'].includes(latestNative.status) || latestNative.revokedAt || now() >= latestNative.expiresAt
        || latestNative.provider !== latestGrant.provider || latestNative.model !== latestGrant.model
        || latestNative.allowArchiveExcerpts !== latestGrant.dataScope.allowArchiveExcerpts
        || (latestGrant.dataScope.allowArchiveExcerpts && latestNative.archiveScopeDigest !== latestGrant.dataScope.archiveScopeDigest)
        || (!latestGrant.dataScope.allowArchiveExcerpts && latestNative.archiveScopeDigest !== null)
        || !latestExecution || !['starting','running'].includes(latestExecution.status) || latestExecution.sessionId !== sessionId
        || latestExecution.requestId !== requestId || !latestExecution.promptIntentAt
        || latestExecution.promptIntentAuthorizationId !== occurrence.authorizationId) throw new Error('ceo-controlled-grant-no-longer-authorizes-dispatch');
    } catch (error) {
      stillAuthorized = false;
      store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='blocked',reason=?,updated_at=?
        WHERE occurrence_id=? AND handoff_id=? AND status IN ('queued','running')`)
        .run(error?.message || 'ceo-controlled-grant-no-longer-authorizes-dispatch', new Date(now()).toISOString(),
          occurrence.occurrenceId, occurrence.handoffId);
    }
    store.db.prepare(`UPDATE workbench_ceo_controlled_model_claims SET status=? WHERE attempt_id=? AND status='reserved'`)
      .run(stillAuthorized ? 'authorized' : 'denied', attemptId);
    return stillAuthorized ? { ...result, covered: true }
      : { authorized: false, covered: true, reason: 'ceo-controlled-grant-no-longer-authorizes-dispatch' };
  }

  async function authorizeTaskAccess({ handoffId, sessionId, requestId } = {}) {
    const occurrence = store.db.prepare(`SELECT grant_id AS grantId,native_authorization_id AS authorizationId,status
      FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(handoffId);
    if (!occurrence || !['queued','running'].includes(occurrence.status)) return false;
    const grant = getGrant(occurrence.grantId);
    try { assertGrantActive(grant); await currentScope(grant); } catch { return false; }
    const latestGrant = getGrant(occurrence.grantId);
    try { assertGrantActive(latestGrant); } catch { return false; }
    const latestOccurrence = store.db.prepare(`SELECT grant_id AS grantId,native_authorization_id AS authorizationId,status
      FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(handoffId);
    if (!latestOccurrence || latestOccurrence.grantId !== latestGrant.grantId
      || latestOccurrence.authorizationId !== occurrence.authorizationId || !['queued','running'].includes(latestOccurrence.status)) return false;
    const handoff = store.getHandoff(handoffId);
    const native = store.getNativeTextAuthorization?.(handoffId);
    if (!handoff || handoff.agentId !== grant.agentId || handoff.cardId !== grant.cardId
      || !['starting','running'].includes(handoff.execution?.status) || handoff.execution.sessionId !== sessionId
      || handoff.execution.requestId !== requestId || !native || native.authorizationId !== occurrence.authorizationId
      || native.handoffId !== handoffId || native.employeeId !== grant.agentId || native.provider !== grant.provider
      || native.model !== grant.model || JSON.stringify(native.modelSelection) !== grant.modelSelectionJson
      || !['active','exhausted'].includes(native.status) || native.revokedAt || now() >= native.expiresAt
      || native.expiresAt > grant.expiresAt || native.allowArchiveExcerpts !== grant.dataScope.allowArchiveExcerpts
      || (grant.dataScope.allowArchiveExcerpts && native.archiveScopeDigest !== grant.dataScope.archiveScopeDigest)
      || (!grant.dataScope.allowArchiveExcerpts && native.archiveScopeDigest !== null)) return false;
    return true;
  }

  async function dispatchRequiredArchiveMaintenance({ occurrenceId, parentHandoffId, sessionId, requestId } = {}) {
    const occurrence = store.db.prepare(`SELECT occurrence_id AS occurrenceId,grant_id AS grantId,handoff_id AS handoffId,status
      FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get(occurrenceId);
    if (!occurrence || !['queued','running'].includes(occurrence.status) || occurrence.handoffId !== parentHandoffId) {
      throw new Error('ceo-controlled-dispatch-parent-invalid');
    }
    const grant = getGrant(occurrence.grantId);
    assertGrantActive(grant);
    const parent = store.getHandoff(parentHandoffId);
    if (!parent || parent.agentId !== DEFAULT_CEO_AGENT_ID || parent.cardId !== grant.cardId || !sessionId || !requestId
      || !(await verifyCEORequest({ parentHandoffId, sessionId, requestId, occurrenceId }))) throw new Error('ceo-controlled-dispatch-parent-invalid');
    await currentScope(grant);
    const unknown = store.db.prepare(`SELECT dispatch_id FROM workbench_ceo_controlled_dispatches WHERE occurrence_id=? AND status='outcome_unknown' LIMIT 1`).get(occurrenceId);
    if (unknown) throw new Error('ceo-controlled-dispatch-outcome-unknown');
    requestId = requiredText(requestId, 120, 'ceo-controlled-dispatch-request-invalid');
    const dispatchId = randomUUID();
    try {
      store.db.exec('BEGIN IMMEDIATE');
      const live = store.db.prepare(`UPDATE workbench_ceo_controlled_grants SET dispatches=dispatches+1
        WHERE grant_id=? AND revoked_at IS NULL AND expires_at>? AND dispatches<max_dispatches`).run(grant.grantId, now());
      if (Number(live.changes) !== 1) throw new Error('ceo-controlled-budget-dispatches-exhausted');
      store.db.prepare(`INSERT INTO workbench_ceo_controlled_dispatches(dispatch_id,parent_handoff_id,occurrence_id,grant_id,project_name,status,created_at,updated_at)
        VALUES(?,?,?,?,?,'reserved',?,?)`).run(dispatchId, parentHandoffId, occurrenceId, grant.grantId, grant.projectName,
          new Date(now()).toISOString(), new Date(now()).toISOString());
      store.db.exec('COMMIT');
    } catch (error) {
      try { store.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    try {
      const receipt = await runArchiveMaintenanceDispatch({ projectName: grant.projectName, limit: 1 });
      if (receipt?.status === 'no_work' && typeof receipt.reason === 'string') {
        store.db.prepare(`UPDATE workbench_ceo_controlled_dispatches SET status='completed',result_kind='no-work',updated_at=?
          WHERE dispatch_id=? AND status='reserved'`).run(new Date(now()).toISOString(), dispatchId);
        return { status: 'no_work', dispatchId, projectName: grant.projectName, reason: receipt.reason };
      }
      if (receipt?.status === 'blocked' && typeof receipt.reason === 'string') {
        store.db.prepare(`UPDATE workbench_ceo_controlled_dispatches SET status='completed',result_kind='blocked',updated_at=?
          WHERE dispatch_id=? AND status='reserved'`).run(new Date(now()).toISOString(), dispatchId);
        return { status: 'blocked', dispatchId, projectName: grant.projectName, reason: receipt.reason };
      }
      if (!receipt || typeof receipt.assignmentId !== 'string' || typeof receipt.handoffId !== 'string') {
        throw new Error('ceo-controlled-dispatch-receipt-invalid');
      }
      store.db.prepare(`UPDATE workbench_ceo_controlled_dispatches SET status='completed',assignment_id=?,handoff_id=?,updated_at=?
        WHERE dispatch_id=? AND status='reserved'`).run(receipt.assignmentId, receipt.handoffId, new Date(now()).toISOString(), dispatchId);
      return { dispatchId, assignmentId: receipt.assignmentId, handoffId: receipt.handoffId, projectName: grant.projectName };
    } catch {
      store.db.prepare(`UPDATE workbench_ceo_controlled_dispatches SET status='outcome_unknown',updated_at=? WHERE dispatch_id=? AND status='reserved'`)
        .run(new Date(now()).toISOString(), dispatchId);
      return { status: 'outcome_unknown', dispatchId };
    }
  }

  async function validateScheduledOccurrence(input, { assertCurrent = () => {} } = {}) {
    assertCurrent();
    let verified;
    try { verified = await verifyScheduledOccurrence(input); } catch { verified = null; }
    assertCurrent();
    if (!verified || verified.verified !== true || verified.occurrenceId !== input?.occurrenceId
      || verified.scheduleId !== input?.scheduleId || verified.scheduledAt !== input?.scheduledAt) return false;
    const grant = verified.grantId ? getGrant(verified.grantId) : null;
    try {
      assertGrantActive(grant);
      await currentScope(grant);
      assertCurrent();
      const latest = getGrant(verified.grantId);
      assertGrantActive(latest);
      if (latest.projectName !== grant.projectName || latest.cardId !== grant.cardId || latest.agentId !== grant.agentId
        || latest.provider !== grant.provider || latest.model !== grant.model
        || latest.modelSelectionJson !== grant.modelSelectionJson || latest.dataScopeJson !== grant.dataScopeJson
        || latest.dataScopeDigest !== grant.dataScopeDigest || latest.expiresAt !== grant.expiresAt) return false;
      const latestVerified = await verifyScheduledOccurrence(input);
      assertCurrent();
      if (!latestVerified || latestVerified.verified !== true || latestVerified.occurrenceId !== verified.occurrenceId
        || latestVerified.scheduleId !== verified.scheduleId || latestVerified.scheduledAt !== verified.scheduledAt
        || latestVerified.grantId !== verified.grantId) return false;
      const finalGrant = getGrant(verified.grantId);
      assertGrantActive(finalGrant);
      if (finalGrant.expiresAt !== grant.expiresAt || finalGrant.revokedAt) return false;
      return true;
    } catch { return false; }
  }

  const service = { previewOwnerGrant, issueOwnerGrant, revokeOwnerGrant, getGrant, listOwnerState, resolveOwnerCheckHistory,
    interruptedContinuationBinding, closeKnownBlockedOccurrence,
    closeKnownUnstartedOccurrence, resumeKnownPendingOccurrence, acceptVerifiedTick, validateScheduledOccurrence, reconcileOccurrence,
    authorizeNativeModelRequest, authorizeTaskAccess, dispatchRequiredArchiveMaintenance };
  Object.defineProperty(service, 'createLifecycleTickExecutor', { value: createLifecycleTickExecutor });
  return Object.freeze(service);
}
