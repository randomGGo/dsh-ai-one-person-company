import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ACTIVE_PROJECT_NAME } from '../../shared/default-organization.mjs';
import { GITHUB_UPGRADE_BASELINE, GITHUB_UPGRADE_TAG } from '../../shared/github-upgrade.mjs';
import { RELEASE_REPOSITORY } from '../../shared/release-source.mjs';
import { GITHUB_UPGRADE_CHECKLIST } from '../github-upgrade.mjs';
import { taskIsHidden } from '../task-archive.mjs';
import { CAPABILITY_VERSIONS } from '../../shared/operations-workspace.mjs';
import { validateAgentPreset } from '../../shared/agent-preset.mjs';
import { validAgentTemplateSource } from '../../shared/agent-profile.mjs';
import { stableJsonString } from '../../shared/stable-json.mjs';
import { applyOperatingObservationRecord, operatingObservationRecordIdentity, readOperatingObservationRecords } from './operating-recovery-observations.mjs';

const SCOPE_TYPES = Object.freeze({
  projects: ['project:card', 'project:progress', 'project:link', 'project:metric', 'project:operating-project', 'project:operating-progress', 'project:capability', 'project:github-binding', 'project:douyin-setting', 'project:douyin-account', 'project:team-member', 'project:github-release', 'project:github-observation', 'project:douyin-binding', 'project:douyin-snapshot'],
  tasks: ['task:pending-checkpoint', 'task:recovery-evidence', 'task:github-upgrade', 'task:draft-target'],
  preferences: ['preference:attention-visibility', 'preference:setting'],
  agents: ['agent:position', 'agent:skill', 'agent:profile', 'agent:model-selection'],
  'agent-instructions': ['agent:instruction-draft', 'agent:template-version'],
  'archive-references': ['archive:card-link'],
});

const json = (value) => JSON.stringify(value);
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const timestampIsValid = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));

function text(value) { return typeof value === 'string' ? value : ''; }
function rowValue(row, fields) { return Object.fromEntries(fields.map((field) => [field, row[field]])); }
function record(type, id, updatedAt, value) { return { type, id: String(id), updatedAt: text(updatedAt), value }; }
function exists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}
function tableColumns(db, table) {
  if (!exists(db, table)) return [];
  return db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
}
function insertOrUpdate(db, table, value, primaryKey, allowedColumns) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('recovery-record-invalid');
  const columns = allowedColumns.filter((column) => Object.hasOwn(value, column) && tableColumns(db, table).includes(column));
  if (!columns.includes(primaryKey)) throw new Error('recovery-record-identity-missing');
  const placeholders = columns.map(() => '?').join(',');
  const updates = columns.filter((column) => column !== primaryKey).map((column) => `${column}=excluded.${column}`).join(',');
  db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders}) ON CONFLICT(${primaryKey}) DO ${updates ? `UPDATE SET ${updates}` : 'NOTHING'}`)
    .run(...columns.map((column) => value[column] ?? null));
}
function hasCredentialSignal(value) {
  if (typeof value === 'string') return /\bBearer\s+\S+|\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,})\b|(api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|secret|credential|authorization)\s*[:=]\s*[^\s,;]+/i.test(value);
  if (Array.isArray(value)) return value.some(hasCredentialSignal);
  if (value && typeof value === 'object') return Object.entries(value).some(([key, item]) => /(^|_)(token|password|passwd|secret|credential|cookie|api_key)(_|$)/i.test(key) || hasCredentialSignal(item));
  return false;
}

function portableRecoveryConflict(entry, scopes) {
  const { record: candidate, sourceManifestDigest, reason } = entry ?? {};
  if (!candidate || typeof sourceManifestDigest !== 'string' || !DIGEST.test(sourceManifestDigest)) return null;
  const { type, id, updatedAt, value, relativePath } = candidate;
  if (typeof id !== 'string' || !id || id.length > 500 || typeof updatedAt !== 'string'
    || !scopes.some(scope => SCOPE_TYPES[scope]?.includes(type))
    || ['task:pending-checkpoint', 'task:recovery-evidence', 'task:github-upgrade', 'agent:instruction-draft'].includes(type)
    || (relativePath !== undefined && !safeRelativeReference(relativePath))) return null;
  const record = { type, id, updatedAt, value, relativePath };
  if (hasCredentialSignal(record)) return null;
  const conflictId = sha256(stableJsonString(record));
  if (entry.conflictId !== undefined && entry.conflictId !== conflictId) return null;
  const explanation = typeof reason === 'string' && !hasCredentialSignal(reason) && reason.trim()
    ? reason.slice(0, 500) : '本机记录已保留，需要核对传入版本';
  return { conflictId, sourceManifestDigest, reason: explanation, record };
}

function safeRelativeReference(value) {
  return typeof value === 'string' && value.length <= 500 && value.length > 0
    && !value.startsWith('/') && !value.startsWith('\\') && !/^[a-z]:/i.test(value)
    && !value.split(/[\\/]/).includes('..') && !/[\u0000-\u001f\u007f]/.test(value);
}

function sanitizeGitHubObservationRefs(value) {
  const { repository, observations } = value ?? {};
  if (typeof repository !== 'string' || !/^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/.test(repository)
    || !Array.isArray(observations) || observations.length === 0 || observations.length > 4) return null;
  const ids = new Set();
  const metrics = new Set();
  const safe = [];
  for (const item of observations) {
    const { id, metric, capturedAt } = item ?? {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(id)
      || !['releases', 'stars', 'feedback', 'traffic'].includes(metric)
      || !timestampIsValid(capturedAt) || capturedAt.length > 40 || ids.has(id) || metrics.has(metric)) return null;
    ids.add(id);
    metrics.add(metric);
    safe.push({ id, metric, capturedAt });
  }
  return { repository, observations: safe };
}

function readGitHubTaskObservationRefs(scopeJson) {
  try {
    const operating = JSON.parse(scopeJson)?.operating;
    const pin = operating?.githubSource;
    if (operating?.capability !== 'github' || typeof operating.cardId !== 'string' || !pin || pin.repository !== operating.source
      || !Array.isArray(pin.observationIds) || pin.observationIds.length > 4 || !Array.isArray(operating.evidence)) return null;
    const refs = sanitizeGitHubObservationRefs({ repository: pin.repository,
      observations: pin.observationIds.map(id => operating.evidence.find(item => item?.id === id)) });
    return refs ? { cardId: operating.cardId, refs } : null;
  } catch { return null; }
}

function sanitizeSourceEvidence(value) {
  const stored = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const evidence = stored.sourceEvidence && typeof stored.sourceEvidence === 'object' ? stored.sourceEvidence : stored;
  const sourceState = evidence.sourceState && typeof evidence.sourceState === 'object' ? evidence.sourceState : {};
  const execution = evidence.execution && typeof evidence.execution === 'object' ? evidence.execution : {};
  const review = evidence.review && typeof evidence.review === 'object' ? evidence.review : {};
  const checkpoint = evidence.checkpoint && typeof evidence.checkpoint === 'object' ? evidence.checkpoint : {};
  const result = { sourceState: {}, checkpoint: {}, execution: {}, review: {}, deliverables: [] };
  if (['draft-target','attribution-target','review','checkpoint'].includes(sourceState.kind)) result.sourceState.kind = sourceState.kind;
  if (['pending','pending_attribution','pending_review','pending_user','accepted','rejected','in_progress','archived','deleted','unknown'].includes(sourceState.status)) result.sourceState.status = sourceState.status;
  if (Number.isSafeInteger(sourceState.revision) && sourceState.revision >= 0) result.sourceState.revision = sourceState.revision;
  if (sourceState.kind === 'unstarted' && sourceState.status === 'pending' && execution.status === 'pending'
    && typeof sourceState.agentId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(sourceState.agentId)) {
    result.sourceState.kind = 'unstarted';
    result.sourceState.agentId = sourceState.agentId;
  }
  for (const field of ['stage','progress','nextStep']) {
    if (typeof checkpoint[field] === 'string' && checkpoint[field].length <= (field === 'nextStep' ? 1000 : 4000)
      && !hasCredentialSignal(checkpoint[field])) result.checkpoint[field] = checkpoint[field];
  }
  if (Array.isArray(checkpoint.blockers)) result.checkpoint.blockers = checkpoint.blockers.slice(0, 30)
    .filter(item => typeof item === 'string' && item.length <= 1000 && !hasCredentialSignal(item));
  if (Array.isArray(checkpoint.evidenceRefs)) result.checkpoint.evidenceRefs = [...new Set(checkpoint.evidenceRefs.slice(0, 50)
    .filter(item => safeRelativeReference(item) && !item.includes(':')))].slice(0, 50);
  if (['pending','starting','running','interrupted','completed','failed'].includes(execution.status)) result.execution.status = execution.status;
  if (timestampIsValid(execution.completedAt)) result.execution.completedAt = execution.completedAt;
  if (typeof execution.summary === 'string' && execution.summary.length <= 4000 && !hasCredentialSignal(execution.summary)) result.execution.summary = execution.summary;
  if (execution.result && typeof execution.result === 'object' && !Array.isArray(execution.result)) {
    const sourceResult = execution.result;
    const safeResult = {};
    let validResult = typeof sourceResult.summary === 'string' && sourceResult.summary.trim().length > 0
      && sourceResult.summary.length <= 4000 && !hasCredentialSignal(sourceResult.summary)
      && Object.keys(sourceResult).every(key => ['summary','metrics'].includes(key));
    if (validResult) safeResult.summary = sourceResult.summary;
    if (Object.hasOwn(sourceResult, 'metrics')) {
      if (!Array.isArray(sourceResult.metrics) || sourceResult.metrics.length > 100) validResult = false;
      else {
        safeResult.metrics = sourceResult.metrics.flatMap(metric => {
          if (!metric || typeof metric !== 'object' || Array.isArray(metric)
            || Object.keys(metric).some(key => !['id','value','name','unit','period','source','sourceLabel'].includes(key))
            || (metric.id !== undefined && (typeof metric.id !== 'string' || metric.id.length > 120))
            || (metric.name !== undefined && (typeof metric.name !== 'string' || metric.name.length > 200))
            || ['unit','period','source','sourceLabel'].some(key => metric[key] !== undefined && (typeof metric[key] !== 'string' || metric[key].length > 200))
            || (metric.value !== null && typeof metric.value !== 'string' && typeof metric.value !== 'number')
            || typeof metric.value === 'number' && !Number.isFinite(metric.value)
            || Object.values(metric).some(item => typeof item === 'string' && (item.length > 1000 || hasCredentialSignal(item)))) {
            validResult = false;
            return [];
          }
          return [Object.fromEntries(Object.entries(metric).filter(([key]) => ['id','value','name','unit','period','source','sourceLabel'].includes(key)))];
        });
      }
    }
    result.execution.result = safeResult;
    result.execution.resultComplete = validResult;
  } else result.execution.resultComplete = false;
  if (['pending_review','pending_user','accepted','rejected','returned'].includes(review.status)) result.review.status = review.status;
  if (typeof review.resultSummary === 'string' && review.resultSummary.length <= 4000 && !hasCredentialSignal(review.resultSummary)) result.review.resultSummary = review.resultSummary;
  if (DIGEST.test(review.resultDigest ?? '')) result.review.resultDigest = review.resultDigest;
  if (['ordinary','important','irreversible','outside_scope'].includes(review.risk)) result.review.risk = review.risk;
  if (typeof review.rationale === 'string' && review.rationale.length <= 1000 && !hasCredentialSignal(review.rationale)) result.review.rationale = review.rationale;
  if (timestampIsValid(review.decidedAt)) result.review.decidedAt = review.decidedAt;
  if (typeof review.reason === 'string' && review.reason.length <= 1000 && !hasCredentialSignal(review.reason)) result.review.reason = review.reason;
  if (Array.isArray(evidence.deliverables)) result.deliverables = evidence.deliverables.slice(0, 100).flatMap(item => {
    if (!item || !safeRelativeReference(item.path) || !DIGEST.test(item.digest ?? '') || !['verified','missing','changed','unreadable'].includes(item.status)) return [];
    return [{ path: item.path, digest: item.digest, status: item.status }];
  });
  if (evidence.operatingVideo === true) result.operatingVideo = true;
  const githubObservations = sanitizeGitHubObservationRefs(evidence.githubObservations);
  if (githubObservations) result.githubObservations = githubObservations;
  return result;
}

function readStoredRecoveryEvidence(value) {
  let stored;
  try { stored = JSON.parse(value ?? '{}'); } catch { stored = {}; }
  const raw = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored.localReview : null;
  const readDecision = (decision, phase, allowed) => decision && allowed.includes(decision.status)
    && DIGEST.test(decision.evidenceDigest ?? '') && timestampIsValid(decision.decidedAt)
    && typeof decision.reason === 'string' && decision.reason.length <= 1000
    ? { phase, status: decision.status, evidenceDigest: decision.evidenceDigest, decidedAt: decision.decidedAt, reason: decision.reason } : null;
  const localReview = raw && typeof raw === 'object' ? {
    reviewDecision: readDecision(raw.reviewDecision ?? (raw.phase === 'review' ? raw : null), 'review', ['passed','returned']),
    ownerDecision: readDecision(raw.ownerDecision ?? (raw.phase === 'owner' ? raw : null), 'owner', ['accepted','rejected']),
  } : null;
  const importedHistory = sanitizeImportedRecoveryHistory(stored?.importedHistory);
  return { sourceEvidence: sanitizeSourceEvidence(stored), localReview, importedHistory };
}

function sanitizeImportedRecoveryHistory(value) {
  return Array.isArray(value) ? value.slice(0, 40).flatMap(item => {
    if (!item || !['review','owner'].includes(item.phase) || !['passed','returned','accepted','rejected'].includes(item.status)
      || !DIGEST.test(item.evidenceDigest ?? '') || !DIGEST.test(item.resultDigest ?? '') || !timestampIsValid(item.decidedAt)
      || typeof item.reason !== 'string' || item.reason.length > 1000 || typeof item.resultSummary !== 'string' || item.resultSummary.length > 4000) return [];
    return [{ phase: item.phase, status: item.status, evidenceDigest: item.evidenceDigest, resultDigest: item.resultDigest,
      resultSummary: item.resultSummary, decidedAt: item.decidedAt, reason: item.reason }];
  }) : [];
}

function localReviewReceipts(localReview, sourceEvidence) {
  if (!localReview) return [];
  return [localReview.reviewDecision, localReview.ownerDecision].filter(Boolean).map(decision => ({
    phase: decision.phase, status: decision.status, evidenceDigest: decision.evidenceDigest,
    resultDigest: sourceEvidence.review.resultDigest, resultSummary: sourceEvidence.review.resultSummary,
    decidedAt: decision.decidedAt, reason: decision.reason,
  })).filter(item => DIGEST.test(item.resultDigest ?? '') && typeof item.resultSummary === 'string');
}

function recoveryEvidenceDigest(item) {
  return sha256(json([item.id, item.sourceBindingId, item.sourceManifestDigest, item.sourceStatus,
    item.goal, item.cardId, item.createdAt, item.reason, item.sourceEvidence]));
}

function recoverySourceStage(item) {
  return item.sourceEvidence?.review?.status ?? item.sourceEvidence?.sourceState?.status ?? null;
}

function localReviewStage(review) {
  if (review?.ownerDecision) return review.ownerDecision.status;
  if (review?.reviewDecision?.status === 'passed') return 'pending_user';
  if (review?.reviewDecision?.status === 'returned') return 'returned';
  return null;
}

function recoveryEvidenceReferences(sourceEvidence) {
  const references = new Map((sourceEvidence?.deliverables ?? []).map(item => [item.path, { ...item }]));
  for (const reference of sourceEvidence?.checkpoint?.evidenceRefs ?? []) {
    if (!references.has(reference)) references.set(reference, { path: reference, digest: null, status: 'unverified' });
  }
  return [...references.values()];
}

function taskEvidenceIsComplete(item, referenceChecks) {
  const execution = item.sourceEvidence?.execution;
  const review = item.sourceEvidence?.review;
  return execution?.status === 'completed' && execution.resultComplete === true
    && typeof execution.summary === 'string' && execution.summary.trim().length > 0
    && typeof review?.resultSummary === 'string' && review.resultSummary.trim().length > 0
    && DIGEST.test(review.resultDigest ?? '') && referenceChecks.every(reference => reference.verified === true);
}

function isUnstartedRecovery(sourceStatus, evidence) {
  return sourceStatus === 'pending' && evidence?.execution?.status === 'pending'
    && evidence?.sourceState?.kind === 'unstarted' && evidence.sourceState.status === 'pending';
}

function recoveryContinuationBlockers(item, referenceChecks) {
  const blockers = [];
  const checkpoint = item.sourceEvidence?.checkpoint;
  if (!UUID.test(item.id ?? '')) blockers.push('原任务编号不是可信 UUID');
  const unstarted = isUnstartedRecovery(item.sourceStatus, item.sourceEvidence);
  if (!unstarted && (!['failed', 'interrupted'].includes(item.sourceStatus)
    || item.sourceEvidence?.execution?.status !== item.sourceStatus)) blockers.push('来源任务没有明确的未启动或停止证据');
  if (['archived', 'deleted'].includes(item.sourceEvidence?.sourceState?.status)) blockers.push('来源任务已归档或删除');
  const reviewStates = ['pending_review', 'pending_user', 'accepted', 'rejected'];
  if (reviewStates.includes(item.sourceEvidence?.review?.status)
    || reviewStates.includes(item.sourceEvidence?.sourceState?.status)) blockers.push('来源已进入审核或签收流程');
  if (!item.goal?.trim() || item.goal.trim().length > 500) blockers.push('来源任务目标不符合当前交办长度限制');
  if (!timestampIsValid(item.createdAt)) blockers.push('来源创建时间无效');
  if (!unstarted && (typeof checkpoint?.stage !== 'string' || !checkpoint.stage.trim()
    || typeof checkpoint?.nextStep !== 'string' || !checkpoint.nextStep.trim())) blockers.push('来源检查点缺少阶段或下一步');
  if (referenceChecks.some(reference => reference.verified !== true)) blockers.push('来源成果引用无法在当前绑定档案中核实');
  return blockers;
}

function recoveryContinuationCheckpoint(item) {
  if (isUnstartedRecovery(item.sourceStatus, item.sourceEvidence)) {
    return { stage: '待启动', progress: '来源交办尚未启动', nextStep: '在本机核对负责人和执行范围后手动启动' };
  }
  const checkpoint = item.sourceEvidence?.checkpoint ?? {};
  const paths = new Set(checkpoint.evidenceRefs);
  const verifiedReferences = (item.referenceChecks ?? []).filter(reference =>
    reference.verified && paths.has(reference.path) && !hasCredentialSignal(reference.path))
    .map(({ path, digest }) => ({ path, digest }));
  return { stage: checkpoint.stage?.trim(), progress: checkpoint.progress ?? '', nextStep: checkpoint.nextStep?.trim(),
    ...(checkpoint.blockers?.length ? { blockers: checkpoint.blockers } : {}),
    ...(verifiedReferences.length ? { verifiedReferences } : {}) };
}

function sameArchiveRecoveryHandoff(handoff, item, evidenceDigest) {
  const saved = handoff?.snapshot?.archiveRecovery;
  const { blockers, verifiedReferences, ...base } = recoveryContinuationCheckpoint(item);
  const checkpoint = saved?.checkpoint;
  const expected = checkpoint?.blockers === undefined && checkpoint?.verifiedReferences === undefined
    ? base : { ...base, ...(blockers ? { blockers } : {}), ...(verifiedReferences ? { verifiedReferences } : {}) };
  return handoff?.id === item.id && handoff.cardId === item.cardId && handoff.goal === item.goal.trim() && handoff.createdAt === item.createdAt
    && saved?.sourceBindingId === item.sourceBindingId
    && saved?.sourceManifestDigest === item.sourceManifestDigest && saved?.evidenceDigest === evidenceDigest
    && (saved?.operatingVideo === true) === (item.sourceEvidence?.operatingVideo === true)
    && (saved?.unstarted === true) === isUnstartedRecovery(item.sourceStatus, item.sourceEvidence)
    && JSON.stringify(checkpoint) === JSON.stringify(expected);
}

function sourceEvidenceForHandoff(db, row, operatingVideo, trackedExecution, githubObservations) {
  const evidence = { sourceState: {}, checkpoint: {}, execution: { status: row.execution_status }, review: {}, deliverables: [], githubObservations };
  let snapshot;
  try { snapshot = JSON.parse(row.snapshot_json ?? 'null'); }
  catch { /* Keep the source state if an old snapshot is unreadable. */ }
  const saved = snapshot?.archiveRecovery;
  if (operatingVideo || saved?.operatingVideo === true) evidence.operatingVideo = true;
  const isOrdinaryAssignment = snapshot?.version === 1 && snapshot.card?.id === row.card_id
    && snapshot.card.responsibleAgentId === row.agent_id
    && Object.keys(snapshot).every(key => ['version', 'capturedAt', 'goal', 'card', 'agent', 'archiveRecovery'].includes(key));
  if (isOrdinaryAssignment && (!saved || saved.unstarted === true) && !trackedExecution && row.execution_status === 'pending'
    && !row.execution_session_id && !row.execution_request_id && !row.execution_source_id && !row.execution_host_json
    && !row.execution_started_at && !row.execution_completed_at && !row.execution_prompt_intent_at && !row.execution_result_json
    && !row.execution_error && !row.execution_diagnostic_json && !row.execution_telemetry_json) {
    evidence.sourceState = { kind: 'unstarted', status: 'pending', agentId: row.agent_id };
  }
  if (exists(db, 'workbench_context_governance')) {
    try {
      const checkpoint = JSON.parse(db.prepare('SELECT checkpoint_json FROM workbench_context_governance WHERE handoff_id=?').get(row.id)?.checkpoint_json ?? 'null');
      if (checkpoint && typeof checkpoint === 'object' && !Array.isArray(checkpoint)) {
        evidence.checkpoint = checkpoint;
        if (typeof checkpoint.stage === 'string' && checkpoint.stage) evidence.sourceState = { kind: 'checkpoint', status: 'in_progress' };
      }
    } catch { /* Keep other source details if a checkpoint is unreadable. */ }
  }
  if (evidence.sourceState.kind !== 'unstarted' && !evidence.checkpoint.nextStep && saved?.checkpoint
    && exists(db, 'workbench_archive_recovery_pending_tasks')) {
    try {
      const rows = db.prepare(`SELECT source_task_id AS id,source_status AS sourceStatus,goal,card_id AS cardId,source_created_at AS createdAt,reason,
        source_evidence_json AS sourceEvidenceJson,source_binding_id AS sourceBindingId,source_manifest_digest AS sourceManifestDigest
        FROM workbench_archive_recovery_pending_tasks WHERE source_task_id=? AND source_binding_id=? AND source_manifest_digest=?`)
        .all(row.id, saved.sourceBindingId, saved.sourceManifestDigest);
      for (const { sourceEvidenceJson, ...item } of rows) {
        const { sourceEvidence } = readStoredRecoveryEvidence(sourceEvidenceJson);
        if (recoveryEvidenceDigest({ ...item, sourceEvidence }) !== saved.evidenceDigest) continue;
        evidence.checkpoint = { ...sourceEvidence.checkpoint, ...saved.checkpoint };
        evidence.sourceState = { kind: 'checkpoint', status: 'in_progress' };
        evidence.deliverables = [...sourceEvidence.deliverables];
        evidence.githubObservations ??= sourceEvidence.githubObservations;
        break;
      }
    } catch { /* Keep current state readable even if previously imported evidence is missing. */ }
  }
  if (timestampIsValid(row.execution_completed_at)) evidence.execution.completedAt = row.execution_completed_at;
  try {
    const result = JSON.parse(row.execution_result_json ?? 'null');
    if (typeof result?.summary === 'string') {
      evidence.execution.summary = result.summary;
      evidence.execution.result = result;
    }
  } catch { /* Keep the task ID and status when an old result is unreadable. */ }
  if (exists(db, 'workbench_review_requests')) {
    const review = db.prepare(`SELECT status,result_summary,result_digest,risk,rationale,decided_at,reason
      FROM workbench_review_requests WHERE handoff_id=? ORDER BY created_at DESC LIMIT 1`).get(row.id);
    if (review) {
      evidence.review = { status: review.status, resultSummary: review.result_summary, resultDigest: review.result_digest,
        risk: review.risk, rationale: review.rationale, decidedAt: review.decided_at, reason: review.reason };
      if (['pending_review','pending_user','accepted','rejected'].includes(review.status)) evidence.sourceState = { kind: 'review', status: review.status };
    }
  }
  if (exists(db, 'workbench_workflow_delivery_snapshots')) {
    for (const snapshot of db.prepare('SELECT files_json FROM workbench_workflow_delivery_snapshots WHERE source_handoff_id=?').all(row.id)) {
      try {
        const files = JSON.parse(snapshot.files_json);
        if (Array.isArray(files)) evidence.deliverables.push(...files.map(file => ({ path: file.path, digest: file.digest, status: file.status })));
      } catch { /* Ignore malformed snapshots; never copy previews or bindings. */ }
    }
  }
  if (exists(db, 'workbench_task_archive')) {
    const archived = db.prepare("SELECT disposition FROM workbench_task_archive WHERE kind='handoff' AND task_id=?").get(row.id);
    if (archived) evidence.sourceState.status = archived.disposition;
  }
  return sanitizeSourceEvidence(evidence);
}

function orderRecords(records) {
  const rank = new Map([
    ['project:card', 0], ['project:progress', 1], ['project:github-release', 2], ['project:link', 3], ['project:metric', 4],
    ['project:operating-project', 5], ['project:operating-progress', 6], ['project:capability', 6], ['project:github-binding', 7],
    ['project:douyin-setting', 7], ['project:douyin-account', 7], ['preference:attention-visibility', 7], ['preference:setting', 7],
    ['project:github-observation', 8], ['project:douyin-binding', 8], ['project:douyin-snapshot', 9],
    ['agent:position', 8], ['agent:skill', 9], ['agent:profile', 10], ['agent:instruction-draft', 11], ['project:team-member', 11],
    ['agent:model-selection', 12], ['agent:template-version', 12], ['archive:card-link', 13], ['task:github-upgrade', 14], ['task:draft-target', 14], ['task:recovery-evidence', 15], ['task:pending-checkpoint', 16],
  ]);
  const agents = new Map(records.filter((item) => item.type === 'agent:profile').map((item) => [item.id, item]));
  const depthCache = new Map();
  const depth = (id, visiting = new Set()) => {
    if (depthCache.has(id)) return depthCache.get(id);
    const item = agents.get(id);
    if (!item) return 0;
    if (visiting.has(id)) return null;
    visiting.add(id);
    const managerId = item.value?.manager_id;
    const managerDepth = managerId && agents.has(managerId) ? depth(managerId, visiting) : 0;
    visiting.delete(id);
    if (managerDepth === null) return null;
    const result = managerDepth + 1;
    depthCache.set(id, result);
    return result;
  };
  const ordered = [...records].sort((a, b) => (rank.get(a.type) ?? 99) - (rank.get(b.type) ?? 99));
  const rejected = [];
  const safe = ordered.filter((item) => {
    if (hasCredentialSignal(item.value)) {
      rejected.push({ ...item, reason: '记录含疑似凭据信息，保留待核对' });
      return false;
    }
    if (item.type !== 'agent:profile') return true;
    if (depth(item.id) === null) { rejected.push({ ...item, reason: 'Agent 组织关系存在环，保留待核对' }); return false; }
    return true;
  });
  safe.sort((a, b) => {
    const diff = (rank.get(a.type) ?? 99) - (rank.get(b.type) ?? 99);
    if (diff) return diff;
    if (a.type === 'agent:profile') return (depth(a.id) ?? 0) - (depth(b.id) ?? 0);
    return 0;
  });
  return { safe, rejected };
}

function payloadIdentity(item) {
  const value = item?.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const tuple = (...keys) => keys.every((key) => typeof value[key] === 'string' && value[key]) ? json(keys.map((key) => value[key])) : null;
  switch (item.type) {
    case 'project:card': case 'project:metric': return value.id ?? null;
    case 'project:github-binding': return value.binding_id ?? null;
    case 'project:douyin-setting': return value.card_id ?? null;
    case 'project:operating-project':
    case 'project:operating-progress': return value.card_id ?? null;
    case 'project:progress': return value.project_name ?? null;
    case 'project:link': return tuple('card_id', 'related_card_id');
    case 'project:capability': return tuple('card_id', 'capability');
    case 'project:team-member': return tuple('card_id', 'role');
    case 'project:github-release': return typeof value.project_name === 'string' && typeof value.repository === 'string'
      && Number.isSafeInteger(value.release_id) ? json([value.project_name, value.repository, value.release_id]) : null;
    case 'project:douyin-account': return tuple('card_id', 'account_identity');
    case 'project:github-observation': case 'project:douyin-binding': case 'project:douyin-snapshot':
      try { return operatingObservationRecordIdentity(item.type, value); } catch { return null; }
    case 'preference:attention-visibility': return value.issue_id ?? null;
    case 'preference:setting': return value.setting ?? null;
    case 'agent:position': case 'agent:skill': case 'agent:profile': return value.id ?? null;
    case 'agent:model-selection': return value.agent_id ?? null;
    case 'agent:template-version': return portableAgentTemplate(value) ? json([value.template_id, value.version]) : null;
    case 'agent:instruction-draft': return typeof value.agentId === 'string' && typeof value.sourceVersionId === 'string' && DIGEST.test(value.instructionsDigest ?? '')
      ? json([value.agentId, value.sourceVersionId, value.instructionsDigest]) : null;
    case 'archive:card-link': return tuple('card_id', 'rel_path');
    case 'task:github-upgrade': return value.handoff?.id ?? null;
    case 'task:draft-target': return value.id ?? null;
    case 'task:recovery-evidence': return typeof value.sourceBindingId === 'string' && typeof value.sourceManifestDigest === 'string'
      && DIGEST.test(value.sourceManifestDigest) && typeof value.originalTaskId === 'string'
      ? json([value.sourceBindingId, value.sourceManifestDigest, value.originalTaskId]) : null;
    case 'task:pending-checkpoint': return value.originalTaskId ?? null;
    default: return null;
  }
}

function identityMatches(item) { return typeof payloadIdentity(item) === 'string' && payloadIdentity(item) === item.id; }

function portableAgentTemplate(row) {
  if (!validAgentTemplateSource({ templateId: row.template_id, version: row.version, digest: row.digest })
    || !row.template_id.startsWith('local:') || !timestampIsValid(row.created_at) || typeof row.preset_json !== 'string') return null;
  let parsed;
  try { parsed = validateAgentPreset(JSON.parse(row.preset_json)); } catch { return null; }
  if (!parsed.valid || hasCredentialSignal(parsed.preset)) return null;
  const canonical = json(parsed.preset);
  return sha256(canonical) === row.digest ? canonical : null;
}

function readRows(db, table) { return exists(db, table) ? db.prepare(`SELECT * FROM ${table}`).all() : []; }

/**
 * WorkbenchStore adapter. Only the listed user records are portable. Runtime
 * grants, credentials, sessions, execution settings, approvals and queue state
 * are deliberately outside the manifest and never restored.
 */
export class WorkbenchRecoveryAdapter {
  constructor(store, { archiveWorkspace = null } = {}) {
    if (!store?.db || typeof store.transaction !== 'function') throw new Error('recovery-workbench-store-required');
    this.store = store;
    this.archiveWorkspace = archiveWorkspace;
    store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_archive_recovery_pending_tasks (
      recovered_into_binding_id TEXT NOT NULL,
      source_binding_id TEXT NOT NULL,
      source_manifest_digest TEXT NOT NULL CHECK (length(source_manifest_digest)=64),
      source_task_id TEXT NOT NULL,
      source_status TEXT NOT NULL,
      goal TEXT NOT NULL,
      card_id TEXT,
      source_created_at TEXT NOT NULL,
      reason TEXT NOT NULL,
      source_evidence_json TEXT NOT NULL DEFAULT '{}',
      imported_at TEXT NOT NULL,
      PRIMARY KEY(recovered_into_binding_id,source_binding_id,source_manifest_digest,source_task_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workbench_archive_recovery_pending_agent_instructions (
      recovered_into_binding_id TEXT NOT NULL,
      source_binding_id TEXT NOT NULL,
      source_manifest_digest TEXT NOT NULL CHECK (length(source_manifest_digest)=64),
      agent_id TEXT NOT NULL,
      source_agent_name TEXT NOT NULL,
      source_version_id TEXT NOT NULL,
      source_version_number INTEGER NOT NULL CHECK (source_version_number > 0),
      instructions_digest TEXT NOT NULL CHECK (length(instructions_digest)=64),
      instructions TEXT NOT NULL,
      source_created_at TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY(recovered_into_binding_id,source_binding_id,source_manifest_digest,agent_id,source_version_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workbench_archive_recovery_conflicts (
      binding_id TEXT NOT NULL,
      conflict_id TEXT NOT NULL CHECK(length(conflict_id)=64),
      source_manifest_digest TEXT NOT NULL CHECK(length(source_manifest_digest)=64),
      type TEXT NOT NULL,
      record_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      reason TEXT NOT NULL,
      record_json TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY(binding_id,conflict_id)
    ) STRICT;`);
    if (!tableColumns(store.db, 'workbench_archive_recovery_pending_tasks').includes('source_evidence_json')) {
      store.db.exec("ALTER TABLE workbench_archive_recovery_pending_tasks ADD COLUMN source_evidence_json TEXT NOT NULL DEFAULT '{}' ");
    }
  }

  listRecordsSync(scopes) {
    const { db } = this.store;
    const selected = new Set(scopes);
    const records = [];
    if (selected.has('projects')) {
      for (const row of readRows(db, 'workbench_cards')) records.push(record('project:card', row.id, row.updated_at, rowValue(row,
        ['id', 'title', 'project_name', 'group_name', 'responsible_agent_id', 'description', 'created_at', 'updated_at', 'deleted_at', 'archived_at'])));
      for (const row of readRows(db, 'workbench_project_progress')) records.push(record('project:progress', row.project_name, row.updated_at, rowValue(row,
        ['project_name', 'check_date', 'last_progress_date', 'last_progress_note', 'business_status', 'status_reason', 'updated_at'])));
      for (const row of readRows(db, 'workbench_card_links')) {
        const id = json([row.card_id, row.related_card_id]);
        records.push(record('project:link', id, row.created_at, rowValue(row, ['card_id', 'related_card_id', 'created_at'])));
      }
      for (const row of readRows(db, 'workbench_metrics')) records.push(record('project:metric', row.id, row.updated_at, rowValue(row,
        ['id', 'card_id', 'name', 'value', 'unit', 'period', 'source', 'source_label', 'updated_at'])));
      for (const row of readRows(db, 'workbench_operating_projects')) records.push(record('project:operating-project', row.card_id, row.updated_at,
        rowValue(row, ['card_id', 'preset', 'preset_version', 'created_at', 'updated_at'])));
      for (const row of readRows(db, 'workbench_operating_project_progress')) records.push(record('project:operating-progress', row.card_id, row.updated_at,
        rowValue(row, ['card_id', 'check_date', 'last_progress_date', 'last_progress_note', 'business_status', 'status_reason', 'updated_at'])));
      for (const row of readRows(db, 'workbench_operating_capabilities')) records.push(record('project:capability', json([row.card_id, row.capability]), row.updated_at ?? row.created_at,
        { ...rowValue(row, ['card_id', 'capability', 'version', 'created_at']), updated_at: row.updated_at ?? row.created_at }));
      for (const row of readRows(db, 'workbench_github_project_bindings')) records.push(record('project:github-binding', row.binding_id, row.updated_at, {
        binding_id: row.binding_id, project_id: row.project_id, project_card_id: row.project_card_id,
        repository_owner: row.repository_owner, repository_name: row.repository_name,
        status: row.status === 'disabled' ? 'disabled' : 'disconnected', traffic_permission: 0, last_success_at: row.last_success_at,
        created_at: row.created_at, updated_at: row.updated_at,
      }));
      for (const row of readRows(db, 'workbench_project_douyin_settings')) records.push(record('project:douyin-setting', row.card_id, row.updated_at,
        { card_id: row.card_id, enabled: 0, updated_at: row.updated_at }));
      const observations = readOperatingObservationRecords(db);
      const douyinBindingTimes = new Map(observations.filter(item => item.type === 'project:douyin-binding')
        .map(item => [item.id, item.updatedAt]));
      for (const row of readRows(db, 'workbench_project_douyin_accounts')) {
        const id = json([row.card_id, row.account_identity]);
        const setting = db.prepare('SELECT updated_at FROM workbench_project_douyin_settings WHERE card_id=?').get(row.card_id);
        records.push(record('project:douyin-account', id, setting?.updated_at ?? douyinBindingTimes.get(id) ?? '',
          rowValue(row, ['card_id', 'account_identity'])));
      }
      records.push(...observations);
      for (const row of readRows(db, 'workbench_operating_team')) records.push(record('project:team-member', json([row.card_id, row.role]), row.created_at,
        rowValue(row, ['card_id', 'role', 'agent_id', 'version', 'created_at'])));
      for (const row of readRows(db, 'workbench_github_release_changes')) records.push(record('project:github-release', json([row.project_name, row.repository, row.release_id]), row.observed_at,
        rowValue(row, ['project_name', 'repository', 'release_id', 'tag', 'baseline_tag', 'url', 'published_at', 'observed_at'])));
    }
    if (selected.has('preferences')) {
      for (const row of readRows(db, 'workbench_attention_visibility')) records.push(record('preference:attention-visibility', row.issue_id, row.changed_at,
        rowValue(row, ['issue_id', 'action', 'changed_at'])));
      const preferenceValues = {
        'overview-view': new Set(['graph', 'list', 'projects']),
        'desk-task-filter': new Set(['attention', 'running', 'done']),
      };
      for (const row of readRows(db, 'workbench_operating_preferences')) {
        if (preferenceValues[row.setting]?.has(row.value)) records.push(record('preference:setting', row.setting, row.updated_at,
          rowValue(row, ['setting', 'value', 'updated_at'])));
      }
    }
    if (selected.has('archive-references')) {
      for (const row of readRows(db, 'archive_workspace_card_links')) records.push(record('archive:card-link', json([row.card_id, row.rel_path]), row.created_at,
        rowValue(row, ['card_id', 'rel_path', 'created_at'])));
    }
    if (selected.has('agents')) {
      for (const row of readRows(db, 'positions')) records.push(record('agent:position', row.id, row.updated_at, rowValue(row, ['id', 'name', 'description', 'is_template', 'created_at', 'updated_at'])));
      for (const row of readRows(db, 'skills')) records.push(record('agent:skill', row.id, row.updated_at, rowValue(row, ['id', 'name', 'description', 'is_template', 'created_at', 'updated_at'])));
      const skills = new Map();
      for (const row of readRows(db, 'agent_skills')) {
        const list = skills.get(row.agent_id) ?? [];
        list.push({ skillId: row.skill_id, seq: row.seq }); skills.set(row.agent_id, list);
      }
      for (const row of readRows(db, 'agents')) {
        const value = rowValue(row, ['id', 'name', 'description', 'project_name', 'position_id', 'manager_id', 'role_label', 'status', 'created_at', 'updated_at']);
        value.skills = skills.get(row.id) ?? [];
        records.push(record('agent:profile', row.id, row.updated_at, value));
      }
      for (const row of readRows(db, 'workbench_agent_model_selections')) records.push(record('agent:model-selection', row.agent_id, row.updated_at,
        rowValue(row, ['agent_id', 'provider_id', 'model_id', 'updated_at'])));
    }
    if (selected.has('agent-instructions')) {
      for (const row of readRows(db, 'workbench_agent_templates')) {
        const preset = portableAgentTemplate(row);
        if (preset) records.push(record('agent:template-version', json([row.template_id, row.version]), row.created_at,
          { ...rowValue(row, ['template_id', 'version', 'digest', 'created_at']), preset_json: preset }));
      }
      for (const agent of readRows(db, 'agents')) {
        if (typeof this.store.listAgentProfileVersions !== 'function' || typeof this.store.getAgentProfileVersion !== 'function') continue;
        try {
          const latest = this.store.listAgentProfileVersions(agent.id)[0];
          if (!latest) continue;
          const version = this.store.getAgentProfileVersion(agent.id, latest.versionId);
          if (!version.instructions || version.instructions.length > 20000 || hasCredentialSignal(version.instructions)) continue;
          records.push(record('agent:instruction-draft', json([agent.id, version.versionId, version.instructionsDigest]), version.createdAt, {
            agentId: agent.id, sourceAgentName: agent.name, sourceVersionId: version.versionId,
            sourceVersionNumber: version.versionNumber, instructionsDigest: version.instructionsDigest,
            instructions: version.instructions, sourceCreatedAt: version.createdAt,
          }));
        } catch { /* Unreadable or unverifiable profile history is deliberately not portable. */ }
      }
      for (const row of readRows(db, 'workbench_archive_recovery_pending_agent_instructions')) {
        const id = json([row.agent_id, row.source_version_id, row.instructions_digest]);
        if (records.some((item) => item.type === 'agent:instruction-draft' && item.id === id)) continue;
        records.push(record('agent:instruction-draft', id, row.imported_at, {
          agentId: row.agent_id, sourceAgentName: row.source_agent_name, sourceVersionId: row.source_version_id,
          sourceVersionNumber: row.source_version_number, instructionsDigest: row.instructions_digest,
          instructions: row.instructions, sourceCreatedAt: row.source_created_at,
          sourceBindingId: row.source_binding_id, sourceManifestDigest: row.source_manifest_digest,
        }));
      }
    }
    if (selected.has('tasks')) {
      const githubHandoffs = new Set();
      for (const row of readRows(db, 'workbench_github_upgrade_tasks')) {
        const handoff = db.prepare('SELECT id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,execution_status,execution_result_json,execution_completed_at,created_at FROM workbench_handoffs WHERE id=?').get(row.handoff_id);
        const release = db.prepare('SELECT * FROM workbench_github_release_changes WHERE project_name=? AND repository=? AND release_id=?').get(row.project_name,row.repository,row.change_id);
        if (!handoff || !release) continue;
        githubHandoffs.add(handoff.id);
        let checklist; let results; let sourceReceipts;
        try {
          sourceReceipts = githubSourceReceipts(JSON.parse(row.source_receipts_json));
          checklist = JSON.parse(row.checklist_json).map((item) => rowValue(item, ['id','title','action','expected','basis']));
          const rawResults = JSON.parse(row.results_json);
          results = Object.fromEntries(Object.entries(rawResults).map(([id, value]) => [id, rowValue(value, ['result','recordedAt'])]));
        } catch { checklist = null; results = null; }
        const savedChecks = Object.values(results ?? {});
        const checkTimeKnown = timestampIsValid(row.checks_updated_at)
          || (row.checks_updated_at === null && row.checks_version === savedChecks.length);
        const changedAt = [handoff.created_at, row.decided_at, row.checks_updated_at, sourceReceipts?.[0]?.updatedAt,
          ...savedChecks.map((check) => check.recordedAt)]
          .filter(timestampIsValid).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? '';
        const value = {
          handoff: { id: handoff.id, requestId: handoff.request_id, requestSignature: handoff.request_signature, goal: handoff.goal,
            cardId: handoff.card_id, agentId: handoff.agent_id, snapshot: safeSnapshot(handoff.snapshot_json), createdAt: handoff.created_at,
            completedAt: handoff.execution_completed_at ?? handoff.created_at },
          release: rowValue(release, ['project_name','repository','release_id','tag','baseline_tag','url','published_at','observed_at']),
          upgrade: { handoff_id: row.handoff_id, project_name: row.project_name, repository: row.repository, change_id: row.change_id,
            is_primary: row.is_primary, checklist, results, checks_version: row.checks_version, decision: row.decision,
            decided_at: row.decided_at, decision_reason: row.decision_reason,
            ...(!checkTimeKnown && { checkHistoryIncomplete: true }) },
          ...(sourceReceipts?.length && { sourceReceipts }),
        };
        if (handoff.execution_status === 'completed' && timestampIsValid(changedAt)
          && validGithubUpgrade(value) && !hasCredentialSignal(value.upgrade.decision_reason ?? '')) records.push(record('task:github-upgrade', handoff.id, changedAt, value));
        else records.push(record('task:pending-checkpoint', handoff.id, '', { originalTaskId: handoff.id, goal: handoff.goal,
          cardId: handoff.card_id, createdAt: handoff.created_at, sourceStatus: handoff.execution_status, state: '待核对',
          reason: 'GitHub 升级验收任务状态不完整，需人工核对' }));
      }
      const planning = readRows(db, 'workbench_ceo_goal_plans');
      const targetLinks = readRows(db, 'workbench_unassigned_target_handoffs');
      const targetByHandoff = new Map(targetLinks.map(row => [row.handoff_id, row.target_id]));
      const githubRefsByTarget = new Map();
      for (const row of planning) {
        const scope = readGitHubTaskObservationRefs(row.scope_json);
        if (scope) githubRefsByTarget.set(row.target_id, scope);
      }
      const githubRefs = (targetId, cardId) => {
        const scope = githubRefsByTarget.get(targetId);
        return scope && scope.cardId === cardId ? scope.refs : undefined;
      };
      const operatingVideoCards = new Map(exists(db, 'workbench_unassigned_target_handoffs')
        ? this.store.listOperatingVideoTaskLinks().map(({ handoffId, cardId }) => [handoffId, cardId]) : []);
      const trackedExecution = new Set(['workbench_execution_queue', 'workbench_goal_workflows',
        'workbench_unassigned_target_handoffs'].flatMap(table => exists(db, table)
        ? db.prepare(`SELECT handoff_id FROM ${table}`).all().map(row => row.handoff_id) : []));
      for (const row of readRows(db, 'workbench_handoffs')) {
        if (githubHandoffs.has(row.id)) continue;
        const sourceEvidence = sourceEvidenceForHandoff(db, row, operatingVideoCards.get(row.id) === row.card_id,
          trackedExecution.has(row.id), githubRefs(targetByHandoff.get(row.id), row.card_id));
        const unstarted = isUnstartedRecovery(row.execution_status, sourceEvidence);
        records.push(record('task:pending-checkpoint', row.id, '', {
          originalTaskId: row.id, goal: row.goal, cardId: row.card_id, createdAt: row.created_at, sourceStatus: row.execution_status,
          sourceEvidence, state: unstarted ? '待启动' : '待核对',
          reason: unstarted ? '来源交办尚未启动，核对后可按原编号恢复'
            : row.execution_status === 'completed' ? '原工作台签收不能由清单摘要证明，需在本机原任务重新确认'
              : '原任务执行结果需在原环境核实',
        }));
      }
      const engaged = new Set([...planning, ...targetLinks, ...readRows(db, 'workbench_unassigned_target_attribution_handoffs')]
        .map(item => item.target_id));
      for (const row of readRows(db, 'workbench_unassigned_targets')) {
        if (row.revision === 0 && !row.card_id && !row.intent_json && !row.attribution_question
          && !engaged.has(row.id) && !taskIsHidden(db, 'target', row.id)) {
          records.push(record('task:draft-target', row.id, row.created_at, rowValue(row, ['id','request_id','goal','created_at'])));
        } else {
          const githubObservations = githubRefs(row.id, row.card_id);
          records.push(record('task:pending-checkpoint', row.id, '', {
            originalTaskId: row.id, goal: row.goal, cardId: row.card_id, createdAt: row.created_at,
            sourceStatus: row.status, sourceEvidence: {
              sourceState: { kind: 'attribution-target', status: row.status, revision: row.revision },
              ...(githubObservations && { githubObservations }),
            },
            state: '待核对', reason: '待归属任务需要负责人确认，不会自动分派',
          }));
        }
      }
      for (const row of readRows(db, 'workbench_archive_recovery_pending_tasks')) {
        const stored = readStoredRecoveryEvidence(row.source_evidence_json);
        const sourceEvidence = stored.sourceEvidence;
        records.push(record('task:recovery-evidence', json([row.source_binding_id, row.source_manifest_digest, row.source_task_id]), row.imported_at, {
          sourceBindingId: row.source_binding_id, sourceManifestDigest: row.source_manifest_digest,
          originalTaskId: row.source_task_id, sourceStatus: row.source_status, goal: row.goal, cardId: row.card_id,
          createdAt: row.source_created_at, sourceEvidence, reason: row.reason,
          sourceReceipts: [...stored.importedHistory, ...localReviewReceipts(stored.localReview, sourceEvidence)].slice(-40),
        }));
      }
    }
    return records.filter(item => !hasCredentialSignal(item.value));
  }

  async listRecords(scopes) { return this.listRecordsSync(scopes); }

  async applyRecords({ mode, scopes, records, expectedLocal = [], confirmed, archiveBindingConfirmed = false,
    archiveBindingId = null, sourceManifestDigest = null, sourceArchiveId = null, pendingConflicts }) {
    if (mode === 'overwrite' && confirmed !== true) throw new Error('recovery-overwrite-confirmation-required');
    const selected = new Set(scopes);
    const imported = [];
    const conflicts = [];
    let skipped = 0;
    let keptLocal = 0;
    let restoredConflictEvidence = 0;
    const { db } = this.store;
    const ordered = orderRecords(records);
    conflicts.push(...ordered.rejected);
    const counts = new Map();
    for (const item of ordered.safe) {
      const key = `${item.type}\0${item.id}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const duplicates = new Set([...counts].filter(([, count]) => count > 1).map(([key]) => key));
    const expectedByKey = new Map(expectedLocal.map((item) => [`${item.type}\0${item.id}`, item]));
    const actualByKey = new Map(this.listRecordsSync(scopes).map((item) => [`${item.type}\0${item.id}`, item]));
    const archiveItems = ordered.safe.filter((item) => item.type === 'archive:card-link');
    this.store.transaction(() => {
      if (confirmed === true && archiveBindingConfirmed === true && typeof archiveBindingId === 'string'
        && archiveBindingId && DIGEST.test(sourceManifestDigest ?? '') && Array.isArray(pendingConflicts)) {
        restoredConflictEvidence = this.saveRecoveryConflicts(archiveBindingId, scopes, pendingConflicts)
          .filter(item => item?.inserted).length;
      }
      const transactionalLocalByKey = new Map(this.listRecordsSync(scopes).map((item) => [`${item.type}\0${item.id}`, item]));
      for (const item of ordered.safe.filter((record) => record.type !== 'archive:card-link')) {
        const scope = Object.keys(SCOPE_TYPES).find((key) => SCOPE_TYPES[key].includes(item.type));
        if (!scope || !selected.has(scope) || !item.value || typeof item.value !== 'object') { skipped++; continue; }
        if (item.type === 'task:pending-checkpoint') {
          if (!identityMatches(item) || duplicates.has(`${item.type}\0${item.id}`)) {
            conflicts.push({ ...item, reason: '原任务稳定编号缺失/不匹配或清单编号重复，保留待核对' });
            continue;
          }
          if (confirmed !== true || typeof archiveBindingId !== 'string' || !archiveBindingId || !DIGEST.test(sourceManifestDigest ?? '')) {
            conflicts.push({ ...item, reason: '缺少绑定确认或清单摘要，未保存待核对任务证据' });
            continue;
          }
          try {
            const value = item.value;
            if (typeof value.goal !== 'string' || !value.goal.trim() || value.goal.length > 2000 || hasCredentialSignal(value)
              || (value.createdAt !== undefined && typeof value.createdAt !== 'string')) throw new Error('任务摘要无法安全保存');
            const originBinding = typeof value.sourceBindingId === 'string' && value.sourceBindingId
              ? value.sourceBindingId : (sourceArchiveId ?? archiveBindingId);
            const originDigest = DIGEST.test(value.sourceManifestDigest ?? '') ? value.sourceManifestDigest : sourceManifestDigest;
            const changed = this.saveRecoveryTaskEvidence(db,
              record('task:recovery-evidence', json([originBinding, originDigest, value.originalTaskId]), new Date().toISOString(),
                { ...value, sourceBindingId: originBinding, sourceManifestDigest: originDigest }), archiveBindingId);
            if (changed) {
              imported.push(item);
              conflicts.push({ ...item, reason: item.value.reason ?? '旧任务状态已保存为只读待核对证据；未进入执行队列' });
            } else keptLocal++;
          } catch (error) {
            conflicts.push({ ...item, reason: error instanceof Error ? error.message : '任务证据保存失败' });
          }
          continue;
        }
        if (item.type === 'task:recovery-evidence' || item.type === 'agent:instruction-draft') {
          if (confirmed !== true || typeof archiveBindingId !== 'string' || !archiveBindingId || !DIGEST.test(sourceManifestDigest ?? '')) {
            conflicts.push({ ...item, reason: '缺少绑定确认或清单摘要，未保存待采用证据' });
            continue;
          }
          try {
            const changed = item.type === 'task:recovery-evidence'
              ? this.saveRecoveryTaskEvidence(db, item, archiveBindingId)
              : this.saveAgentInstructionDraft(db, item, archiveBindingId, sourceManifestDigest, sourceArchiveId);
            if (changed) {
              imported.push(item);
              conflicts.push({ ...item, reason: item.type === 'agent:instruction-draft'
                ? 'Agent 自定义指令已保存为待采用草稿；不会写入或启用当前配置'
                : '普通任务证据已保存为只读待核对记录；未进入执行队列' });
            } else keptLocal++;
          } catch (error) {
            conflicts.push({ ...item, reason: error instanceof Error ? error.message : '待采用证据保存失败' });
          }
          continue;
        }
        const key = `${item.type}\0${item.id}`;
        if (duplicates.has(key)) {
          conflicts.push({ ...item, reason: '清单存在重复编号，整组保留待核对' });
          continue;
        }
        if (!identityMatches(item) || !timestampIsValid(item.updatedAt)) {
          conflicts.push({ ...item, reason: '原始稳定编号或修改时间缺失/不匹配，保留待核对' });
          continue;
        }
        const expected = expectedByKey.get(key) ?? null;
        const actual = transactionalLocalByKey.get(key) ?? null;
        if (JSON.stringify(expected) !== JSON.stringify(actual)) {
          conflicts.push({ ...item, reason: '本机记录在预览后发生变化，请重新预览' });
          continue;
        }
        if (item.type === 'task:github-upgrade' && actual?.updatedAt === item.updatedAt && isDeepStrictEqual(actual.value, item.value)) {
          keptLocal++;
          continue;
        }
        try {
          const changed = this.store.transaction(() => { switch (item.type) {
            case 'project:card': insertOrUpdate(db, 'workbench_cards', item.value, 'id', ['id','title','project_name','group_name','responsible_agent_id','description','created_at','updated_at','deleted_at','archived_at']); break;
            case 'project:progress': insertOrUpdate(db, 'workbench_project_progress', item.value, 'project_name', ['project_name','check_date','last_progress_date','last_progress_note','business_status','status_reason','updated_at']); break;
            case 'project:link':
              if (!db.prepare('SELECT 1 FROM workbench_cards WHERE id IN (?,?) GROUP BY 1 HAVING COUNT(*)=2').get(item.value.card_id, item.value.related_card_id)) throw new Error('recovery-link-card-missing');
              db.prepare('INSERT INTO workbench_card_links(card_id,related_card_id,created_at) VALUES(?,?,?) ON CONFLICT(card_id,related_card_id) DO NOTHING').run(item.value.card_id,item.value.related_card_id,item.value.created_at); break;
            case 'project:metric': insertOrUpdate(db, 'workbench_metrics', item.value, 'id', ['id','card_id','name','value','unit','period','source','source_label','updated_at']); break;
            case 'project:operating-project': insertOrUpdate(db, 'workbench_operating_projects', item.value, 'card_id', ['card_id','preset','preset_version','created_at','updated_at']); break;
            case 'project:operating-progress': insertOrUpdate(db, 'workbench_operating_project_progress', item.value, 'card_id', ['card_id','check_date','last_progress_date','last_progress_note','business_status','status_reason','updated_at']); break;
            case 'project:capability': {
              const { capability, version } = item.value;
              if (!Number.isInteger(version) || !Object.hasOwn(CAPABILITY_VERSIONS, capability)
                || !Object.hasOwn(CAPABILITY_VERSIONS[capability], version)) throw new Error('recovery-module-version-unsupported');
              if (tableColumns(db, 'workbench_operating_capabilities').includes('updated_at')) {
                db.prepare('INSERT INTO workbench_operating_capabilities(card_id,capability,version,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(card_id,capability) DO UPDATE SET version=excluded.version,created_at=excluded.created_at,updated_at=excluded.updated_at')
                  .run(item.value.card_id,item.value.capability,item.value.version,item.value.created_at,item.value.updated_at);
              } else {
                db.prepare('INSERT INTO workbench_operating_capabilities(card_id,capability,version,created_at) VALUES(?,?,?,?) ON CONFLICT(card_id,capability) DO UPDATE SET version=excluded.version,created_at=excluded.created_at')
                  .run(item.value.card_id,item.value.capability,item.value.version,item.value.created_at);
              }
              break;
            }
            case 'preference:attention-visibility': insertOrUpdate(db, 'workbench_attention_visibility', item.value, 'issue_id', ['issue_id','action','changed_at']); break;
            case 'preference:setting': {
              const allowed = { 'overview-view': ['graph', 'list', 'projects'], 'desk-task-filter': ['attention', 'running', 'done'] };
              if (!allowed[item.value.setting]?.includes(item.value.value)) throw new Error('recovery-preference-value-unsupported');
              insertOrUpdate(db, 'workbench_operating_preferences', item.value, 'setting', ['setting','value','updated_at']);
              break;
            }
            case 'project:github-observation': case 'project:douyin-binding': case 'project:douyin-snapshot':
              applyOperatingObservationRecord(db, item);
              break;
            case 'project:github-binding': {
              const value = item.value;
              const status = value.status === 'disabled' ? 'disabled' : 'disconnected';
              if (value.project_id !== value.project_card_id
                || !db.prepare('SELECT 1 FROM workbench_cards WHERE id=?').get(value.project_card_id)
                || ![value.repository_owner, value.repository_name].every(part => typeof part === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(part))) {
                throw new Error('recovery-github-binding-invalid');
              }
              db.prepare(`INSERT INTO workbench_github_project_bindings(binding_id,project_id,project_card_id,repository_owner,repository_name,status,traffic_permission,last_success_at,last_error,created_at,updated_at)
                VALUES(?,?,?,?,?,?,0,?,NULL,?,?) ON CONFLICT(binding_id) DO UPDATE SET project_id=excluded.project_id,
                  project_card_id=excluded.project_card_id,repository_owner=excluded.repository_owner,repository_name=excluded.repository_name,
                  status=excluded.status,traffic_permission=0,last_success_at=excluded.last_success_at,last_error=NULL,updated_at=excluded.updated_at`)
                .run(value.binding_id,value.project_id,value.project_card_id,value.repository_owner,value.repository_name,status,value.last_success_at,value.created_at,value.updated_at);
              break;
            }
            case 'project:douyin-setting': insertOrUpdate(db, 'workbench_project_douyin_settings', { ...item.value, enabled: 0 }, 'card_id', ['card_id','enabled','updated_at']); break;
            case 'project:douyin-account': db.prepare('INSERT INTO workbench_project_douyin_accounts(card_id,account_identity) VALUES(?,?) ON CONFLICT(card_id,account_identity) DO NOTHING').run(item.value.card_id,item.value.account_identity); break;
            case 'project:team-member': db.prepare('INSERT INTO workbench_operating_team(card_id,role,agent_id,version,created_at) VALUES(?,?,?,?,?) ON CONFLICT(card_id,role) DO UPDATE SET agent_id=excluded.agent_id,version=excluded.version,created_at=excluded.created_at').run(item.value.card_id,item.value.role,item.value.agent_id,item.value.version,item.value.created_at); break;
            case 'project:github-release': {
              const value = item.value;
              if (!validGitHubRelease(value)) throw new Error('recovery-github-release-invalid');
              db.prepare(`INSERT INTO workbench_github_release_changes(project_name,repository,release_id,tag,baseline_tag,url,published_at,observed_at)
                VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_name,repository,release_id) DO UPDATE SET tag=excluded.tag,
                baseline_tag=excluded.baseline_tag,url=excluded.url,published_at=excluded.published_at,observed_at=excluded.observed_at`)
                .run(value.project_name,value.repository,value.release_id,value.tag,value.baseline_tag,value.url,value.published_at,value.observed_at);
              break;
            }
            case 'agent:position': insertOrUpdate(db, 'positions', item.value, 'id', ['id','name','description','is_template','created_at','updated_at']); break;
            case 'agent:skill': insertOrUpdate(db, 'skills', item.value, 'id', ['id','name','description','is_template','created_at','updated_at']); break;
            case 'agent:profile': {
              const value = item.value;
              const hasSkills = Object.hasOwn(value, 'skills');
              if (hasSkills && !Array.isArray(value.skills)) throw new Error('recovery-agent-skills-invalid');
              const existing = db.prepare('SELECT status FROM agents WHERE id=?').get(value.id);
              const safeValue = { ...value, status: existing?.status ?? 'disabled' };
              insertOrUpdate(db, 'agents', safeValue, 'id', ['id','name','description','project_name','position_id','manager_id','role_label','status','created_at','updated_at']);
              if (hasSkills) {
                db.prepare('DELETE FROM agent_skills WHERE agent_id=?').run(value.id);
                for (const relation of value.skills) db.prepare('INSERT INTO agent_skills(agent_id,skill_id,seq) VALUES(?,?,?)').run(value.id, relation.skillId, relation.seq);
              }
              break;
            }
            case 'agent:template-version': {
              const value = item.value;
              const preset = portableAgentTemplate(value);
              if (!preset || value.created_at !== item.updatedAt) throw new Error('recovery-agent-template-invalid');
              const prior = db.prepare('SELECT digest,preset_json FROM workbench_agent_templates WHERE template_id=? AND version=?')
                .get(value.template_id, value.version);
              if (prior && (prior.digest !== value.digest || prior.preset_json !== preset)) throw new Error('recovery-agent-template-version-conflict');
              if (!prior) db.prepare('INSERT INTO workbench_agent_templates VALUES(?,?,?,?,?)')
                .run(value.template_id, value.version, value.digest, preset, value.created_at);
              break;
            }
            case 'agent:model-selection': insertOrUpdate(db, 'workbench_agent_model_selections', item.value, 'agent_id', ['agent_id','provider_id','model_id','updated_at']); break;
            case 'task:github-upgrade': return this.importGithubUpgradeTask(db, item);
            case 'task:draft-target': {
              const value = item.value;
              const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
              if (!uuid.test(value.id) || !uuid.test(value.request_id) || value.created_at !== item.updatedAt
                || typeof value.goal !== 'string' || !value.goal.trim() || value.goal.length > 500) throw new Error('recovery-draft-invalid');
              if (db.prepare('SELECT 1 FROM workbench_unassigned_targets WHERE id=? OR request_id=?').get(value.id, value.request_id)
                || taskIsHidden(db, 'target', value.id)) throw new Error('本机已有同一交办，已保留本机状态');
              db.prepare(`INSERT INTO workbench_unassigned_targets(id,request_id,request_signature,goal,status,created_at)
                VALUES(?,?,?,?,'pending_attribution',?)`).run(value.id,value.request_id,json([value.goal]),value.goal,value.created_at);
              break;
            }
            default: throw new Error('recovery-record-type-unsupported');
          } });
          if (changed === false) { keptLocal++; continue; }
          imported.push(item);
          if (item.type === 'task:github-upgrade'
            && (item.value.upgrade.decision || Object.keys(item.value.upgrade.results).length > 0)) {
            conflicts.push({ ...item, reason: '档案原验收决定与实机结果仅作为来源证据保留，请在本机从原任务重新确认' });
          }
        } catch (error) {
          conflicts.push({ ...item, reason: error instanceof Error ? error.message : '依赖缺失或数据校验失败' });
        }
      }
    });
    for (const item of archiveItems) {
      const key = `${item.type}\0${item.id}`;
      if (duplicates.has(key) || !identityMatches(item) || !timestampIsValid(item.updatedAt)) {
        conflicts.push({ ...item, reason: '档案引用缺少可信主键/时间或清单存在重复编号，保留待核对' });
        continue;
      }
      if (JSON.stringify(expectedByKey.get(key) ?? null) !== JSON.stringify(actualByKey.get(key) ?? null)) {
        conflicts.push({ ...item, reason: '本机档案引用在预览后发生变化，请重新预览' });
        continue;
      }
      if (!confirmed || archiveBindingConfirmed !== true || typeof archiveBindingId !== 'string' || !archiveBindingId || !this.archiveWorkspace) {
        conflicts.push({ ...item, reason: '档案已绑定并确认后，才能重新关联相对路径' });
        continue;
      }
      try {
        const location = await this.archiveWorkspace.getArchiveLocation();
        if (!location?.identityValid || location.bindingId !== archiveBindingId) throw new Error('archive-recovery-binding-changed');
        if (!timestampIsValid(item.updatedAt) || item.value.created_at !== item.updatedAt) throw new Error('archive-reference-time-unreliable');
        await this.archiveWorkspace.saveCardArchiveLink(item.value.card_id, item.value.rel_path, archiveBindingId);
        const after = await this.archiveWorkspace.getArchiveLocation();
        if (!after?.identityValid || after.bindingId !== archiveBindingId) throw new Error('archive-recovery-binding-changed');
        this.store.transaction(() => {
          const saved = db.prepare('UPDATE archive_workspace_card_links SET created_at=? WHERE card_id=? AND rel_path=?')
            .run(item.value.created_at, item.value.card_id, item.value.rel_path);
          if (Number(saved.changes) !== 1) throw new Error('archive-reference-not-saved');
        });
        imported.push(item);
      } catch (error) {
        conflicts.push({ ...item, reason: error instanceof Error ? error.message : '当前档案未能验证该相对路径' });
      }
    }
    return { imported: imported.length, keptLocal, conflicts, skipped,
      ...(restoredConflictEvidence ? { restoredConflictEvidence } : {}) };
  }

  importGithubUpgradeTask(db, { value, updatedAt }) {
    if (!validGithubUpgrade(value)) throw new Error('recovery-github-upgrade-invalid');
    const { handoff, release, upgrade } = value;
    if (!db.prepare('SELECT 1 FROM agents WHERE id=?').get(handoff.agentId)) throw new Error('recovery-github-upgrade-agent-missing');
    if (handoff.cardId && !db.prepare('SELECT 1 FROM workbench_cards WHERE id=?').get(handoff.cardId)) throw new Error('recovery-github-upgrade-card-missing');
    const prior = db.prepare('SELECT id,request_id,execution_status,agent_id,card_id FROM workbench_handoffs WHERE id=?').get(handoff.id);
    const priorUpgrade = db.prepare('SELECT * FROM workbench_github_upgrade_tasks WHERE handoff_id=?').get(handoff.id);
    if (prior && (!priorUpgrade || prior.execution_status !== 'completed' || prior.request_id !== handoff.requestId
      || prior.card_id !== handoff.cardId || prior.agent_id !== handoff.agentId || priorUpgrade.change_id !== release.release_id
      || priorUpgrade.project_name !== release.project_name || priorUpgrade.repository !== release.repository)) {
      throw new Error('recovery-github-upgrade-task-identity-conflict');
    }
    const priorReceipts = priorUpgrade ? JSON.parse(priorUpgrade.source_receipts_json) : [];
    const receipts = [...priorReceipts, ...githubSourceReceipts(value.sourceReceipts)];
    const checks = upgrade.checklist.flatMap(({ id, title }) => Object.hasOwn(upgrade.results, id)
      ? [{ id, title, ...rowValue(upgrade.results[id], ['result','recordedAt']) }] : []);
    if (upgrade.decision || checks.length || upgrade.checkHistoryIncomplete) receipts.push({ updatedAt, status: upgrade.decision ?? 'pending',
      decidedAt: upgrade.decided_at, reason: upgrade.decision_reason, checks,
      ...(upgrade.checkHistoryIncomplete && { checkHistoryIncomplete: true }) });
    const sources = json(githubSourceReceipts(receipts));
    if (priorUpgrade) {
      if (sources === priorUpgrade.source_receipts_json) return false;
      db.prepare('UPDATE workbench_github_upgrade_tasks SET source_receipts_json=? WHERE handoff_id=?').run(sources, handoff.id);
      return true;
    }
    db.prepare(`INSERT INTO workbench_github_release_changes(project_name,repository,release_id,tag,baseline_tag,url,published_at,observed_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_name,repository,release_id) DO UPDATE SET tag=excluded.tag,
      baseline_tag=excluded.baseline_tag,url=excluded.url,published_at=excluded.published_at,observed_at=excluded.observed_at`)
      .run(release.project_name,release.repository,release.release_id,release.tag,release.baseline_tag,release.url,release.published_at,release.observed_at);
    const agent = db.prepare('SELECT id,name,description,project_name FROM agents WHERE id=?').get(handoff.agentId);
    const card = handoff.cardId ? db.prepare('SELECT id,title,project_name,responsible_agent_id,description FROM workbench_cards WHERE id=?').get(handoff.cardId) : null;
    if (!agent || (handoff.cardId && !card)) throw new Error('recovery-github-upgrade-snapshot-context-missing');
    const snapshot = {
      purpose: 'github-upgrade', recoveredFromArchive: true,
      agent: { id: agent.id, name: agent.name, description: agent.description, projectName: agent.project_name },
      ...(card ? { card: { id: card.id, title: card.title, projectName: card.project_name, responsibleAgentId: card.responsible_agent_id, description: card.description, metrics: [] } } : {}),
    };
    db.prepare(`INSERT INTO workbench_handoffs(id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,
      execution_status,execution_completed_at,created_at)
      VALUES(?,?,?,?,?,?,?,'pending_execution_adapter','completed',?,?)`)
      .run(handoff.id,handoff.requestId,handoff.requestSignature,handoff.goal,handoff.cardId,handoff.agentId,
        json(snapshot),handoff.completedAt,handoff.createdAt);
    db.prepare(`INSERT INTO workbench_github_upgrade_tasks(handoff_id,project_name,repository,change_id,is_primary,checklist_json,source_receipts_json)
      VALUES(?,?,?,?,?,?,?)`).run(upgrade.handoff_id,upgrade.project_name,upgrade.repository,upgrade.change_id,upgrade.is_primary,
        json(GITHUB_UPGRADE_CHECKLIST),sources);
    return true;
  }

  saveRecoveryTaskEvidence(db, item, recoveredIntoBindingId) {
    const value = item.value;
    if (!identityMatches(item) || !timestampIsValid(item.updatedAt) || !DIGEST.test(value.sourceManifestDigest ?? '')
      || typeof value.sourceBindingId !== 'string' || !value.sourceBindingId || typeof value.originalTaskId !== 'string'
      || typeof value.goal !== 'string' || !value.goal.trim() || value.goal.length > 2000 || hasCredentialSignal(value)) {
      throw new Error('普通任务证据格式无效');
    }
    const sourceEvidence = sanitizeSourceEvidence(value.sourceEvidence);
    const sourceStatus = isUnstartedRecovery(value.sourceStatus, sourceEvidence)
      || ['starting','running','interrupted','completed','failed','cancelled','pending_attribution','unknown'].includes(value.sourceStatus)
      ? value.sourceStatus : 'unknown';
    const row = { recovered_into_binding_id: recoveredIntoBindingId, source_binding_id: value.sourceBindingId,
      source_manifest_digest: value.sourceManifestDigest, source_task_id: value.originalTaskId, source_status: sourceStatus,
      goal: value.goal, card_id: typeof value.cardId === 'string' ? value.cardId : null,
      source_created_at: typeof value.createdAt === 'string' ? value.createdAt : '',
      reason: typeof value.reason === 'string' ? value.reason.slice(0, 500) : '原任务状态需核对',
      source_evidence_json: json({ sourceEvidence, localReview: null,
        importedHistory: sanitizeImportedRecoveryHistory(value.sourceReceipts) }), imported_at: new Date().toISOString() };
    const inserted = db.prepare(`INSERT OR IGNORE INTO workbench_archive_recovery_pending_tasks
      (recovered_into_binding_id,source_binding_id,source_manifest_digest,source_task_id,source_status,goal,card_id,source_created_at,reason,source_evidence_json,imported_at)
      VALUES(@recovered_into_binding_id,@source_binding_id,@source_manifest_digest,@source_task_id,@source_status,@goal,@card_id,@source_created_at,@reason,@source_evidence_json,@imported_at)`).run(row);
    const saved = db.prepare(`SELECT source_status,goal,card_id,source_created_at,reason,source_evidence_json FROM workbench_archive_recovery_pending_tasks
      WHERE recovered_into_binding_id=? AND source_binding_id=? AND source_manifest_digest=? AND source_task_id=?`)
      .get(row.recovered_into_binding_id,row.source_binding_id,row.source_manifest_digest,row.source_task_id);
    const savedEvidence = saved && readStoredRecoveryEvidence(saved.source_evidence_json);
    if (!saved || saved.source_status !== row.source_status || saved.goal !== row.goal || saved.card_id !== row.card_id
      || saved.source_created_at !== row.source_created_at || saved.reason !== row.reason
      || json(savedEvidence.sourceEvidence) !== json(sourceEvidence)) throw new Error('已有不同任务证据，保留本机记录');
    const mergedHistory = [...savedEvidence.importedHistory, ...sanitizeImportedRecoveryHistory(value.sourceReceipts)];
    const uniqueHistory = [...new Map(mergedHistory.map(item => [`${item.phase}:${item.status}:${item.evidenceDigest}:${item.decidedAt}`, item])).values()].slice(-40);
    const historyChanged = json(uniqueHistory) !== json(savedEvidence.importedHistory);
    if (historyChanged) {
      db.prepare(`UPDATE workbench_archive_recovery_pending_tasks SET source_evidence_json=? WHERE recovered_into_binding_id=?
        AND source_binding_id=? AND source_manifest_digest=? AND source_task_id=?`)
        .run(json({ sourceEvidence: savedEvidence.sourceEvidence, localReview: savedEvidence.localReview,
          importedHistory: uniqueHistory }), row.recovered_into_binding_id, row.source_binding_id, row.source_manifest_digest, row.source_task_id);
    }
    return Number(inserted.changes) > 0 || historyChanged;
  }

  saveAgentInstructionDraft(db, item, recoveredIntoBindingId, manifestDigest, sourceArchiveId) {
    const value = item.value;
    if (!identityMatches(item) || !timestampIsValid(item.updatedAt) || typeof value.agentId !== 'string' || !value.agentId
      || typeof value.sourceVersionId !== 'string' || !value.sourceVersionId || !Number.isSafeInteger(value.sourceVersionNumber)
      || value.sourceVersionNumber < 1 || !DIGEST.test(value.instructionsDigest ?? '') || typeof value.instructions !== 'string'
      || value.instructions.length > 20000 || Buffer.byteLength(value.instructions, 'utf8') > 80000
      || sha256(value.instructions) !== value.instructionsDigest || hasCredentialSignal(value.instructions)) throw new Error('Agent 指令草稿格式或摘要无效');
    const sourceBinding = typeof value.sourceBindingId === 'string' && value.sourceBindingId
      ? value.sourceBindingId : (sourceArchiveId ?? recoveredIntoBindingId);
    const sourceManifest = DIGEST.test(value.sourceManifestDigest ?? '') ? value.sourceManifestDigest : manifestDigest;
    const row = { recovered_into_binding_id: recoveredIntoBindingId, source_binding_id: sourceBinding,
      source_manifest_digest: sourceManifest, agent_id: value.agentId,
      source_agent_name: typeof value.sourceAgentName === 'string' ? value.sourceAgentName.slice(0, 120) : value.agentId,
      source_version_id: value.sourceVersionId, source_version_number: value.sourceVersionNumber,
      instructions_digest: value.instructionsDigest, instructions: value.instructions,
      source_created_at: typeof value.sourceCreatedAt === 'string' ? value.sourceCreatedAt : item.updatedAt,
      imported_at: new Date().toISOString() };
    const inserted = db.prepare(`INSERT OR IGNORE INTO workbench_archive_recovery_pending_agent_instructions
      (recovered_into_binding_id,source_binding_id,source_manifest_digest,agent_id,source_agent_name,source_version_id,source_version_number,instructions_digest,instructions,source_created_at,imported_at)
      VALUES(@recovered_into_binding_id,@source_binding_id,@source_manifest_digest,@agent_id,@source_agent_name,@source_version_id,@source_version_number,@instructions_digest,@instructions,@source_created_at,@imported_at)`).run(row);
    const saved = db.prepare(`SELECT recovered_into_binding_id,source_binding_id,source_manifest_digest,agent_id,source_agent_name,source_version_id,source_version_number,instructions_digest,instructions,source_created_at FROM workbench_archive_recovery_pending_agent_instructions
      WHERE recovered_into_binding_id=? AND source_binding_id=? AND source_manifest_digest=? AND agent_id=? AND source_version_id=?`)
      .get(row.recovered_into_binding_id,row.source_binding_id,row.source_manifest_digest,row.agent_id,row.source_version_id);
    if (!saved || Object.keys(row).some(key => key !== 'imported_at' && saved[key] !== row[key])) throw new Error('已有不同 Agent 草稿，保留本机记录');
    return Number(inserted.changes) > 0;
  }

  saveRecoveryConflicts(bindingId, scopes, entries) {
    const insert = this.store.db.prepare(`INSERT INTO workbench_archive_recovery_conflicts
      (binding_id,conflict_id,source_manifest_digest,type,record_id,updated_at,reason,record_json,imported_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(binding_id,conflict_id) DO NOTHING`);
    return this.store.transaction(() => entries.map(item => {
      const entry = portableRecoveryConflict(item, scopes);
      if (!entry) return null;
      const { conflictId, sourceManifestDigest, reason, record } = entry;
      const saved = insert.run(bindingId, conflictId, sourceManifestDigest, record.type, record.id, record.updatedAt,
        reason, stableJsonString(record), new Date().toISOString());
      return { conflictId, reason, inserted: Number(saved.changes) === 1 };
    }));
  }

  rememberRecoveryConflicts(bindingId, sourceManifestDigest, conflicts) {
    const saved = this.saveRecoveryConflicts(bindingId, Object.keys(SCOPE_TYPES),
      conflicts.map(({ reason, ...record }) => ({ sourceManifestDigest, reason, record })));
    return conflicts.map(({ type, id, updatedAt, reason }, index) => ({
      type, id, updatedAt, reason: saved[index]?.reason ?? reason,
      ...(saved[index] ? { conflictId: saved[index].conflictId } : {}),
    }));
  }

  exportRecoveryConflicts(bindingId, scopes, previous) {
    const stored = this.store.db.prepare(`SELECT conflict_id AS conflictId,source_manifest_digest AS sourceManifestDigest,
      reason,record_json AS recordJson FROM workbench_archive_recovery_conflicts WHERE binding_id=? ORDER BY conflict_id`)
      .all(bindingId).map(({ recordJson, ...entry }) => ({ ...entry, record: JSON.parse(recordJson) }));
    const entries = [...(Array.isArray(previous) ? previous : []), ...stored]
      .map(item => portableRecoveryConflict(item, scopes)).filter(Boolean);
    return [...new Map(entries.map(item => [item.conflictId, item])).values()].sort((a, b) => a.conflictId.localeCompare(b.conflictId));
  }

  readSavedRecoveryConflict(bindingId, conflictId) {
    if (!DIGEST.test(conflictId ?? '')) throw new Error('archive-recovery-conflict-invalid');
    const row = this.store.db.prepare(`SELECT type,record_id,record_json FROM workbench_archive_recovery_conflicts
      WHERE binding_id=? AND conflict_id=?`).get(bindingId, conflictId);
    if (!row) throw new Error('archive-recovery-conflict-missing');
    const scope = Object.keys(SCOPE_TYPES).find(key => SCOPE_TYPES[key].includes(row.type));
    const local = scope && this.listRecordsSync([scope]).find(item => item.type === row.type && item.id === row.record_id);
    const format = value => JSON.stringify(value, null, 2).slice(0, 12_000);
    return { preview: format(JSON.parse(row.record_json)), localPreview: local ? format(local) : null };
  }

  listRecoveryEvidence(recoveredIntoBindingId) {
    if (typeof recoveredIntoBindingId !== 'string' || !recoveredIntoBindingId || recoveredIntoBindingId.length > 150) throw new Error('recovery-binding-invalid');
    const { db } = this.store;
    const tasks = db.prepare(`SELECT source_task_id AS id,source_status AS sourceStatus,goal,card_id AS cardId,source_created_at AS createdAt,reason,source_evidence_json AS sourceEvidenceJson,source_binding_id AS sourceBindingId,source_manifest_digest AS sourceManifestDigest,imported_at AS importedAt
      FROM workbench_archive_recovery_pending_tasks WHERE recovered_into_binding_id=? ORDER BY imported_at DESC`).all(recoveredIntoBindingId).map(({ sourceEvidenceJson, ...item }) => {
        const stored = readStoredRecoveryEvidence(sourceEvidenceJson);
        const task = { ...item, sourceEvidence: stored.sourceEvidence };
        const evidenceDigest = recoveryEvidenceDigest(task);
        const localReviewCurrent = [stored.localReview?.reviewDecision, stored.localReview?.ownerDecision]
          .some(decision => decision?.evidenceDigest === evidenceDigest);
        return { ...task, evidenceDigest,
          localReview: localReviewCurrent ? stored.localReview : null, importedHistory: stored.importedHistory };
      });
    return {
      tasks,
      conflicts: db.prepare(`SELECT type,record_id AS id,updated_at AS updatedAt,reason,conflict_id AS conflictId,
        source_manifest_digest AS sourceManifestDigest FROM workbench_archive_recovery_conflicts
        WHERE binding_id=? ORDER BY imported_at DESC,conflict_id`).all(recoveredIntoBindingId),
      agentInstructions: db.prepare(`SELECT agent_id AS agentId,source_agent_name AS sourceAgentName,source_version_id AS sourceVersionId,source_version_number AS sourceVersionNumber,instructions_digest AS instructionsDigest,instructions,source_created_at AS createdAt,source_binding_id AS sourceBindingId,source_manifest_digest AS sourceManifestDigest,imported_at AS importedAt
        FROM workbench_archive_recovery_pending_agent_instructions WHERE recovered_into_binding_id=? ORDER BY imported_at DESC`).all(recoveredIntoBindingId),
    };
  }

  async readRecoveryTaskEvidence(recoveredIntoBindingId, { taskId, sourceBindingId, sourceManifestDigest } = {}) {
    if (typeof taskId !== 'string' || !taskId || taskId.length > 150) throw new Error('recovery-task-id-invalid');
    const hasSourceTuple = sourceBindingId !== undefined || sourceManifestDigest !== undefined;
    if (hasSourceTuple && (typeof sourceBindingId !== 'string' || !sourceBindingId || !DIGEST.test(sourceManifestDigest ?? ''))) {
      throw new Error('recovery-task-id-invalid');
    }
    const matches = this.listRecoveryEvidence(recoveredIntoBindingId).tasks.filter(task => task.id === taskId
      && (!hasSourceTuple || task.sourceBindingId === sourceBindingId && task.sourceManifestDigest === sourceManifestDigest));
    if (matches.length > 1) throw new Error('recovery-task-evidence-ambiguous');
    const item = matches[0] ?? null;
    if (!item) return null;
    const references = recoveryEvidenceReferences(item.sourceEvidence);
    const referenceChecks = await Promise.all(references.map(async reference => {
      if (reference.status !== 'verified' || !DIGEST.test(reference.digest ?? '')) return { ...reference, verified: false };
      try {
        if (typeof this.archiveWorkspace?.verifyArchiveRecoveryFileDigest === 'function') {
          const digest = await this.archiveWorkspace.verifyArchiveRecoveryFileDigest(reference.path, recoveredIntoBindingId);
          return { ...reference, verified: digest === reference.digest };
        }
        if (!reference.path.toLowerCase().endsWith('.md') || typeof this.archiveWorkspace?.readArchiveDocument !== 'function') {
          return { ...reference, verified: false };
        }
        const document = await this.archiveWorkspace.readArchiveDocument(reference.path, null, recoveredIntoBindingId);
        return { ...reference, verified: typeof document?.text === 'string' && sha256(document.text) === reference.digest };
      } catch { return { ...reference, verified: false }; }
    }));
    const continuationBlockers = recoveryContinuationBlockers(item, referenceChecks);
    if (isUnstartedRecovery(item.sourceStatus, item.sourceEvidence)
      && this.store.getCard?.(item.cardId)?.responsibleAgentId !== item.sourceEvidence.sourceState.agentId) {
      continuationBlockers.push('本机项目的当前负责人与来源交办不一致');
    }
    return { ...item, referenceChecks, evidenceReady: taskEvidenceIsComplete(item, referenceChecks),
      continuationReady: continuationBlockers.length === 0, continuationBlockers, sourceOnly: true };
  }

  async prepareArchiveRecoveryTaskContinuation({ recoveredIntoBindingId, taskId, sourceBindingId, sourceManifestDigest,
    expectedEvidenceDigest, sourceStoppedConfirmed } = {}) {
    if (typeof sourceBindingId !== 'string' || !sourceBindingId.trim() || sourceBindingId.length > 120
      || !DIGEST.test(sourceManifestDigest ?? '') || !DIGEST.test(expectedEvidenceDigest ?? '')) {
      throw new Error('recovery-task-continuation-input-invalid');
    }
    if (sourceStoppedConfirmed !== true) {
      throw new Error('recovery-task-continuation-confirmation-required');
    }
    const current = await this.readRecoveryTaskEvidence(recoveredIntoBindingId, { taskId, sourceBindingId, sourceManifestDigest });
    if (!current || current.evidenceDigest !== expectedEvidenceDigest) throw new Error('recovery-task-evidence-changed');
    if (!current.continuationReady) throw new Error('recovery-task-continuation-evidence-incomplete');

    const existing = this.store.getHandoff?.(taskId);
    if (existing) {
      if (!sameArchiveRecoveryHandoff(existing, current, expectedEvidenceDigest)) throw new Error('recovery-task-local-conflict');
      return existing;
    }

    const card = this.store.getCard?.(current.cardId);
    if (!card) throw new Error('recovery-task-card-unavailable');
    this.store.requireActiveCard(current.cardId);
    const agentId = card.responsibleAgentId;
    if (typeof agentId !== 'string' || !agentId) throw new Error('recovery-task-card-owner-unavailable');
    this.store.requireEligibleAgent(agentId, card.projectName ?? null);
    if (typeof this.store.restoreArchiveHandoff !== 'function') throw new Error('recovery-task-continuation-unavailable');

    const handoff = this.store.restoreArchiveHandoff({ originalTaskId: taskId, cardId: current.cardId, agentId,
      goal: current.goal, sourceBindingId, sourceManifestDigest, evidenceDigest: expectedEvidenceDigest,
      createdAt: current.createdAt, checkpoint: recoveryContinuationCheckpoint(current),
      operatingVideo: current.sourceEvidence?.operatingVideo === true,
      unstarted: isUnstartedRecovery(current.sourceStatus, current.sourceEvidence) });
    if (!sameArchiveRecoveryHandoff(handoff, current, expectedEvidenceDigest)) throw new Error('recovery-task-local-conflict');
    return handoff;
  }

  async recordRecoveryTaskReview({ recoveredIntoBindingId, sourceBindingId, sourceManifestDigest, taskId,
    expectedEvidenceDigest, phase, decision, reason, confirmed } = {}) {
    if (!['review','owner'].includes(phase) || typeof reason !== 'string' || !reason.trim() || reason.length > 1000
      || confirmed !== true || !DIGEST.test(expectedEvidenceDigest ?? '')) throw new Error('recovery-task-review-confirmation-required');
    const current = await this.readRecoveryTaskEvidence(recoveredIntoBindingId, { taskId, sourceBindingId, sourceManifestDigest });
    if (!current || current.evidenceDigest !== expectedEvidenceDigest) throw new Error('recovery-task-evidence-changed');
    const sourceStage = recoverySourceStage(current);
    const expectedDecisions = phase === 'review' ? ['pass','return'] : ['accept','reject'];
    if (!expectedDecisions.includes(decision)) throw new Error('recovery-task-review-decision-invalid');
    const status = decision === 'pass' ? 'passed' : decision === 'return' ? 'returned' : decision === 'accept' ? 'accepted' : 'rejected';
    const priorDecision = phase === 'review' ? current.localReview?.reviewDecision : current.localReview?.ownerDecision;
    if (priorDecision?.evidenceDigest === expectedEvidenceDigest && priorDecision.status === status && priorDecision.reason === reason.trim()) return current;
    if (phase === 'review' && current.sourceEvidence.review.risk !== 'ordinary') throw new Error('recovery-task-review-risk-mismatch');
    if (phase === 'owner' && !(['important','irreversible','outside_scope'].includes(current.sourceEvidence.review.risk)
      && sourceStage === 'pending_user' || current.localReview?.reviewDecision?.status === 'passed')) {
      throw new Error('recovery-task-owner-risk-mismatch');
    }
    if (phase === 'review' && (sourceStage !== 'pending_review' || current.localReview?.reviewDecision)) throw new Error('recovery-task-review-stage-changed');
    if (phase === 'owner' && !(['pending_user'].includes(sourceStage)
      || sourceStage === 'pending_review' && current.localReview?.reviewDecision?.status === 'passed')) {
      throw new Error('recovery-task-owner-stage-required');
    }
    if (['pass','accept'].includes(decision) && !current.evidenceReady) throw new Error('recovery-task-evidence-incomplete');

    const { db } = this.store;
    this.store.transaction(() => {
      const row = db.prepare(`SELECT * FROM workbench_archive_recovery_pending_tasks WHERE recovered_into_binding_id=?
        AND source_binding_id=? AND source_manifest_digest=? AND source_task_id=?`).get(
        recoveredIntoBindingId, sourceBindingId, sourceManifestDigest, taskId);
      if (!row) throw new Error('recovery-task-evidence-not-found');
      const stored = readStoredRecoveryEvidence(row.source_evidence_json);
      const latest = { id: row.source_task_id, sourceBindingId: row.source_binding_id, sourceManifestDigest: row.source_manifest_digest,
        sourceStatus: row.source_status, goal: row.goal, cardId: row.card_id, createdAt: row.source_created_at,
        reason: row.reason, sourceEvidence: stored.sourceEvidence };
      if (recoveryEvidenceDigest(latest) !== expectedEvidenceDigest) throw new Error('recovery-task-evidence-changed');
      const existing = phase === 'review' ? stored.localReview?.reviewDecision : stored.localReview?.ownerDecision;
      if (existing?.evidenceDigest === expectedEvidenceDigest && existing.status === status && existing.reason === reason.trim()) return;
      if (existing) throw new Error('recovery-task-review-conflict');
      if (phase === 'owner' && sourceStage === 'pending_review' && stored.localReview?.reviewDecision?.status !== 'passed') {
        throw new Error('recovery-task-owner-stage-required');
      }
      const decisionRecord = { phase, status, evidenceDigest: expectedEvidenceDigest, decidedAt: new Date().toISOString(), reason: reason.trim() };
      const next = { sourceEvidence: stored.sourceEvidence,
        localReview: { reviewDecision: phase === 'review' ? decisionRecord : stored.localReview?.reviewDecision ?? null,
          ownerDecision: phase === 'owner' ? decisionRecord : stored.localReview?.ownerDecision ?? null },
        importedHistory: stored.importedHistory };
      db.prepare(`UPDATE workbench_archive_recovery_pending_tasks SET source_evidence_json=? WHERE recovered_into_binding_id=?
        AND source_binding_id=? AND source_manifest_digest=? AND source_task_id=?`)
        .run(json(next), recoveredIntoBindingId, sourceBindingId, sourceManifestDigest, taskId);
    });
    return this.readRecoveryTaskEvidence(recoveredIntoBindingId, { taskId, sourceBindingId, sourceManifestDigest });
  }
}

function safeSnapshot(value) {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    // Snapshot may carry detailed scope and source text; it is unnecessary to resume a completed task.
    return { purpose: typeof parsed.purpose === 'string' ? parsed.purpose : null };
  } catch { return {}; }
}

function validGitHubRelease(release) {
  return release?.project_name === ACTIVE_PROJECT_NAME && release.repository === RELEASE_REPOSITORY
    && Number.isSafeInteger(release.release_id) && release.release_id > 0
    && release.tag === GITHUB_UPGRADE_TAG && release.baseline_tag === GITHUB_UPGRADE_BASELINE
    && release.url === `https://github.com/${RELEASE_REPOSITORY}/releases/tag/${GITHUB_UPGRADE_TAG}`
    && timestampIsValid(release.published_at) && timestampIsValid(release.observed_at);
}

function githubSourceReceipts(receipts = []) {
  if (!Array.isArray(receipts)) throw new Error('recovery-github-source-receipts-invalid');
  const entries = new Map();
  for (const entry of receipts) {
    if (!timestampIsValid(entry?.updatedAt) || !['pending','accepted','returned'].includes(entry.status)
      || (entry.status === 'pending' ? entry.decidedAt !== null : !timestampIsValid(entry.decidedAt))
      || (entry.reason !== null && (typeof entry.reason !== 'string' || entry.reason.length > 500))
      || (entry.checkHistoryIncomplete !== undefined && entry.checkHistoryIncomplete !== true)
      || !Array.isArray(entry.checks) || entry.checks.length > 100
      || (!entry.checks.length && entry.status === 'pending' && !entry.checkHistoryIncomplete)) {
      throw new Error('recovery-github-source-receipts-invalid');
    }
    const checks = entry.checks.map((check) => {
      const fixed = GITHUB_UPGRADE_CHECKLIST.find(({ id }) => id === check?.id);
      if (!fixed || check.title !== fixed.title || !['passed','failed'].includes(check.result) || !timestampIsValid(check.recordedAt)) {
        throw new Error('recovery-github-source-receipts-invalid');
      }
      return rowValue(check, ['id','title','result','recordedAt']);
    });
    const receipt = { ...rowValue(entry, ['updatedAt','status','decidedAt','reason']), checks,
      ...(entry.checkHistoryIncomplete && { checkHistoryIncomplete: true }) };
    if (hasCredentialSignal(receipt) || new Set(checks.map(check => check.id)).size !== checks.length) {
      throw new Error('recovery-github-source-receipts-invalid');
    }
    entries.set(json(receipt), receipt);
  }
  return [...entries.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function validGithubUpgrade(value) {
  const handoff = value?.handoff; const release = value?.release; const upgrade = value?.upgrade;
  if (!handoff || !release || !upgrade || !['id','requestId','requestSignature','goal','agentId','createdAt','completedAt'].every((key) => typeof handoff[key] === 'string' && handoff[key])
    || (handoff.cardId !== null && typeof handoff.cardId !== 'string') || !Number.isFinite(Date.parse(handoff.completedAt))) return false;
  if (!validGitHubRelease(release)) return false;
  if (upgrade.handoff_id !== handoff.id || upgrade.project_name !== release.project_name || upgrade.repository !== release.repository
    || upgrade.change_id !== release.release_id || ![0,1].includes(upgrade.is_primary) || !Number.isSafeInteger(upgrade.checks_version) || upgrade.checks_version < 0
    || (upgrade.checkHistoryIncomplete !== undefined && upgrade.checkHistoryIncomplete !== true)
    || !Array.isArray(upgrade.checklist) || !upgrade.checklist.length || upgrade.checklist.length > 100
    || !upgrade.results || typeof upgrade.results !== 'object' || Array.isArray(upgrade.results)
    || ![null,'accepted','returned'].includes(upgrade.decision)
    || (upgrade.decision !== null && (typeof upgrade.decided_at !== 'string' || !Number.isFinite(Date.parse(upgrade.decided_at))))
    || (upgrade.decision_reason !== null && typeof upgrade.decision_reason !== 'string')) return false;
  const checkIds = new Set();
  for (const item of upgrade.checklist) {
    if (!item || !['id','title','action','expected','basis'].every((key) => typeof item[key] === 'string' && item[key]) || checkIds.has(item.id)) return false;
    checkIds.add(item.id);
  }
  for (const [id, result] of Object.entries(upgrade.results)) {
    if (!checkIds.has(id) || !result || !['passed','failed'].includes(result.result) || !Number.isFinite(Date.parse(result.recordedAt))) return false;
  }
  return true;
}

export const WORKBENCH_RECOVERY_SCOPES = Object.freeze(Object.keys(SCOPE_TYPES));
