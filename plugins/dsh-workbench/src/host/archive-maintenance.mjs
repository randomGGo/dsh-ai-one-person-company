import { createHash, randomUUID } from 'node:crypto';
import { normalizeRelPath, LISTED_ONLY_TOP_DIRS } from '../../../../src/main/archive/guard.ts';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../shared/default-organization.mjs';
import { createArchiveRoutineWriterPolicyService, routineSectionOutsideDigest } from './archive-routine-writer.mjs';
import { cooperativeArchiveScopeDigest } from './cooperative-archive-writer.mjs';
import { archiveChangePreview } from './archive-change-preview.mjs';

const MAX_DOCUMENT_BYTES = 512 * 1024;
const MAX_ID_LENGTH = 120;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const WRITE_SCOPE_VERSION = 1;

const schemaSql = `CREATE TABLE IF NOT EXISTS preview_archive_maintenance_proposals (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  checkpoint_version INTEGER,
  maintenance_handoff_id TEXT NOT NULL,
  archive_binding_id TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  baseline_digest TEXT NOT NULL,
  proposal_digest TEXT NOT NULL,
  proposal_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('proposed','writing','written','write_uncertain','stale')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT`;

const proposalSummarySql = `SELECT id,source_kind AS sourceKind,source_id AS sourceId,source_digest AS sourceDigest,
  checkpoint_version AS checkpointVersion,maintenance_handoff_id AS maintenanceHandoffId,archive_binding_id AS archiveBindingId,
  relative_path AS relativePath,baseline_digest AS baselineDigest,proposal_digest AS proposalDigest,status,
  created_at AS createdAt,updated_at AS updatedAt FROM preview_archive_maintenance_proposals`;

const reviewSchemaSql = `CREATE TABLE IF NOT EXISTS preview_archive_maintenance_reviews (
  proposal_id TEXT NOT NULL,
  review_type TEXT NOT NULL CHECK (review_type IN ('owner','independent_agent')),
  decision TEXT NOT NULL CHECK (decision IN ('approved','rework','rejected')),
  reviewer_agent_id TEXT,
  review_handoff_id TEXT,
  review_digest TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, review_type)
) STRICT`;
const assignmentSchemaSql = `CREATE TABLE IF NOT EXISTS preview_archive_maintenance_review_assignments (
  proposal_id TEXT PRIMARY KEY,
  review_handoff_id TEXT NOT NULL UNIQUE,
  reviewer_agent_id TEXT NOT NULL,
  proposal_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('assigned','submitted','interrupted')),
  assigned_at TEXT NOT NULL
) STRICT`;
const reviewPacketReadSchemaSql = `CREATE TABLE IF NOT EXISTS preview_archive_maintenance_review_packet_reads (
  proposal_id TEXT NOT NULL,
  review_handoff_id TEXT NOT NULL,
  reviewer_agent_id TEXT NOT NULL,
  reviewer_session_id TEXT NOT NULL,
  proposal_digest TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  baseline_digest TEXT NOT NULL,
  current_digest TEXT NOT NULL,
  packet_digest TEXT NOT NULL,
  read_at TEXT NOT NULL,
  PRIMARY KEY(proposal_id,review_handoff_id)
) STRICT`;
const writeGrantSchemaSql = `CREATE TABLE IF NOT EXISTS preview_archive_maintenance_write_grants (
  proposal_id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL UNIQUE,
  scope_version INTEGER NOT NULL,
  assurance TEXT NOT NULL CHECK (assurance='cooperative'),
  scope_digest TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  root_dev TEXT NOT NULL,
  root_ino TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  baseline_digest TEXT NOT NULL,
  proposal_digest TEXT NOT NULL,
  target_dev TEXT NOT NULL,
  target_ino TEXT NOT NULL,
  metadata_digest TEXT NOT NULL,
  authorization_ref TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT`;

function digest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function requiredId(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_ID_LENGTH) throw new Error(`archive-maintenance-${field}-invalid`);
  return value;
}

function exactMarkdownPath(value) {
  if (typeof value !== 'string' || !value || value.length > 500 || value.includes('\\')) throw new Error('archive-maintenance-path-invalid');
  let normalized;
  try { normalized = normalizeRelPath(value); } catch { throw new Error('archive-maintenance-path-invalid'); }
  if (normalized !== value || !/\.md$/i.test(normalized) || LISTED_ONLY_TOP_DIRS.has(normalized.split('/')[0])) throw new Error('archive-maintenance-path-denied');
  return normalized;
}

function proposalText(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > MAX_DOCUMENT_BYTES || /\u0000/.test(value)) {
    throw new Error('archive-maintenance-proposal-invalid');
  }
  return value;
}

function parseReviewEnvelope(result) {
  if (!result || typeof result.summary !== 'string' || Buffer.byteLength(result.summary, 'utf8') > 2000) return null;
  try {
    const parsed = JSON.parse(result.summary);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || Object.keys(parsed).some((key) => !['proposalId', 'proposalDigest', 'decision', 'notes', 'scopeVersion', 'assurance', 'scopeDigest'].includes(key))
      || !validReviewId(parsed.proposalId) || !HASH_PATTERN.test(parsed.proposalDigest ?? '')
      || !['approved', 'rework', 'rejected'].includes(parsed.decision)
      || typeof parsed.notes !== 'string' || parsed.notes.length > 1000
      || (parsed.scopeVersion !== undefined && parsed.scopeVersion !== WRITE_SCOPE_VERSION)
      || (parsed.assurance !== undefined && !['strong', 'cooperative'].includes(parsed.assurance))
      || (parsed.scopeDigest !== undefined && !HASH_PATTERN.test(parsed.scopeDigest))) return null;
    return parsed;
  } catch { return null; }
}

function validReviewId(value) { return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_ID_LENGTH; }

function requireBoundLocation(archiveWorkspace) {
  return archiveWorkspace.getArchiveLocation().then((location) => {
    if (!location?.identityValid || typeof location.bindingId !== 'string' || !location.bindingId) throw new Error('archive-maintenance-binding-unavailable');
    return location;
  });
}

function isAcceptedHandoffReview(review, handoffId) {
  return review?.handoffId === handoffId && review.status === 'accepted' && review.resultBinding !== 'stale';
}

function acceptedHandoffReview(store, handoffId) {
  return store.listReviewRequests?.({ handoffIds: [handoffId] })
    .find((item) => isAcceptedHandoffReview(item, handoffId));
}

function acceptedHandoffSource(handoff, review) {
  if (handoff.execution.status !== 'completed' || !isAcceptedHandoffReview(review, handoff.id)) return null;
  return { kind: 'handoff', id: handoff.id, digest: review.resultDigest, projectName: handoff.snapshot.card.projectName,
    cardId: handoff.cardId, authorAgentId: handoff.agentId ?? null };
}

function sourceHandoff(store, id) {
  const handoff = store.getHandoff(id);
  if (!handoff || handoff.execution.status !== 'completed') return null;
  return acceptedHandoffSource(handoff, acceptedHandoffReview(store, id));
}

function acceptedSource({ store, getAcceptedWorkflow }, sourceId) {
  const handoff = sourceHandoff(store, sourceId);
  if (handoff) return handoff;
  return acceptedWorkflowSource(getAcceptedWorkflow, sourceId);
}

function acceptedWorkflowSource(getAcceptedWorkflow, sourceId) {
  if (typeof getAcceptedWorkflow !== 'function') return null;
  const workflow = getAcceptedWorkflow(sourceId);
  if (!workflow || workflow.id !== sourceId || !['complete', 'archived'].includes(workflow.status)
    || workflow.allStepsAccepted !== true || typeof workflow.resultDigest !== 'string'
    || !HASH_PATTERN.test(workflow.resultDigest)
    || (workflow.projectName !== null && typeof workflow.projectName !== 'string')) return null;
  return { kind: 'goal_workflow', id: workflow.id, digest: workflow.resultDigest, projectName: workflow.projectName, cardId: workflow.cardId ?? null, authorAgentId: workflow.authorAgentId ?? workflow.producerAgentId ?? null };
}

function requireSameProject(source, maintenance) {
  const card = maintenance.snapshot?.card;
  if (!card || card.projectName !== source.projectName) throw new Error('archive-maintenance-project-mismatch');
  if (source.cardId && source.cardId === maintenance.cardId) return;
  if (source.projectName == null) throw new Error('archive-maintenance-project-mismatch');
}

function requireMaintenanceHandoff(store, id) {
  const handoff = store.getHandoff(id);
  if (!handoff || handoff.agentId !== DEFAULT_ARCHIVE_AGENT_ID || handoff.snapshot?.temporaryAssignment || !['pending', 'queued', 'queued_paused', 'running'].includes(handoff.execution.status)) {
    throw new Error('archive-maintenance-handoff-not-live');
  }
  return handoff;
}

function requireMaintenanceProvenance(store, id, relativePath, bindingId) {
  const handoff = store.getHandoff(id);
  if (!handoff || handoff.snapshot?.temporaryAssignment || handoff.agentId !== DEFAULT_ARCHIVE_AGENT_ID
    || !['pending', 'queued', 'queued_paused', 'running', 'completed'].includes(handoff.execution?.status)
    || handoff.snapshot?.card?.projectName == null) {
    throw new Error('archive-maintenance-handoff-provenance-invalid');
  }
  const enabled = store.listAgents?.().some((agent) => agent.id === DEFAULT_ARCHIVE_AGENT_ID && agent.status === 'enabled');
  const card = store.db.prepare('SELECT project_name AS projectName,deleted_at AS deletedAt FROM workbench_cards WHERE id=?').get(handoff.cardId);
  const link = store.db.prepare('SELECT 1 FROM archive_workspace_card_links WHERE card_id=? AND rel_path=?').get(handoff.cardId, relativePath);
  const profile = store.db.prepare('SELECT config_json FROM workbench_agent_profiles WHERE agent_id=?').get(DEFAULT_ARCHIVE_AGENT_ID);
  let config;
  try { config = JSON.parse(profile?.config_json ?? 'null'); } catch { config = null; }
  const grants = Array.isArray(config?.archiveGrants) ? config.archiveGrants : [];
  const granted = grants.some((grant) => {
    if (grant?.archiveBindingId !== bindingId || !Array.isArray(grant.operations) || !grant.operations.includes('read') || typeof grant.path !== 'string') return false;
    try {
      const prefix = normalizeRelPath(grant.path);
      return relativePath === prefix || relativePath.startsWith(`${prefix}/`);
    } catch { return false; }
  });
  if (!enabled || !card || card.deletedAt !== null || card.projectName !== handoff.snapshot.card.projectName || !link || !granted) throw new Error('archive-maintenance-persisted-read-grant-required');
  return handoff;
}

function requireReadResult(result, relativePath, bindingId) {
  if (!result || result.relativePath !== relativePath || result.bindingId !== bindingId
    || result.truncated === true || typeof result.text !== 'string' || Buffer.byteLength(result.text, 'utf8') > MAX_DOCUMENT_BYTES) {
    throw new Error('archive-maintenance-read-not-authorized-or-incomplete');
  }
  return result.text;
}

export function createArchiveMaintenanceService({ store, archiveWorkspace, getAcceptedWorkflow = null, getCheckpointArchiveSource = null,
  writeGuarded = null, writeCooperative = null, resolveReviewActor = null, authorizeRoutinePolicyOwner = null,
  authorizeRoutinePolicyUse = null, resolveBaselineReceipt = null } = {}) {
  if (!store?.db || typeof store.db.exec !== 'function' || typeof store.db.prepare !== 'function'
    || typeof archiveWorkspace?.getArchiveLocation !== 'function' || typeof archiveWorkspace?.readArchiveDocument !== 'function') {
    throw new Error('archive-maintenance-dependencies-invalid');
  }
  if (writeGuarded !== null && typeof writeGuarded !== 'function') throw new Error('archive-maintenance-writer-invalid');
  if (writeCooperative !== null && typeof writeCooperative !== 'function') throw new Error('archive-maintenance-cooperative-writer-invalid');
  if (resolveReviewActor !== null && typeof resolveReviewActor !== 'function') throw new Error('archive-maintenance-review-actor-invalid');
  if (authorizeRoutinePolicyOwner !== null && typeof authorizeRoutinePolicyOwner !== 'function') throw new Error('archive-routine-owner-authorizer-invalid');
  if (authorizeRoutinePolicyUse !== null && typeof authorizeRoutinePolicyUse !== 'function') throw new Error('archive-routine-use-authorizer-invalid');
  store.db.exec(schemaSql);
  const proposalColumns = new Set(store.db.prepare('PRAGMA table_info(preview_archive_maintenance_proposals)').all().map((column) => column.name));
  if (!proposalColumns.has('checkpoint_version')) store.db.exec('ALTER TABLE preview_archive_maintenance_proposals ADD COLUMN checkpoint_version INTEGER');
  for (const column of ['baseline_receipt_id', 'change_preview_json', 'write_evidence_json']) {
    if (!proposalColumns.has(column)) store.db.exec(`ALTER TABLE preview_archive_maintenance_proposals ADD COLUMN ${column} TEXT`);
  }
  store.db.exec(reviewSchemaSql);
  store.db.exec(assignmentSchemaSql);
  store.db.exec(reviewPacketReadSchemaSql);
  store.db.exec(writeGrantSchemaSql);
  const grantColumns = new Set(store.db.prepare('PRAGMA table_info(preview_archive_maintenance_write_grants)').all().map((column) => column.name));
  if (!grantColumns.has('authorization_ref')) store.db.exec("ALTER TABLE preview_archive_maintenance_write_grants ADD COLUMN authorization_ref TEXT NOT NULL DEFAULT ''");
  const routinePolicies = createArchiveRoutineWriterPolicyService({ store });
  store.db.prepare("UPDATE preview_archive_maintenance_proposals SET status='write_uncertain',updated_at=? WHERE status='writing'")
    .run(new Date().toISOString());

  function recordWriteEvidence(row, previousStatus, status, evidence) {
    const checkedAt = new Date().toISOString();
    const result = store.db.prepare(`UPDATE preview_archive_maintenance_proposals SET status=?,updated_at=?,write_evidence_json=?
      WHERE id=? AND status=? AND baseline_digest=? AND proposal_digest=?`)
      .run(status, checkedAt, JSON.stringify({ ...evidence, checkedAt }), row.id, previousStatus, row.baseline_digest, row.proposal_digest);
    return Number(result.changes) === 1;
  }

  async function readCurrent(maintenanceHandoffId, relativePath, bindingId) {
    const before = await requireBoundLocation(archiveWorkspace);
    if (before.bindingId !== bindingId) throw new Error('archive-maintenance-binding-changed');
    requireMaintenanceProvenance(store, maintenanceHandoffId, relativePath, bindingId);
    if (typeof archiveWorkspace.readArchiveDocument !== 'function') throw new Error('archive-maintenance-persisted-reader-unavailable');
    const result = { ...(await archiveWorkspace.readArchiveDocument(relativePath, null, bindingId)), bindingId };
    const after = await requireBoundLocation(archiveWorkspace);
    if (after.bindingId !== bindingId) throw new Error('archive-maintenance-binding-changed');
    return requireReadResult(result, relativePath, bindingId);
  }

  function getWriteGrant(proposalId) {
    const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_write_grants WHERE proposal_id=?').get(proposalId);
    return row ? { proposalId: row.proposal_id, transactionId: row.transaction_id, scopeVersion: row.scope_version,
      assurance: row.assurance, scopeDigest: row.scope_digest, bindingId: row.binding_id,
      rootDev: row.root_dev, rootIno: row.root_ino, relativePath: row.relative_path,
      baselineDigest: row.baseline_digest, proposalDigest: row.proposal_digest,
      targetDev: row.target_dev, targetIno: row.target_ino, metadataDigest: row.metadata_digest,
      authorizationRef: row.authorization_ref, createdAt: row.created_at } : null;
  }

  function requireCooperativeGrant(row) {
    const grant = getWriteGrant(row.id);
  if (!grant || grant.scopeVersion !== WRITE_SCOPE_VERSION || grant.assurance !== 'cooperative'
      || grant.bindingId !== row.archive_binding_id || grant.relativePath !== row.relative_path
      || grant.baselineDigest !== row.baseline_digest || grant.proposalDigest !== row.proposal_digest
      || !grant.transactionId || !grant.authorizationRef || !HASH_PATTERN.test(grant.scopeDigest) || !HASH_PATTERN.test(grant.metadataDigest)) {
      throw new Error('archive-maintenance-cooperative-grant-required');
    }
    const scope = { proposalId: row.id, transactionId: grant.transactionId, bindingId: row.archive_binding_id,
      rootDev: grant.rootDev, rootIno: grant.rootIno, relativePath: row.relative_path,
      expectedDigest: row.baseline_digest, proposalDigest: row.proposal_digest };
    if (cooperativeArchiveScopeDigest(scope, grant) !== grant.scopeDigest) throw new Error('archive-maintenance-cooperative-grant-invalid');
    return grant;
  }

  function writerFor(row, assurance) {
    if (assurance === 'cooperative') {
      const grant = requireCooperativeGrant(row);
      if (!writeCooperative) throw new Error('archive-maintenance-cooperative-writer-unavailable');
      return { writer: writeCooperative, grant, assurance };
    }
    if (assurance === 'strong' || assurance === undefined) {
      if (!writeGuarded) throw new Error('archive-maintenance-writer-unavailable');
      return { writer: writeGuarded, grant: null, assurance: 'strong' };
    }
    throw new Error('archive-maintenance-assurance-invalid');
  }

  function requireSameGrant(row, selected) {
    if (selected.assurance === 'cooperative'
      && getWriteGrant(row.id)?.scopeDigest !== selected.grant.scopeDigest) throw new Error('archive-maintenance-write-grant-stale');
  }

  function sourceFor(kind, sourceId, checkpointVersion = null, expectedDigest = null) {
    if (kind === 'checkpoint') {
      if (typeof getCheckpointArchiveSource !== 'function' || !Number.isInteger(checkpointVersion)) return null;
      const source = getCheckpointArchiveSource(sourceId, checkpointVersion);
      if (!source || source.kind !== 'checkpoint' || source.id !== sourceId || source.checkpointVersion !== checkpointVersion
        || !HASH_PATTERN.test(source.summaryDigest ?? '') || (expectedDigest && source.summaryDigest !== expectedDigest)) return null;
      return { kind, id: sourceId, digest: source.summaryDigest, checkpointVersion, projectName: source.projectName, cardId: source.cardId ?? null, authorAgentId: source.authorAgentId ?? null };
    }
    const source = acceptedSource({ store, getAcceptedWorkflow }, sourceId);
    if (!source || (kind && source.kind !== kind)) return null;
    return source;
  }

  function verifySource(sourceId, storedKind, storedDigest, maintenanceHandoffId, checkpointVersion = null) {
    const source = sourceFor(storedKind, sourceId, checkpointVersion, storedDigest);
    if (!source || source.digest !== storedDigest) throw new Error('archive-maintenance-source-not-currently-accepted');
    const maintenance = store.getHandoff(maintenanceHandoffId);
    if (!maintenance || maintenance.snapshot?.temporaryAssignment || !['pending', 'queued', 'queued_paused', 'running', 'completed'].includes(maintenance.execution?.status)) {
      throw new Error('archive-maintenance-handoff-provenance-invalid');
    }
    requireSameProject(source, maintenance);
    return source;
  }

  async function applyGuardedProposal(row, routineAttemptId = null, routineScope = null, requestedAssurance = undefined) {
    const assurance = requestedAssurance ?? routineScope?.assurance ?? (getWriteGrant(row.id) ? 'cooperative' : 'strong');
    const selected = writerFor(row, assurance);
    const writer = selected.writer;
    let currentText;
    try {
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      currentText = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      const currentDigest = digest(currentText);
      if (currentDigest !== row.baseline_digest) {
        recordWriteEvidence(row, 'proposed', 'stale', { kind: 'baseline-conflict', readbackDigest: currentDigest });
        throw new Error('archive-maintenance-source-changed');
      }
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      if ((await requireBoundLocation(archiveWorkspace)).bindingId !== row.archive_binding_id) throw new Error('archive-maintenance-binding-changed');
      requireSameGrant(row, selected);
      if (!routineAttemptId) {
        requireApprovedOwnerReview(row, assurance);
        requireRoutineIndependentReview(row, null, assurance);
      }
    } catch (error) {
      if (routineAttemptId) routinePolicies.finish({ attemptId: routineAttemptId, status: 'blocked' });
      throw error;
    }
    const claimed = store.db.prepare("UPDATE preview_archive_maintenance_proposals SET status='writing',updated_at=? WHERE id=? AND status='proposed' AND baseline_digest=? AND proposal_digest=?")
      .run(new Date().toISOString(), row.id, row.baseline_digest, row.proposal_digest);
    if (Number(claimed.changes) !== 1) {
      if (routineAttemptId) routinePolicies.finish({ attemptId: routineAttemptId, status: 'blocked' });
      throw new Error('archive-maintenance-proposal-stale');
    }
    try {
      if (routineAttemptId) {
        const latestSource = verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
        routinePolicies.validateReserved({ attemptId: routineAttemptId, proposalId: row.id, proposalDigest: row.proposal_digest,
          sourceKind: row.source_kind, sourceId: row.source_id, sourceDigest: row.source_digest,
          checkpointVersion: row.checkpoint_version ?? null, baselineDigest: row.baseline_digest,
          projectName: latestSource.projectName, bindingId: row.archive_binding_id,
          relativePath: row.relative_path, sectionId: routineScope?.sectionId,
          scopeVersion: selected.grant?.scopeVersion ?? null, assurance, scopeDigest: selected.grant?.scopeDigest ?? null });
        authorizeRoutineUse({ action: 'apply', proposalId: row.id, proposalDigest: row.proposal_digest,
          policyId: routineScope?.policyId, authorizationRef: routineScope?.authorizationRef,
          projectName: latestSource.projectName, bindingId: row.archive_binding_id,
          relativePath: row.relative_path, sectionId: routineScope?.sectionId,
          sourceId: row.source_id, sourceDigest: row.source_digest, attemptId: routineAttemptId });
        requireRoutineOwnerApprovalIfPresent(row, assurance);
      } else {
        requireApprovedOwnerReview(row, assurance);
      }
      requireRoutineIndependentReview(row, null, assurance);
      requireSameGrant(row, selected);
    } catch (error) {
      store.db.prepare("UPDATE preview_archive_maintenance_proposals SET status='proposed',updated_at=? WHERE id=? AND status='writing'")
        .run(new Date().toISOString(), row.id);
      if (routineAttemptId) {
        routinePolicies.finish({ attemptId: routineAttemptId, status: 'blocked' });
      }
      throw error;
    }
    try {
      const writeInput = {
        proposalId: row.id,
        bindingId: row.archive_binding_id,
        relativePath: row.relative_path,
        expectedDigest: row.baseline_digest,
        proposalDigest: row.proposal_digest,
        content: row.proposal_text,
      };
      if (assurance === 'cooperative') Object.assign(writeInput, selected.grant, { expectedDigest: row.baseline_digest,
        content: row.proposal_text, proposalId: row.id, proposalDigest: row.proposal_digest });
      requireSameGrant(row, selected);
      const written = await writer(writeInput);
      if (!written || written.bindingId !== row.archive_binding_id || written.relativePath !== row.relative_path
        || written.baselineDigest !== row.baseline_digest || written.proposalDigest !== row.proposal_digest) throw new Error('archive-maintenance-writer-receipt-invalid');
      if (assurance === 'cooperative' && (written.scopeVersion !== WRITE_SCOPE_VERSION || written.assurance !== 'cooperative'
        || written.scopeDigest !== selected.grant.scopeDigest || written.originalTargetDev !== selected.grant.targetDev
        || written.originalTargetIno !== selected.grant.targetIno || written.metadataDigest !== selected.grant.metadataDigest)) {
        throw new Error('archive-maintenance-cooperative-receipt-invalid');
      }
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const readback = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      const readbackDigest = digest(readback);
      if (readbackDigest !== row.proposal_digest) throw new Error('archive-maintenance-readback-mismatch');
      if (!recordWriteEvidence(row, 'writing', 'written', { kind: 'verified-write', assurance, readbackDigest })) {
        throw new Error('archive-maintenance-proposal-stale');
      }
      if (routineAttemptId) routinePolicies.finish({ attemptId: routineAttemptId, status: 'written', readbackDigest });
      return store.db.prepare('SELECT id FROM preview_archive_maintenance_proposals WHERE id=?').get(row.id);
    } catch (error) {
      const failure = error?.message === 'archive-maintenance-readback-mismatch' ? 'readback-mismatch'
        : ['archive-maintenance-writer-receipt-invalid', 'archive-maintenance-cooperative-receipt-invalid'].includes(error?.message)
          ? 'writer-receipt-invalid' : 'unconfirmed';
      recordWriteEvidence(row, 'writing', 'write_uncertain', { kind: 'write-uncertain', assurance, failure });
      if (routineAttemptId) {
        try { routinePolicies.finish({ attemptId: routineAttemptId, status: 'write_uncertain' }); } catch { /* keep unknown attempt consumed */ }
      }
      throw error;
    }
  }

  function authorizeRoutineOwner(action, details) {
    if (typeof authorizeRoutinePolicyOwner !== 'function') throw new Error('archive-routine-owner-authorization-unavailable');
    const grant = authorizeRoutinePolicyOwner({ action, ...details });
    if (!grant || grant.authorized !== true || typeof grant.authorizationRef !== 'string'
      || !grant.authorizationRef.trim() || grant.authorizationRef.length > 200) throw new Error('archive-routine-owner-authorization-required');
    return grant.authorizationRef;
  }

  function authorizeRoutineUse(details) {
    if (typeof authorizeRoutinePolicyUse !== 'function'
      || authorizeRoutinePolicyUse(details) !== true) throw new Error('archive-routine-use-authorization-required');
  }

  function validateRoutinePolicyProof(policy) {
    const proof = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(policy.proofProposalId);
    const maintenance = proof ? store.getHandoff(proof.maintenance_handoff_id) : null;
    if (!proof || proof.status !== 'written' || proof.proposal_digest !== policy.proofProposalDigest
      || proof.archive_binding_id !== policy.bindingId || proof.relative_path !== policy.relativePath
      || maintenance?.snapshot?.card?.projectName !== policy.projectName) throw new Error('archive-routine-written-proof-required');
    if ((policy.assurance ?? 'strong') === 'cooperative') {
      const grant = getWriteGrant(proof.id);
      if (!grant || policy.scopeVersion !== grant.scopeVersion || policy.proofScopeDigest !== grant.scopeDigest) {
        throw new Error('archive-routine-cooperative-proof-required');
      }
    } else if (getWriteGrant(proof.id)) throw new Error('archive-routine-assurance-mismatch');
    return proof;
  }

  function requireRoutineProofReviews(row) {
    const reviews = store.db.prepare('SELECT review_type AS reviewType,decision,reviewer_agent_id AS reviewerAgentId,review_handoff_id AS reviewHandoffId,review_digest AS reviewDigest,evidence_json AS evidence FROM preview_archive_maintenance_reviews WHERE proposal_id=?')
      .all(row.id).map((item) => ({ ...item, evidence: JSON.parse(item.evidence) }));
    const owner = reviews.find((item) => item.reviewType === 'owner');
    const independent = requireRoutineIndependentReview(row, reviews);
    const assignment = store.db.prepare('SELECT * FROM preview_archive_maintenance_review_assignments WHERE proposal_id=?').get(row.id);
    const read = store.db.prepare('SELECT * FROM preview_archive_maintenance_review_packet_reads WHERE proposal_id=? AND review_handoff_id=?')
      .get(row.id, independent?.reviewHandoffId ?? '');
    const reviewHandoff = independent?.reviewHandoffId ? store.getHandoff(independent.reviewHandoffId) : null;
    const reviewRequest = independent?.reviewHandoffId ? acceptedHandoffReview(store, independent.reviewHandoffId) : null;
    const envelope = parseReviewEnvelope(reviewHandoff?.execution?.result);
    const source = sourceFor(row.source_kind, row.source_id, row.checkpoint_version ?? null, row.source_digest);
    const maintenance = store.getHandoff(row.maintenance_handoff_id);
    if (owner?.decision !== 'approved' || owner.reviewDigest !== row.proposal_digest || owner.evidence?.kind !== 'owner_manual_review'
      || !assignment || assignment.status !== 'submitted' || assignment.review_handoff_id !== independent.reviewHandoffId
      || assignment.proposal_digest !== row.proposal_digest || !read || read.proposal_digest !== row.proposal_digest
      || read.source_digest !== row.source_digest || read.baseline_digest !== row.baseline_digest
      || !reviewRequest || reviewRequest.resultDigest !== independent.reviewDigest || !reviewHandoff || envelope?.proposalId !== row.id
      || envelope.proposalDigest !== row.proposal_digest || envelope.decision !== 'approved') {
      throw new Error('archive-routine-written-proof-required');
    }
    const grant = getWriteGrant(row.id);
    if (grant && (owner.evidence.assurance !== 'cooperative' || owner.evidence.scopeVersion !== grant.scopeVersion
      || owner.evidence.scopeDigest !== grant.scopeDigest)) throw new Error('archive-routine-cooperative-proof-required');
    return { owner, independent };
  }

  function requireRoutineIndependentReview(row, existingReviews = null, assurance = undefined) {
    assurance ??= getWriteGrant(row.id) ? 'cooperative' : 'strong';
    const grant = assurance === 'cooperative' ? requireCooperativeGrant(row) : null;
    const reviews = existingReviews ?? store.db.prepare('SELECT review_type AS reviewType,decision,reviewer_agent_id AS reviewerAgentId,review_handoff_id AS reviewHandoffId,review_digest AS reviewDigest,evidence_json AS evidence FROM preview_archive_maintenance_reviews WHERE proposal_id=?')
      .all(row.id).map((item) => ({ ...item, evidence: JSON.parse(item.evidence) }));
    const independent = reviews.find((item) => item.reviewType === 'independent_agent');
    const assignment = store.db.prepare('SELECT * FROM preview_archive_maintenance_review_assignments WHERE proposal_id=?').get(row.id);
    const read = store.db.prepare('SELECT * FROM preview_archive_maintenance_review_packet_reads WHERE proposal_id=? AND review_handoff_id=?')
      .get(row.id, independent?.reviewHandoffId ?? '');
    const reviewHandoff = independent?.reviewHandoffId ? store.getHandoff(independent.reviewHandoffId) : null;
    const reviewRequest = independent?.reviewHandoffId ? acceptedHandoffReview(store, independent.reviewHandoffId) : null;
    const envelope = parseReviewEnvelope(reviewHandoff?.execution?.result);
    const source = sourceFor(row.source_kind, row.source_id, row.checkpoint_version ?? null, row.source_digest);
    const maintenance = store.getHandoff(row.maintenance_handoff_id);
    if (independent?.decision !== 'approved' || independent.evidence?.kind !== 'independent_agent_review'
      || independent.evidence?.proposalDigest !== row.proposal_digest || !independent.reviewerAgentId
      || independent.reviewerAgentId === source?.authorAgentId || independent.reviewerAgentId === maintenance?.agentId
      || !assignment || assignment.status !== 'submitted' || assignment.review_handoff_id !== independent.reviewHandoffId
      || assignment.proposal_digest !== row.proposal_digest || !read || read.proposal_digest !== row.proposal_digest
      || read.source_digest !== row.source_digest || read.baseline_digest !== row.baseline_digest
      || !reviewRequest || reviewRequest.resultDigest !== independent.reviewDigest || !reviewHandoff
      || envelope?.proposalId !== row.id || envelope.proposalDigest !== row.proposal_digest
      || envelope.decision !== 'approved') throw new Error('archive-maintenance-independent-review-required');
    if (assurance === 'cooperative' && (independent.evidence.scopeVersion !== grant.scopeVersion
      || independent.evidence.assurance !== grant.assurance || independent.evidence.scopeDigest !== grant.scopeDigest
      || envelope.scopeVersion !== grant.scopeVersion || envelope.assurance !== grant.assurance || envelope.scopeDigest !== grant.scopeDigest)) {
      throw new Error('archive-maintenance-independent-review-scope-required');
    }
    if (assurance === 'strong' && independent.evidence.assurance === 'cooperative') throw new Error('archive-maintenance-assurance-mismatch');
    return independent;
  }

  function requireRoutineOwnerApprovalIfPresent(row, assurance = undefined) {
    assurance ??= getWriteGrant(row.id) ? 'cooperative' : 'strong';
    const grant = assurance === 'cooperative' ? requireCooperativeGrant(row) : null;
    const ownerReview = store.db.prepare("SELECT decision,review_digest AS reviewDigest,evidence_json AS evidence FROM preview_archive_maintenance_reviews WHERE proposal_id=? AND review_type='owner'")
      .get(row.id);
    if (ownerReview && (ownerReview.decision !== 'approved' || ownerReview.reviewDigest !== row.proposal_digest)) {
      throw new Error('archive-routine-owner-review-not-approved');
    }
    if (assurance === 'cooperative' && ownerReview) {
      const evidence = JSON.parse(ownerReview.evidence);
      if (evidence.scopeVersion !== grant.scopeVersion || evidence.assurance !== grant.assurance || evidence.scopeDigest !== grant.scopeDigest) {
        throw new Error('archive-routine-owner-review-scope-required');
      }
    }
  }

  function requireApprovedOwnerReview(row, assurance = undefined) {
    assurance ??= getWriteGrant(row.id) ? 'cooperative' : 'strong';
    const grant = assurance === 'cooperative' ? requireCooperativeGrant(row) : null;
    const ownerReview = store.db.prepare("SELECT decision,review_digest AS reviewDigest,evidence_json AS evidence FROM preview_archive_maintenance_reviews WHERE proposal_id=? AND review_type='owner'")
      .get(row.id);
    if (ownerReview?.decision !== 'approved' || ownerReview.reviewDigest !== row.proposal_digest) {
      throw new Error('archive-maintenance-owner-review-required');
    }
    const evidence = JSON.parse(ownerReview.evidence);
    if (assurance === 'cooperative' && (evidence.scopeVersion !== grant.scopeVersion || evidence.assurance !== grant.assurance
      || evidence.scopeDigest !== grant.scopeDigest)) throw new Error('archive-maintenance-owner-review-scope-required');
    if (assurance === 'strong' && evidence.assurance === 'cooperative') throw new Error('archive-maintenance-assurance-mismatch');
  }

  return {
    async prepareCooperativeWriteGrant(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['id', 'assurance', 'confirmed'].includes(key))) throw new Error('archive-maintenance-write-grant-input-invalid');
      const id = requiredId(input.id, 'proposal-id');
      if (input.assurance !== 'cooperative' || input.confirmed !== true) throw new Error('archive-maintenance-write-grant-confirmation-required');
      const authorizationRef = authorizeRoutineOwner('prepare-cooperative-grant', { proposalId: id,
        requiredAssurance: 'cooperative', scope: 'ordinary-markdown-proposal' });
      if (typeof writeCooperative?.preflight !== 'function') throw new Error('archive-maintenance-cooperative-preflight-unavailable');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'proposed') throw new Error('archive-maintenance-proposal-stale');
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const current = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      if (digest(current) !== row.baseline_digest) throw new Error('archive-maintenance-source-changed');
      const location = await requireBoundLocation(archiveWorkspace);
      const pinned = store.db.prepare('SELECT root_dev,root_ino,binding_id FROM archive_workspace_location WHERE id=1').get();
      if (location.bindingId !== row.archive_binding_id || !pinned || pinned.binding_id !== row.archive_binding_id
        || !pinned.root_dev || !pinned.root_ino) throw new Error('archive-maintenance-binding-changed');
      const scope = { proposalId: row.id, transactionId: randomUUID(), bindingId: row.archive_binding_id,
        rootDev: pinned.root_dev, rootIno: pinned.root_ino, relativePath: row.relative_path,
        expectedDigest: row.baseline_digest, proposalDigest: row.proposal_digest };
      const preflight = await writeCooperative.preflight(scope);
      if (!preflight?.noReplaceVerified || preflight.transactionId !== scope.transactionId
        || preflight.targetDev === undefined || preflight.targetIno === undefined
        || !HASH_PATTERN.test(preflight.metadataDigest ?? '')) throw new Error('archive-maintenance-cooperative-preflight-invalid');
      const currentRow = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!currentRow || currentRow.status !== 'proposed' || currentRow.baseline_digest !== row.baseline_digest
        || currentRow.proposal_digest !== row.proposal_digest || currentRow.archive_binding_id !== row.archive_binding_id
        || currentRow.relative_path !== row.relative_path) throw new Error('archive-maintenance-proposal-stale');
      verifySource(currentRow.source_id, currentRow.source_kind, currentRow.source_digest, currentRow.maintenance_handoff_id, currentRow.checkpoint_version ?? null);
      const grant = { ...scope, scopeVersion: WRITE_SCOPE_VERSION, assurance: 'cooperative',
        targetDev: preflight.targetDev, targetIno: preflight.targetIno, metadataDigest: preflight.metadataDigest };
      grant.scopeDigest = cooperativeArchiveScopeDigest(scope, grant);
      const now = new Date().toISOString();
      store.db.prepare(`INSERT INTO preview_archive_maintenance_write_grants
        (proposal_id,transaction_id,scope_version,assurance,scope_digest,binding_id,root_dev,root_ino,relative_path,
          baseline_digest,proposal_digest,target_dev,target_ino,metadata_digest,authorization_ref,created_at)
        VALUES(?, ?, ?, 'cooperative', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(proposal_id) DO UPDATE SET transaction_id=excluded.transaction_id,scope_version=excluded.scope_version,
          assurance=excluded.assurance,scope_digest=excluded.scope_digest,binding_id=excluded.binding_id,root_dev=excluded.root_dev,
          root_ino=excluded.root_ino,relative_path=excluded.relative_path,baseline_digest=excluded.baseline_digest,
          proposal_digest=excluded.proposal_digest,target_dev=excluded.target_dev,target_ino=excluded.target_ino,
          metadata_digest=excluded.metadata_digest,authorization_ref=excluded.authorization_ref,created_at=excluded.created_at`)
        .run(row.id, grant.transactionId, WRITE_SCOPE_VERSION, grant.scopeDigest, row.archive_binding_id, grant.rootDev,
          grant.rootIno, row.relative_path, row.baseline_digest, row.proposal_digest, grant.targetDev, grant.targetIno,
          grant.metadataDigest, authorizationRef, now);
      return { proposalId: row.id, transactionId: grant.transactionId, scopeVersion: grant.scopeVersion,
        assurance: grant.assurance, scopeDigest: grant.scopeDigest, bindingId: grant.bindingId,
        relativePath: grant.relativePath, baselineDigest: grant.expectedDigest, proposalDigest: grant.proposalDigest,
        noReplaceVerified: true, createdAt: now };
    },
    async createProposal(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['sourceId', 'sourceKind', 'checkpointVersion', 'sourceDigest', 'maintenanceHandoffId',
          'relativePath', 'proposalText', 'baselineReceiptId'].includes(key))) {
        throw new Error('archive-maintenance-input-invalid');
      }
      const sourceId = requiredId(input.sourceId, 'source-id');
      const maintenanceHandoffId = requiredId(input.maintenanceHandoffId, 'maintenance-handoff-id');
      const relativePath = exactMarkdownPath(input.relativePath);
      const text = proposalText(input.proposalText);
      const sourceKind = input.sourceKind ?? null;
      if (sourceKind !== null && !['handoff', 'goal_workflow', 'checkpoint'].includes(sourceKind)) throw new Error('archive-maintenance-source-kind-invalid');
      const checkpointVersion = input.checkpointVersion ?? null;
      if (sourceKind === 'checkpoint' && !Number.isInteger(checkpointVersion)) throw new Error('archive-maintenance-checkpoint-version-required');
      if ((sourceKind === 'checkpoint' || input.sourceDigest !== undefined) && !HASH_PATTERN.test(input.sourceDigest ?? '')) {
        throw new Error('archive-maintenance-source-digest-invalid');
      }
      const source = sourceFor(sourceKind, sourceId, checkpointVersion, input.sourceDigest ?? null);
      if (!source || (input.sourceDigest !== undefined && source.digest !== input.sourceDigest)) throw new Error('archive-maintenance-source-not-currently-accepted');
      const maintenance = requireMaintenanceHandoff(store, maintenanceHandoffId);
      requireSameProject(source, maintenance);
      const location = await requireBoundLocation(archiveWorkspace);
      const baselineReceiptId = input.baselineReceiptId === undefined ? null : requiredId(input.baselineReceiptId, 'baseline-receipt-id');
      const receipt = baselineReceiptId && resolveBaselineReceipt?.({ handoffId: maintenanceHandoffId,
        sessionId: maintenance.execution.sessionId, requestId: maintenance.execution.requestId, employeeId: maintenance.agentId,
        relativePath, bindingId: location.bindingId, receiptId: baselineReceiptId });
      if (baselineReceiptId && !HASH_PATTERN.test(receipt?.contentDigest ?? '')) throw new Error('archive-maintenance-baseline-receipt-invalid');
      const beforeText = await readCurrent(maintenanceHandoffId, relativePath, location.bindingId);
      const baselineDigest = digest(beforeText);
      if (receipt && receipt.contentDigest !== baselineDigest) throw new Error('archive-maintenance-drafting-baseline-changed');
      if ((await requireBoundLocation(archiveWorkspace)).bindingId !== location.bindingId) throw new Error('archive-maintenance-binding-changed');
      const currentSource = sourceFor(sourceKind, sourceId, checkpointVersion, source.digest);
      if (!currentSource || currentSource.kind !== source.kind || currentSource.digest !== source.digest) throw new Error('archive-maintenance-source-not-currently-accepted');
      const liveMaintenance = requireMaintenanceHandoff(store, maintenanceHandoffId);
      requireSameProject(currentSource, liveMaintenance);
      if (baselineReceiptId && (liveMaintenance.execution.sessionId !== maintenance.execution.sessionId
        || liveMaintenance.execution.requestId !== maintenance.execution.requestId)) throw new Error('archive-maintenance-baseline-receipt-invalid');
      const id = randomUUID();
      const now = new Date().toISOString();
      store.db.prepare(`INSERT INTO preview_archive_maintenance_proposals
        (id,source_kind,source_id,source_digest,checkpoint_version,maintenance_handoff_id,archive_binding_id,relative_path,baseline_digest,proposal_digest,proposal_text,status,created_at,updated_at,baseline_receipt_id,change_preview_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'proposed',?,?,?,?)`).run(
        id, source.kind, source.id, source.digest, source.checkpointVersion ?? null, maintenanceHandoffId, location.bindingId, relativePath,
        baselineDigest, digest(text), text, now, now, baselineReceiptId, JSON.stringify(archiveChangePreview(beforeText, text)),
      );
      return this.getSummary(id);
    },
    getSummary(id) {
      const row = store.db.prepare(`${proposalSummarySql} WHERE id=?`).get(requiredId(id, 'proposal-id'));
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      return row;
    },
    async issueRoutineWriterPolicy(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['proposalId', 'sectionId', 'expiresAt', 'maxAttempts', 'assurance', 'scopeVersion', 'scopeDigest'].includes(key))) {
        throw new Error('archive-routine-policy-input-invalid');
      }
      const proposalId = requiredId(input.proposalId, 'proposal-id');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(proposalId);
      if (!row || row.status !== 'written') throw new Error('archive-routine-written-proof-required');
      if (input.maxAttempts === undefined || input.expiresAt === undefined) throw new Error('archive-routine-policy-input-invalid');
      const source = verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const { owner, independent } = requireRoutineProofReviews(row);
      const grant = getWriteGrant(row.id);
      const assurance = input.assurance ?? 'strong';
      if (assurance === 'cooperative' && (!grant || input.scopeVersion !== grant.scopeVersion
        || input.scopeDigest !== grant.scopeDigest || owner.evidence?.assurance !== 'cooperative'
        || owner.evidence?.scopeVersion !== grant.scopeVersion || owner.evidence?.scopeDigest !== grant.scopeDigest)) {
        throw new Error('archive-routine-cooperative-proof-required');
      }
      if (assurance === 'strong' && (grant || input.scopeVersion !== undefined || input.scopeDigest !== undefined)) throw new Error('archive-routine-assurance-mismatch');
      if (!source || owner.reviewDigest !== row.proposal_digest
        || independent.reviewDigest !== acceptedHandoffReview(store, independent.reviewHandoffId)?.resultDigest) {
        throw new Error('archive-routine-written-proof-required');
      }
      const currentText = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      if (digest(currentText) !== row.proposal_digest) throw new Error('archive-routine-written-readback-required');
      routineSectionOutsideDigest(currentText, input.sectionId);
      const location = await requireBoundLocation(archiveWorkspace);
      if (location.bindingId !== row.archive_binding_id) throw new Error('archive-maintenance-binding-changed');
      const authorizationRef = authorizeRoutineOwner('issue', { proposalId, proposalDigest: row.proposal_digest,
        projectName: source.projectName, bindingId: row.archive_binding_id, relativePath: row.relative_path,
        sectionId: input.sectionId, expiresAt: input.expiresAt, maxAttempts: input.maxAttempts,
        requiredAssurance: assurance, scope: 'ordinary-markdown-proposal' });
      return routinePolicies.issue({ policyId: randomUUID(), projectName: source.projectName, bindingId: row.archive_binding_id,
        relativePath: row.relative_path, sectionId: input.sectionId, proofProposalId: row.id,
        proofProposalDigest: row.proposal_digest, authorizationRef, expiresAt: input.expiresAt, maxAttempts: input.maxAttempts,
        assurance, scopeVersion: assurance === 'cooperative' ? grant.scopeVersion : null,
        proofScopeDigest: assurance === 'cooperative' ? grant.scopeDigest : null });
    },
    listRoutineWriterPolicies({ projectName } = {}) {
      authorizeRoutineOwner('list', { projectName });
      return routinePolicies.list({ projectName });
    },
    listRoutineWriterPoliciesForProposal({ proposalId } = {}) {
      const id = requiredId(proposalId, 'proposal-id');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!row || row.status !== 'proposed') throw new Error('archive-routine-proposal-not-applicable');
      const source = verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      authorizeRoutineUse({ action: 'list', proposalId: row.id, projectName: source.projectName, bindingId: row.archive_binding_id,
        relativePath: row.relative_path, sourceId: row.source_id, sourceDigest: row.source_digest });
      return routinePolicies.list({ projectName: source.projectName }).filter((policy) => {
        if (policy.bindingId !== row.archive_binding_id || policy.relativePath !== row.relative_path
          || policy.revokedAt || Date.parse(policy.expiresAt) <= Date.now() || policy.attempts >= policy.maxAttempts) return false;
        validateRoutinePolicyProof(policy);
        return true;
      }).map(({ policyId, sectionId, expiresAt, maxAttempts, attempts }) => ({ policyId, sectionId, expiresAt, maxAttempts, attempts }));
    },
    revokeRoutineWriterPolicy(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => key !== 'policyId')) throw new Error('archive-routine-policy-input-invalid');
      const policyId = requiredId(input.policyId, 'policy-id');
      const policy = routinePolicies.get(policyId);
      if (!policy) throw new Error('archive-routine-policy-not-found');
      validateRoutinePolicyProof(policy);
      authorizeRoutineOwner('revoke', { policyId, projectName: policy.projectName, bindingId: policy.bindingId,
        relativePath: policy.relativePath, sectionId: policy.sectionId });
      return routinePolicies.revoke({ policyId });
    },
    getAcceptedHandoffMaintenanceSource: acceptedHandoffSource,
    getAcceptedMaintenanceSource(sourceId) {
      const id = requiredId(sourceId, 'source-id');
      return sourceFor(null, id);
    },
    getAcceptedGoalWorkflowSource(sourceId) {
      const id = requiredId(sourceId, 'source-id');
      return acceptedWorkflowSource(getAcceptedWorkflow, id);
    },
    getAcceptedGoalWorkflowSummary(sourceId, expectedDigest) {
      const id = requiredId(sourceId, 'source-id');
      const source = acceptedWorkflowSource(getAcceptedWorkflow, id);
      const workflow = typeof getAcceptedWorkflow === 'function' ? getAcceptedWorkflow(id) : null;
      if (!source || source.digest !== expectedDigest || typeof workflow?.summary !== 'string'
        || !workflow.summary.trim() || Buffer.byteLength(workflow.summary, 'utf8') > 16 * 1024) return null;
      return workflow.summary;
    },
    reviewByOwner(input) {
      if (!input || typeof input !== 'object' || !['id', 'proposalDigest', 'decision', 'note'].every((key) => key === 'note' || Object.hasOwn(input, key))
        || Object.keys(input).some((key) => !['id', 'proposalDigest', 'decision', 'note', 'assurance', 'scopeVersion', 'scopeDigest'].includes(key))) throw new Error('archive-maintenance-owner-review-input-invalid');
      const id = requiredId(input.id, 'proposal-id');
      if (!['approved', 'rework', 'rejected'].includes(input.decision) || (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 2000))) throw new Error('archive-maintenance-owner-review-input-invalid');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'proposed' || input.proposalDigest !== row.proposal_digest) throw new Error('archive-maintenance-proposal-stale');
      const assurance = input.assurance ?? 'strong';
      let grant = null;
      if (assurance === 'cooperative') {
        grant = requireCooperativeGrant(row);
        if (input.scopeVersion !== grant.scopeVersion || input.scopeDigest !== grant.scopeDigest) throw new Error('archive-maintenance-write-grant-stale');
      } else if (assurance !== 'strong' || getWriteGrant(row.id) || input.scopeVersion !== undefined || input.scopeDigest !== undefined) throw new Error('archive-maintenance-assurance-mismatch');
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const evidence = { kind: 'owner_manual_review', note: input.note ?? '', ...(grant ? { scopeVersion: grant.scopeVersion,
        assurance: grant.assurance, scopeDigest: grant.scopeDigest } : {}) };
      store.db.prepare(`INSERT INTO preview_archive_maintenance_reviews(proposal_id,review_type,decision,reviewer_agent_id,review_handoff_id,review_digest,evidence_json,reviewed_at)
        VALUES(?,'owner',?,NULL,NULL,?,?,?) ON CONFLICT(proposal_id,review_type) DO UPDATE SET decision=excluded.decision,review_digest=excluded.review_digest,evidence_json=excluded.evidence_json,reviewed_at=excluded.reviewed_at`)
        .run(id, input.decision, row.proposal_digest, JSON.stringify(evidence), new Date().toISOString());
      return this.getReviewEvidence(id);
    },
    assignIndependentReview(input, { expectedPriorReviewHandoffId } = {}) {
      if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['proposalId', 'proposalDigest', 'reviewHandoffId'].includes(key))) throw new Error('archive-maintenance-assignment-input-invalid');
      const id = requiredId(input.proposalId, 'proposal-id');
      const reviewHandoffId = requiredId(input.reviewHandoffId, 'review-handoff-id');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'proposed' || row.proposal_digest !== input.proposalDigest) throw new Error('archive-maintenance-proposal-stale');
      if (expectedPriorReviewHandoffId !== undefined) {
        const assigned = store.db.prepare(`SELECT review_handoff_id AS reviewHandoffId, reviewer_agent_id AS reviewerAgentId,
          proposal_digest AS proposalDigest, status, assigned_at AS assignedAt
          FROM preview_archive_maintenance_review_assignments WHERE proposal_id=?`).get(id);
        if (assigned?.reviewHandoffId === reviewHandoffId && assigned.proposalDigest === row.proposal_digest) {
          return { proposalId: id, ...assigned };
        }
        if ((assigned?.reviewHandoffId ?? null) !== expectedPriorReviewHandoffId) {
          throw new Error('archive-maintenance-review-assignment-changed');
        }
      }
      const reviewHandoff = store.getHandoff(reviewHandoffId);
      const reviewerId = reviewHandoff?.agentId;
      const reviewer = store.listAgents?.().find((agent) => agent.id === reviewerId && agent.status === 'enabled');
      const maintenance = store.getHandoff(row.maintenance_handoff_id);
      const source = verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      if (!reviewer || !source?.authorAgentId || reviewerId === source.authorAgentId || reviewerId === maintenance?.agentId
        || !['pending', 'queued', 'queued_paused', 'running'].includes(reviewHandoff.execution?.status)) throw new Error('archive-maintenance-independent-reviewer-invalid');
      requireSameProject(source, maintenance);
      requireSameProject(source, reviewHandoff);
      const at = new Date().toISOString();
      store.db.prepare(`INSERT INTO preview_archive_maintenance_review_assignments(proposal_id,review_handoff_id,reviewer_agent_id,proposal_digest,status,assigned_at)
        VALUES(?,?,?,?, 'assigned',?) ON CONFLICT(proposal_id) DO UPDATE SET review_handoff_id=excluded.review_handoff_id,reviewer_agent_id=excluded.reviewer_agent_id,proposal_digest=excluded.proposal_digest,status='assigned',assigned_at=excluded.assigned_at`)
        .run(id, reviewHandoffId, reviewerId, row.proposal_digest, at);
      return { proposalId: id, proposalDigest: row.proposal_digest, reviewHandoffId, reviewerAgentId: reviewerId, status: 'assigned', assignedAt: at };
    },
    async recordIndependentReview(input) {
      if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['proposalId', 'proposalDigest', 'reviewHandoffId', 'decision'].includes(key))) throw new Error('archive-maintenance-review-input-invalid');
      const id = requiredId(input.proposalId, 'proposal-id');
      const reviewHandoffId = requiredId(input.reviewHandoffId, 'review-handoff-id');
      if (!['approved', 'rework', 'rejected'].includes(input.decision)) throw new Error('archive-maintenance-review-input-invalid');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'proposed' || input.proposalDigest !== row.proposal_digest) throw new Error('archive-maintenance-proposal-stale');
      const handoff = store.getHandoff(reviewHandoffId);
      const reviewerId = handoff?.agentId;
      const reviewer = store.listAgents?.().find((agent) => agent.id === reviewerId && agent.status === 'enabled');
      const reviewRequest = acceptedHandoffReview(store, reviewHandoffId);
      const assignment = store.db.prepare('SELECT * FROM preview_archive_maintenance_review_assignments WHERE proposal_id=?').get(id);
      const packetRead = store.db.prepare(`SELECT reviewer_agent_id AS reviewerAgentId,reviewer_session_id AS reviewerSessionId,
        proposal_digest AS proposalDigest,source_digest AS sourceDigest,baseline_digest AS baselineDigest,current_digest AS currentDigest,
        packet_digest AS packetDigest,read_at AS readAt FROM preview_archive_maintenance_review_packet_reads
        WHERE proposal_id=? AND review_handoff_id=?`).get(id, reviewHandoffId);
      const maintenance = store.getHandoff(row.maintenance_handoff_id);
      const source = verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const result = handoff?.execution?.result;
      const reviewEnvelope = parseReviewEnvelope(result);
      const grant = getWriteGrant(row.id);
      if (!handoff || handoff.execution?.status !== 'completed' || !reviewer || !reviewRequest || !assignment
        || assignment.status !== 'assigned' || assignment.review_handoff_id !== reviewHandoffId || assignment.reviewer_agent_id !== reviewerId
        || assignment.proposal_digest !== row.proposal_digest
        || !reviewRequest.resultDigest || !HASH_PATTERN.test(reviewRequest.resultDigest)
        || !source || !source.authorAgentId || reviewerId === source.authorAgentId || reviewerId === maintenance?.agentId
        || !packetRead || packetRead.reviewerAgentId !== reviewerId || packetRead.reviewerSessionId !== handoff.execution.sessionId
        || packetRead.proposalDigest !== row.proposal_digest || packetRead.sourceDigest !== row.source_digest
        || packetRead.baselineDigest !== row.baseline_digest
        || !reviewEnvelope || reviewEnvelope.proposalId !== id || reviewEnvelope.proposalDigest !== row.proposal_digest
        || reviewEnvelope.decision !== input.decision) throw new Error('archive-maintenance-independent-review-not-verified');
      if (grant && (reviewEnvelope.scopeVersion !== grant.scopeVersion || reviewEnvelope.assurance !== grant.assurance
        || reviewEnvelope.scopeDigest !== grant.scopeDigest)) throw new Error('archive-maintenance-independent-review-scope-required');
      if (!grant && reviewEnvelope.assurance === 'cooperative') throw new Error('archive-maintenance-assurance-mismatch');
      requireSameProject(source, maintenance);
      requireSameProject(source, handoff);
      if (Number.isFinite(Date.parse(handoff.execution.completedAt ?? '')) && Date.parse(packetRead.readAt) > Date.parse(handoff.execution.completedAt)) {
        throw new Error('archive-maintenance-review-read-after-completion');
      }
      const currentText = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      if (digest(currentText) !== packetRead.currentDigest) throw new Error('archive-maintenance-review-packet-current-stale');
      const activeGrant = getWriteGrant(id);
      const packetDigest = digest(JSON.stringify({ proposalId: row.id, proposalDigest: row.proposal_digest, sourceKind: row.source_kind,
        sourceId: row.source_id, sourceDigest: row.source_digest, checkpointVersion: row.checkpoint_version,
        relativePath: row.relative_path, proposalText: row.proposal_text, baselineDigest: row.baseline_digest,
        currentDigest: packetRead.currentDigest, currentText, ...(activeGrant ? { scopeVersion: activeGrant.scopeVersion,
          assurance: activeGrant.assurance, scopeDigest: activeGrant.scopeDigest } : {}) }));
      if (packetDigest !== packetRead.packetDigest) throw new Error('archive-maintenance-review-packet-digest-invalid');
      const evidence = { kind: 'independent_agent_review', proposalDigest: row.proposal_digest, reviewHandoffId,
        reviewResultDigest: reviewRequest.resultDigest, notes: reviewEnvelope.notes,
        ...(grant ? { scopeVersion: grant.scopeVersion, assurance: grant.assurance, scopeDigest: grant.scopeDigest } : {}) };
      return store.transaction(() => {
        const submitted = store.db.prepare(`UPDATE preview_archive_maintenance_review_assignments SET status='submitted'
          WHERE proposal_id=? AND review_handoff_id=? AND reviewer_agent_id=? AND proposal_digest=? AND status='assigned'
          AND EXISTS (SELECT 1 FROM preview_archive_maintenance_proposals WHERE id=? AND status='proposed' AND proposal_digest=?)`)
          .run(id, reviewHandoffId, reviewerId, row.proposal_digest, id, row.proposal_digest);
        if (Number(submitted.changes) !== 1) throw new Error('archive-maintenance-review-assignment-changed');
        if (acceptedHandoffReview(store, reviewHandoffId)?.resultDigest !== reviewRequest.resultDigest) {
          throw new Error('archive-maintenance-independent-review-not-verified');
        }
        store.db.prepare(`INSERT INTO preview_archive_maintenance_reviews(proposal_id,review_type,decision,reviewer_agent_id,review_handoff_id,review_digest,evidence_json,reviewed_at)
          VALUES(?,'independent_agent',?,?,?,?,?,?) ON CONFLICT(proposal_id,review_type) DO UPDATE SET decision=excluded.decision,reviewer_agent_id=excluded.reviewer_agent_id,review_handoff_id=excluded.review_handoff_id,review_digest=excluded.review_digest,evidence_json=excluded.evidence_json,reviewed_at=excluded.reviewed_at`)
          .run(id, input.decision, reviewerId, reviewHandoffId, reviewRequest.resultDigest, JSON.stringify(evidence), new Date().toISOString());
        return this.getReviewEvidence(id);
      });
    },
    getReviewEvidence(id) {
      const rows = store.db.prepare('SELECT review_type AS reviewType,decision,reviewer_agent_id AS reviewerAgentId,review_handoff_id AS reviewHandoffId,review_digest AS reviewDigest,evidence_json AS evidence,reviewed_at AS reviewedAt FROM preview_archive_maintenance_reviews WHERE proposal_id=? ORDER BY review_type').all(requiredId(id, 'proposal-id'));
      return rows.map((item) => ({ ...item, evidence: JSON.parse(item.evidence) }));
    },
    listForSource(sourceId) {
      const id = requiredId(sourceId, 'source-id');
      return store.db.prepare(`${proposalSummarySql} WHERE source_id=? ORDER BY created_at,id`).all(id);
    },
    async getOwnerView(id) {
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(requiredId(id, 'proposal-id'));
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const currentText = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const currentDigest = digest(currentText);
      const currentMatchesBaseline = currentDigest === row.baseline_digest;
      const currentMatchesProposal = currentDigest === row.proposal_digest;
      const summary = this.getSummary(id);
      const { write_evidence_json: writeEvidence } = store.db.prepare('SELECT write_evidence_json FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      const assignment = store.db.prepare('SELECT review_handoff_id AS reviewHandoffId,reviewer_agent_id AS reviewerAgentId,proposal_digest AS proposalDigest,status FROM preview_archive_maintenance_review_assignments WHERE proposal_id=?').get(id);
      const reviewPacket = assignment && store.db.prepare(`SELECT packet_digest AS packetDigest,current_digest AS currentDigest,read_at AS readAt
        FROM preview_archive_maintenance_review_packet_reads WHERE proposal_id=? AND review_handoff_id=?
        AND proposal_digest=? AND source_digest=? AND baseline_digest=?`)
        .get(id, assignment.reviewHandoffId, row.proposal_digest, row.source_digest, row.baseline_digest);
      const savedGrant = getWriteGrant(id);
      if (savedGrant) delete savedGrant.authorizationRef;
      const readiness = (verify) => {
        try { verify(row); return true; }
        catch (error) {
          if (!/^archive-(?:maintenance|routine)-/.test(error?.message ?? '')) throw error;
          return false;
        }
      };
      return {
        ...summary,
        baselineText: currentMatchesBaseline ? currentText : null,
        proposalText: row.proposal_text,
        currentText,
        currentDigest,
        currentMatchesBaseline,
        currentMatchesProposal,
        baselineReceiptId: row.baseline_receipt_id,
        changePreview: row.change_preview_json ? JSON.parse(row.change_preview_json)
          : currentMatchesBaseline ? archiveChangePreview(currentText, row.proposal_text) : null,
        writeEvidence: writeEvidence ? JSON.parse(writeEvidence) : null,
        reviews: this.getReviewEvidence(id),
        reviewReadiness: summary.status === 'proposed'
          ? { owner: readiness(requireApprovedOwnerReview), independentAgent: readiness(requireRoutineIndependentReview) } : null,
        reviewAssignment: assignment ?? null,
        reviewPacket: reviewPacket ?? null,
        writeGrant: savedGrant,
      };
    },
    async readIndependentReviewPacket(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => key !== 'proposalId')) throw new Error('archive-maintenance-review-packet-input-invalid');
      if (typeof resolveReviewActor !== 'function') throw new Error('archive-maintenance-review-actor-unavailable');
      const actor = resolveReviewActor();
      if (!actor || !validReviewId(actor.employeeId) || !validReviewId(actor.taskId) || actor.taskId !== actor.handoffId
        || !validReviewId(actor.handoffId) || !validReviewId(actor.sessionId)) throw new Error('archive-maintenance-review-actor-invalid');
      const id = requiredId(input.proposalId, 'proposal-id');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      const assignment = store.db.prepare('SELECT * FROM preview_archive_maintenance_review_assignments WHERE proposal_id=?').get(id);
      if (!row || !assignment || row.status !== 'proposed' || assignment.status !== 'assigned'
        || assignment.review_handoff_id !== actor.handoffId || assignment.reviewer_agent_id !== actor.employeeId
        || assignment.proposal_digest !== row.proposal_digest) throw new Error('archive-maintenance-review-assignment-required');
      const reviewer = store.getHandoff(actor.handoffId);
      const enabled = store.listAgents?.().some((agent) => agent.id === actor.employeeId && agent.status === 'enabled');
      const source = sourceFor(row.source_kind, row.source_id, row.checkpoint_version ?? null, row.source_digest);
      const maintenance = store.getHandoff(row.maintenance_handoff_id);
      if (!enabled || !reviewer || reviewer.agentId !== actor.employeeId || reviewer.execution?.status !== 'running'
        || actor.employeeId === source?.authorAgentId || actor.employeeId === maintenance?.agentId || !source) {
        throw new Error('archive-maintenance-review-actor-invalid');
      }
      const reviewerSessions = store.getAgentSessionState?.({ employeeId: actor.employeeId, taskId: actor.taskId });
      const currentSessions = (Array.isArray(reviewerSessions) ? reviewerSessions : reviewerSessions ? [reviewerSessions] : [])
        .filter((session) => session?.isCurrent === true);
      if (!validReviewId(reviewer.execution?.sessionId) || !validReviewId(reviewer.execution?.requestId)
        || reviewer.execution.sessionId !== actor.sessionId || currentSessions.length !== 1
        || currentSessions[0].sessionId !== actor.sessionId || currentSessions[0].employeeId !== actor.employeeId
        || currentSessions[0].taskId !== actor.taskId || currentSessions[0].handoffId !== actor.handoffId
        || !Number.isSafeInteger(currentSessions[0].bindingVersion)) throw new Error('archive-maintenance-review-session-binding-invalid');
      requireSameProject(source, maintenance);
      requireSameProject(source, reviewer);
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const currentText = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const packet = {
        proposalId: row.id, proposalDigest: row.proposal_digest, sourceKind: row.source_kind, sourceId: row.source_id,
        sourceDigest: row.source_digest, checkpointVersion: row.checkpoint_version, relativePath: row.relative_path,
        proposalText: row.proposal_text, baselineDigest: row.baseline_digest, currentDigest: digest(currentText),
        currentText, currentMatchesBaseline: digest(currentText) === row.baseline_digest,
      };
      const grant = getWriteGrant(id);
      if (grant) Object.assign(packet, { scopeVersion: grant.scopeVersion, assurance: grant.assurance, scopeDigest: grant.scopeDigest });
      const readAt = new Date().toISOString();
      const packetDigest = digest(JSON.stringify({ proposalId: row.id, proposalDigest: row.proposal_digest, sourceKind: row.source_kind,
        sourceId: row.source_id, sourceDigest: row.source_digest, checkpointVersion: row.checkpoint_version,
        relativePath: row.relative_path, proposalText: row.proposal_text, baselineDigest: row.baseline_digest,
        currentDigest: packet.currentDigest, currentText, ...(grant ? { scopeVersion: grant.scopeVersion, assurance: grant.assurance, scopeDigest: grant.scopeDigest } : {}) }));
      store.db.prepare(`INSERT INTO preview_archive_maintenance_review_packet_reads
        (proposal_id,review_handoff_id,reviewer_agent_id,reviewer_session_id,proposal_digest,source_digest,baseline_digest,current_digest,packet_digest,read_at)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(proposal_id,review_handoff_id) DO UPDATE SET
          reviewer_agent_id=excluded.reviewer_agent_id,reviewer_session_id=excluded.reviewer_session_id,proposal_digest=excluded.proposal_digest,
          source_digest=excluded.source_digest,baseline_digest=excluded.baseline_digest,current_digest=excluded.current_digest,
          packet_digest=excluded.packet_digest,read_at=excluded.read_at`).run(id, actor.handoffId, actor.employeeId, actor.sessionId,
        row.proposal_digest, row.source_digest, row.baseline_digest, packet.currentDigest, packetDigest, readAt);
      return { ...packet, packetDigest, readAt };
    },
    async verifyTransitionEvidence({ id, proposalDigest, sourceId, checkpointVersion, sourceDigest } = {}) {
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(requiredId(id, 'proposal-id'));
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'written' || row.proposal_digest !== proposalDigest || row.source_kind !== 'checkpoint'
        || row.source_id !== sourceId || row.checkpoint_version !== checkpointVersion || row.source_digest !== sourceDigest) {
        return { ready: false, reason: 'proposal-binding-changed' };
      }
      const reviews = this.getReviewEvidence(id);
      const ownerReview = reviews.find((item) => item.reviewType === 'owner');
      const independentReview = reviews.find((item) => item.reviewType === 'independent_agent');
      const writtenAttempt = routinePolicies.getWrittenAttempt({ proposalId: row.id, proposalDigest: row.proposal_digest });
      const policy = writtenAttempt ? routinePolicies.get(writtenAttempt.policy_id) : null;
      const routineApprovalValid = Boolean(writtenAttempt && policy && writtenAttempt.status === 'written'
        && writtenAttempt.readback_digest === row.proposal_digest && writtenAttempt.authorization_ref === policy.authorizationRef
        && (writtenAttempt.assurance ?? 'strong') === (policy.assurance ?? 'strong')
        && ((policy.assurance ?? 'strong') !== 'cooperative' || (writtenAttempt.scope_version === WRITE_SCOPE_VERSION
          && writtenAttempt.scope_digest === getWriteGrant(row.id)?.scopeDigest))
        && writtenAttempt.source_kind === row.source_kind && writtenAttempt.source_id === row.source_id
        && writtenAttempt.source_digest === row.source_digest && writtenAttempt.checkpoint_version === row.checkpoint_version
        && writtenAttempt.baseline_digest === row.baseline_digest && writtenAttempt.section_id === policy.sectionId
        && HASH_PATTERN.test(writtenAttempt.outside_digest)
        && policy.projectName === store.getHandoff(row.maintenance_handoff_id)?.snapshot?.card?.projectName
        && policy.bindingId === row.archive_binding_id && policy.relativePath === row.relative_path);
      const independentHandoff = independentReview?.reviewHandoffId ? store.getHandoff(independentReview.reviewHandoffId) : null;
      const reviewRequest = independentReview?.reviewHandoffId ? acceptedHandoffReview(store, independentReview.reviewHandoffId) : null;
      const reviewEnvelope = parseReviewEnvelope(independentHandoff?.execution?.result);
      const ownerApprovalValid = ownerReview?.decision === 'approved' && ownerReview.reviewDigest === row.proposal_digest;
      const cooperativeGrant = getWriteGrant(row.id);
      if ((!routineApprovalValid && !ownerApprovalValid) || independentReview?.decision !== 'approved'
        || (ownerReview && ownerReview.decision !== 'approved')
        || (ownerReview && ownerReview.reviewDigest !== row.proposal_digest) || !independentReview.reviewerAgentId
        || (ownerReview && ownerReview.reviewerAgentId === independentReview.reviewerAgentId)
        || !reviewRequest || reviewRequest.resultDigest !== independentReview.reviewDigest
        || reviewEnvelope?.proposalId !== row.id || reviewEnvelope.proposalDigest !== row.proposal_digest
        || reviewEnvelope.decision !== 'approved'
        || (cooperativeGrant && (!ownerReview?.evidence?.assurance || ownerReview.evidence.assurance !== cooperativeGrant.assurance
          || ownerReview.evidence.scopeVersion !== cooperativeGrant.scopeVersion || ownerReview.evidence.scopeDigest !== cooperativeGrant.scopeDigest
          || independentReview?.evidence?.assurance !== cooperativeGrant.assurance
          || independentReview.evidence.scopeVersion !== cooperativeGrant.scopeVersion || independentReview.evidence.scopeDigest !== cooperativeGrant.scopeDigest
          || reviewEnvelope.assurance !== cooperativeGrant.assurance || reviewEnvelope.scopeVersion !== cooperativeGrant.scopeVersion
          || reviewEnvelope.scopeDigest !== cooperativeGrant.scopeDigest))) return { ready: false, reason: 'review-changed' };
      const currentText = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      const currentDigest = digest(currentText);
      if (currentDigest !== row.proposal_digest) return { ready: false, reason: 'readback-changed', currentDigest };
      return { ready: true, id: row.id, proposalDigest: row.proposal_digest, sourceId: row.source_id, checkpointVersion: row.checkpoint_version, sourceDigest: row.source_digest, currentDigest };
    },
    async applyProposal(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['id', 'proposalDigest', 'confirmed', 'assurance', 'scopeVersion', 'scopeDigest'].includes(key))) throw new Error('archive-maintenance-apply-input-invalid');
      const id = requiredId(input.id, 'proposal-id');
      if (input.confirmed !== true) throw new Error('archive-maintenance-owner-confirmation-required');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'proposed' || input.proposalDigest !== row.proposal_digest) throw new Error('archive-maintenance-proposal-stale');
      const assurance = input.assurance ?? 'strong';
      const selected = writerFor(row, assurance);
      if (assurance === 'cooperative' && (input.scopeVersion !== selected.grant.scopeVersion
        || input.scopeDigest !== selected.grant.scopeDigest)) throw new Error('archive-maintenance-write-grant-stale');
      if (assurance === 'strong' && (input.scopeVersion !== undefined || input.scopeDigest !== undefined)) throw new Error('archive-maintenance-assurance-mismatch');
      requireApprovedOwnerReview(row, assurance);
      requireRoutineIndependentReview(row, null, assurance);
      await applyGuardedProposal(row, null, null, assurance);
      return this.getSummary(id);
    },
    async applyRoutineProposal(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['id', 'proposalDigest', 'policyId', 'attemptId'].includes(key))) {
        throw new Error('archive-routine-apply-input-invalid');
      }
      const id = requiredId(input.id, 'proposal-id');
      const policyId = requiredId(input.policyId, 'policy-id');
      const attemptId = requiredId(input.attemptId, 'attempt-id');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'proposed' || input.proposalDigest !== row.proposal_digest) throw new Error('archive-maintenance-proposal-stale');
      const policy = routinePolicies.get(policyId);
      if (!policy) throw new Error('archive-routine-policy-not-found');
      const assurance = policy.assurance ?? 'strong';
      const currentGrant = assurance === 'cooperative' ? requireCooperativeGrant(row) : null;
      if (assurance === 'cooperative') requireApprovedOwnerReview(row, assurance);
      else requireRoutineOwnerApprovalIfPresent(row, assurance);
      const source = verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      if (policy.projectName !== source.projectName || policy.bindingId !== row.archive_binding_id || policy.relativePath !== row.relative_path) {
        throw new Error('archive-routine-policy-scope-mismatch');
      }
      if (assurance === 'cooperative' && (policy.scopeVersion !== currentGrant.scopeVersion
        || !HASH_PATTERN.test(policy.proofScopeDigest ?? ''))) throw new Error('archive-routine-policy-assurance-mismatch');
      if (assurance === 'strong' && getWriteGrant(row.id)) throw new Error('archive-routine-policy-assurance-mismatch');
      authorizeRoutineUse({ action: 'apply', proposalId: row.id, proposalDigest: row.proposal_digest,
        policyId, authorizationRef: policy.authorizationRef, projectName: source.projectName,
        bindingId: row.archive_binding_id, relativePath: row.relative_path, sectionId: policy.sectionId,
        sourceId: row.source_id, sourceDigest: row.source_digest, attemptId });
      requireRoutineIndependentReview(row, null, assurance);
      const currentText = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      if (digest(currentText) !== row.baseline_digest) throw new Error('archive-maintenance-source-changed');
      const baselineOutsideDigest = routineSectionOutsideDigest(currentText, policy.sectionId);
      const proposalOutsideDigest = routineSectionOutsideDigest(row.proposal_text, policy.sectionId);
      if (baselineOutsideDigest !== proposalOutsideDigest) throw new Error('archive-routine-outside-section-changed');
      requireRoutineOwnerApprovalIfPresent(row);
      const attempt = routinePolicies.reserve({ policyId, attemptId, proposalId: row.id, proposalDigest: row.proposal_digest,
        sourceKind: row.source_kind, sourceId: row.source_id, sourceDigest: row.source_digest,
        checkpointVersion: row.checkpoint_version ?? null, baselineDigest: row.baseline_digest,
        projectName: source.projectName, bindingId: row.archive_binding_id,
        relativePath: row.relative_path, sectionId: policy.sectionId, outsideDigest: proposalOutsideDigest,
        scopeVersion: currentGrant?.scopeVersion ?? null, assurance, scopeDigest: currentGrant?.scopeDigest ?? null });
      await applyGuardedProposal(row, attempt.attempt_id, { policyId, authorizationRef: policy.authorizationRef,
        sectionId: policy.sectionId, assurance }, assurance);
      return this.getSummary(id);
    },
    async reconcileProposal(id) {
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(requiredId(id, 'proposal-id'));
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'write_uncertain') throw new Error('archive-maintenance-reconcile-not-required');
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const currentText = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const currentDigest = digest(currentText);
      const grant = getWriteGrant(row.id);
      let verifiedCooperative = false;
      if (grant && currentDigest === row.proposal_digest) {
        try {
          const verified = await writeCooperative?.verify?.({ proposalId: row.id, transactionId: grant.transactionId,
            bindingId: grant.bindingId, rootDev: grant.rootDev, rootIno: grant.rootIno, relativePath: grant.relativePath,
            baselineDigest: grant.baselineDigest, proposalDigest: grant.proposalDigest, targetDev: grant.targetDev,
            targetIno: grant.targetIno, metadataDigest: grant.metadataDigest, scopeVersion: grant.scopeVersion,
            assurance: grant.assurance, scopeDigest: grant.scopeDigest });
          verifiedCooperative = verified?.verified === true && verified.scopeDigest === grant.scopeDigest;
        } catch { verifiedCooperative = false; }
      }
      const status = currentDigest === row.proposal_digest && (!grant || verifiedCooperative) ? 'written' : 'stale';
      if (grant && !verifiedCooperative) throw new Error('archive-maintenance-cooperative-verification-required');
      if (status === 'written') {
        const attempt = routinePolicies.getReconcileAttempt({ proposalId: row.id, proposalDigest: row.proposal_digest,
          sourceKind: row.source_kind, sourceId: row.source_id, sourceDigest: row.source_digest,
          checkpointVersion: row.checkpoint_version ?? null, baselineDigest: row.baseline_digest });
        if (attempt) routinePolicies.reconcileWrittenAttempt({ attemptId: attempt.attempt_id, proposalId: row.id,
          proposalDigest: row.proposal_digest, sourceKind: row.source_kind, sourceId: row.source_id,
          sourceDigest: row.source_digest, checkpointVersion: row.checkpoint_version ?? null,
          baselineDigest: row.baseline_digest, readbackDigest: currentDigest });
      }
      const kind = status === 'written' ? 'reconciled-written'
        : currentDigest === row.baseline_digest ? 'reconciled-baseline' : 'reconciled-conflict';
      recordWriteEvidence(row, 'write_uncertain', status, { kind, readbackDigest: currentDigest,
        ...(verifiedCooperative ? { assurance: 'cooperative' } : {}) });
      return this.getSummary(id);
    },
    async recoverProposal(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['id', 'confirmed'].includes(key))) throw new Error('archive-maintenance-recover-input-invalid');
      const id = requiredId(input.id, 'proposal-id');
      if (input.confirmed !== true) throw new Error('archive-maintenance-owner-confirmation-required');
      const row = store.db.prepare('SELECT * FROM preview_archive_maintenance_proposals WHERE id=?').get(id);
      if (!row) throw new Error('archive-maintenance-proposal-not-found');
      if (row.status !== 'write_uncertain') throw new Error('archive-maintenance-recover-not-required');
      const grant = getWriteGrant(row.id);
      const assurance = grant ? 'cooperative' : 'strong';
      const selected = writerFor(row, assurance);
      if (typeof selected.writer?.recover !== 'function') throw new Error('archive-maintenance-recovery-unavailable');
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      const location = await requireBoundLocation(archiveWorkspace);
      if (location.bindingId !== row.archive_binding_id) throw new Error('archive-maintenance-binding-changed');
      const recoveryInput = {
        proposalId: row.id,
        bindingId: row.archive_binding_id,
        relativePath: row.relative_path,
        baselineDigest: row.baseline_digest,
        proposalDigest: row.proposal_digest,
      };
      if (grant) Object.assign(recoveryInput, grant, { expectedDigest: row.baseline_digest });
      const recoveryReceipt = await selected.writer.recover(recoveryInput);
      if (grant && (!recoveryReceipt || recoveryReceipt.scopeVersion !== grant.scopeVersion
        || recoveryReceipt.assurance !== grant.assurance || recoveryReceipt.scopeDigest !== grant.scopeDigest
        || recoveryReceipt.proposalId !== row.id || recoveryReceipt.transactionId !== grant.transactionId
        || recoveryReceipt.bindingId !== row.archive_binding_id || recoveryReceipt.relativePath !== row.relative_path
        || recoveryReceipt.baselineDigest !== row.baseline_digest || recoveryReceipt.proposalDigest !== row.proposal_digest
        || recoveryReceipt.rootDev !== grant.rootDev || recoveryReceipt.rootIno !== grant.rootIno
        || recoveryReceipt.metadataDigest !== grant.metadataDigest || recoveryReceipt.recovered !== true)) {
        throw new Error('archive-maintenance-cooperative-recovery-receipt-invalid');
      }
      const current = await readCurrent(row.maintenance_handoff_id, row.relative_path, row.archive_binding_id);
      if (digest(current) !== row.baseline_digest) throw new Error('archive-maintenance-recovery-readback-mismatch');
      verifySource(row.source_id, row.source_kind, row.source_digest, row.maintenance_handoff_id, row.checkpoint_version ?? null);
      recordWriteEvidence(row, 'write_uncertain', 'stale', { kind: 'baseline-restored', assurance, readbackDigest: row.baseline_digest });
      return this.getSummary(id);
    },
  };
}
