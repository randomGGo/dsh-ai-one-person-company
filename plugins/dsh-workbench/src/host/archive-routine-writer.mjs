import { createHash } from 'node:crypto';

const POLICY_TABLE = 'preview_archive_routine_writer_policies';
const ATTEMPT_TABLE = 'preview_archive_routine_writer_attempts';
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SECTION = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_ATTEMPTS = 20;
const MAX_POLICY_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

function required(value, pattern, field) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`archive-routine-${field}-invalid`);
  return value;
}

export function routineSectionOutsideDigest(text, sectionId) {
  if (typeof text !== 'string' || !SECTION.test(sectionId)) throw new Error('archive-routine-section-invalid');
  const start = `<!-- archive-routine:${sectionId}:begin -->`;
  const end = `<!-- archive-routine:${sectionId}:end -->`;
  const startAt = text.indexOf(start);
  const endAt = text.indexOf(end);
  if (startAt < 0 || endAt < startAt + start.length
    || text.indexOf(start, startAt + start.length) !== -1 || text.indexOf(end, endAt + end.length) !== -1) {
    throw new Error('archive-routine-section-markers-invalid');
  }
  const insideStart = startAt + start.length;
  const before = text.slice(0, insideStart);
  const after = text.slice(endAt);
  return sha256(`${before}\u0000${after}`);
}

export function createArchiveRoutineWriterPolicyService({ store, now = Date.now } = {}) {
  if (typeof store?.db?.exec !== 'function' || typeof store.db.prepare !== 'function' || typeof now !== 'function') {
    throw new Error('archive-routine-policy-dependencies-invalid');
  }
  store.db.exec(`CREATE TABLE IF NOT EXISTS ${POLICY_TABLE} (
    policy_id TEXT PRIMARY KEY,
    project_name TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    section_id TEXT NOT NULL,
    proof_proposal_id TEXT NOT NULL,
    proof_proposal_digest TEXT NOT NULL,
    authorization_ref TEXT NOT NULL,
    scope_version INTEGER,
    assurance TEXT,
    proof_scope_digest TEXT,
    expires_at TEXT NOT NULL,
    max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND ${MAX_ATTEMPTS}),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
    revoked_at TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ${ATTEMPT_TABLE} (
    attempt_id TEXT PRIMARY KEY,
    policy_id TEXT NOT NULL REFERENCES ${POLICY_TABLE}(policy_id),
    proposal_id TEXT NOT NULL,
    proposal_digest TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    checkpoint_version INTEGER,
    baseline_digest TEXT NOT NULL,
    scope_version INTEGER,
    assurance TEXT,
    scope_digest TEXT,
    authorization_ref TEXT NOT NULL,
    section_id TEXT NOT NULL,
    outside_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('reserved','blocked','written','write_uncertain')),
    readback_digest TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;`);
  for (const [table, columns] of [[POLICY_TABLE, ['scope_version INTEGER', 'assurance TEXT', 'proof_scope_digest TEXT']],
    [ATTEMPT_TABLE, ['scope_version INTEGER', 'assurance TEXT', 'scope_digest TEXT']]]) {
    const present = new Set(store.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    const names = ['scope_version', 'assurance', table === POLICY_TABLE ? 'proof_scope_digest' : 'scope_digest'];
    columns.forEach((definition, index) => { if (!present.has(names[index])) store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`); });
  }

  function decode(row) {
    if (!row) return null;
    return { policyId: row.policy_id, projectName: row.project_name, bindingId: row.binding_id,
      relativePath: row.relative_path, sectionId: row.section_id, proofProposalId: row.proof_proposal_id,
      proofProposalDigest: row.proof_proposal_digest, authorizationRef: row.authorization_ref,
      scopeVersion: row.scope_version ?? null, assurance: row.assurance ?? 'strong', proofScopeDigest: row.proof_scope_digest ?? null,
      expiresAt: row.expires_at, maxAttempts: row.max_attempts, attempts: row.attempts,
      revokedAt: row.revoked_at, createdAt: row.created_at };
  }

  return Object.freeze({
    issue({ policyId, projectName, bindingId, relativePath, sectionId, proofProposalId, proofProposalDigest,
      authorizationRef, expiresAt, maxAttempts, scopeVersion = null, assurance = 'strong', proofScopeDigest = null } = {}) {
      required(policyId, ID, 'policy-id');
      required(proofProposalId, ID, 'proof-proposal-id');
      required(proofProposalDigest, HASH, 'proof-digest');
      if (typeof projectName !== 'string' || !projectName.trim() || projectName.length > 300
        || typeof bindingId !== 'string' || !bindingId.trim() || bindingId.length > 300
        || typeof relativePath !== 'string' || !relativePath.endsWith('.md') || relativePath.length > 500
        || !SECTION.test(sectionId) || typeof authorizationRef !== 'string' || !authorizationRef.trim() || authorizationRef.length > 200
        || !['strong', 'cooperative'].includes(assurance)
        || (assurance === 'cooperative' ? scopeVersion !== 1 || !HASH.test(proofScopeDigest ?? '') : scopeVersion !== null || proofScopeDigest !== null)
        || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS) throw new Error('archive-routine-policy-input-invalid');
      const expiry = Date.parse(expiresAt);
      const current = now();
      if (!Number.isFinite(expiry) || expiry <= current || expiry > current + MAX_POLICY_LIFETIME_MS) throw new Error('archive-routine-policy-expiry-invalid');
      const at = new Date(current).toISOString();
      store.db.prepare(`INSERT INTO ${POLICY_TABLE}
        (policy_id,project_name,binding_id,relative_path,section_id,proof_proposal_id,proof_proposal_digest,authorization_ref,scope_version,assurance,proof_scope_digest,expires_at,max_attempts,attempts,revoked_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`).run(policyId, projectName, bindingId, relativePath, sectionId, proofProposalId,
        proofProposalDigest, authorizationRef, scopeVersion, assurance, proofScopeDigest, new Date(expiry).toISOString(), maxAttempts, 0, at);
      return decode(store.db.prepare(`SELECT * FROM ${POLICY_TABLE} WHERE policy_id=?`).get(policyId));
    },
    get(policyId) {
      required(policyId, ID, 'policy-id');
      return decode(store.db.prepare(`SELECT * FROM ${POLICY_TABLE} WHERE policy_id=?`).get(policyId));
    },
    list({ projectName } = {}) {
      if (projectName !== undefined && (typeof projectName !== 'string' || !projectName.trim())) throw new Error('archive-routine-project-invalid');
      const rows = projectName === undefined
        ? store.db.prepare(`SELECT * FROM ${POLICY_TABLE} ORDER BY created_at,policy_id`).all()
        : store.db.prepare(`SELECT * FROM ${POLICY_TABLE} WHERE project_name=? ORDER BY created_at,policy_id`).all(projectName);
      return rows.map(decode);
    },
    revoke({ policyId } = {}) {
      required(policyId, ID, 'policy-id');
      const at = new Date(now()).toISOString();
      const changed = store.db.prepare(`UPDATE ${POLICY_TABLE} SET revoked_at=? WHERE policy_id=? AND revoked_at IS NULL`).run(at, policyId);
      const row = store.db.prepare(`SELECT * FROM ${POLICY_TABLE} WHERE policy_id=?`).get(policyId);
      if (!row) throw new Error('archive-routine-policy-not-found');
      return { ...decode(row), revokedAt: row.revoked_at ?? (Number(changed.changes) ? at : null) };
    },
    reserve({ policyId, attemptId, proposalId, proposalDigest, sourceKind, sourceId, sourceDigest,
      checkpointVersion = null, baselineDigest, projectName, bindingId, relativePath, sectionId, outsideDigest,
      scopeVersion = null, assurance = 'strong', scopeDigest = null } = {}) {
      required(policyId, ID, 'policy-id');
      required(attemptId, ID, 'attempt-id');
      required(proposalId, ID, 'proposal-id');
      required(proposalDigest, HASH, 'proposal-digest');
      required(sourceId, ID, 'source-id');
      required(sourceDigest, HASH, 'source-digest');
      required(baselineDigest, HASH, 'baseline-digest');
      required(outsideDigest, HASH, 'outside-digest');
      if (!['checkpoint', 'handoff', 'goal_workflow'].includes(sourceKind)
        || (sourceKind === 'checkpoint' ? !Number.isSafeInteger(checkpointVersion) || checkpointVersion < 1 : checkpointVersion !== null)
        || !SECTION.test(sectionId)) throw new Error('archive-routine-attempt-input-invalid');
      store.db.exec('BEGIN IMMEDIATE');
      try {
        const row = store.db.prepare(`SELECT * FROM ${POLICY_TABLE} WHERE policy_id=?`).get(policyId);
        if (!row) throw new Error('archive-routine-policy-not-found');
        if (row.revoked_at || Date.parse(row.expires_at) <= now()) throw new Error('archive-routine-policy-inactive');
        if (row.project_name !== projectName || row.binding_id !== bindingId || row.relative_path !== relativePath || row.section_id !== sectionId) {
          throw new Error('archive-routine-policy-scope-mismatch');
        }
        const policyAssurance = row.assurance ?? 'strong';
        if (assurance !== policyAssurance || (assurance === 'cooperative'
          ? scopeVersion !== 1 || !HASH.test(scopeDigest ?? '')
          : scopeVersion !== null || scopeDigest !== null)) throw new Error('archive-routine-policy-assurance-mismatch');
        if (row.attempts >= row.max_attempts) throw new Error('archive-routine-policy-attempt-limit');
        const at = new Date(now()).toISOString();
        store.db.prepare(`INSERT INTO ${ATTEMPT_TABLE}
          (attempt_id,policy_id,proposal_id,proposal_digest,source_kind,source_id,source_digest,checkpoint_version,baseline_digest,scope_version,assurance,scope_digest,authorization_ref,section_id,outside_digest,status,readback_digest,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'reserved',NULL,?,?)`).run(attemptId, policyId, proposalId, proposalDigest, sourceKind,
          sourceId, sourceDigest, checkpointVersion, baselineDigest, scopeVersion, assurance, scopeDigest, row.authorization_ref, sectionId, outsideDigest, at, at);
        const updated = store.db.prepare(`UPDATE ${POLICY_TABLE} SET attempts=attempts+1 WHERE policy_id=? AND attempts=? AND revoked_at IS NULL`)
          .run(policyId, row.attempts);
        if (Number(updated.changes) !== 1) throw new Error('archive-routine-policy-attempt-race');
        store.db.exec('COMMIT');
        return store.db.prepare(`SELECT * FROM ${ATTEMPT_TABLE} WHERE attempt_id=?`).get(attemptId);
      } catch (error) {
        try { store.db.exec('ROLLBACK'); } catch { /* transaction already ended */ }
        throw error;
      }
    },
    finish({ attemptId, status, readbackDigest = null } = {}) {
      required(attemptId, ID, 'attempt-id');
      if (!['blocked', 'written', 'write_uncertain'].includes(status) || (status === 'written' && !HASH.test(readbackDigest ?? ''))
        || (status !== 'written' && readbackDigest !== null)) throw new Error('archive-routine-attempt-result-invalid');
      const changed = store.db.prepare(`UPDATE ${ATTEMPT_TABLE} SET status=?,readback_digest=?,updated_at=? WHERE attempt_id=? AND status='reserved'`)
        .run(status, readbackDigest, new Date(now()).toISOString(), attemptId);
      if (Number(changed.changes) !== 1) throw new Error('archive-routine-attempt-not-reserved');
      return store.db.prepare(`SELECT * FROM ${ATTEMPT_TABLE} WHERE attempt_id=?`).get(attemptId);
    },
    validateReserved({ attemptId, proposalId, proposalDigest, sourceKind, sourceId, sourceDigest,
      checkpointVersion = null, baselineDigest, projectName, bindingId, relativePath, sectionId,
      scopeVersion = null, assurance = 'strong', scopeDigest = null } = {}) {
      required(attemptId, ID, 'attempt-id');
      const attempt = store.db.prepare(`SELECT * FROM ${ATTEMPT_TABLE} WHERE attempt_id=?`).get(attemptId);
      const policy = attempt ? store.db.prepare(`SELECT * FROM ${POLICY_TABLE} WHERE policy_id=?`).get(attempt.policy_id) : null;
      if (!attempt || attempt.status !== 'reserved' || !policy || policy.revoked_at || Date.parse(policy.expires_at) <= now()) {
        throw new Error('archive-routine-policy-inactive');
      }
      if (attempt.proposal_id !== proposalId || attempt.proposal_digest !== proposalDigest || attempt.source_kind !== sourceKind
        || attempt.source_id !== sourceId || attempt.source_digest !== sourceDigest || attempt.checkpoint_version !== checkpointVersion
        || attempt.baseline_digest !== baselineDigest || attempt.section_id !== sectionId
        || attempt.authorization_ref !== policy.authorization_ref || policy.project_name !== projectName
        || policy.binding_id !== bindingId || policy.relative_path !== relativePath || policy.section_id !== sectionId
        || (attempt.assurance ?? 'strong') !== assurance || attempt.scope_version !== scopeVersion || attempt.scope_digest !== scopeDigest) {
        throw new Error('archive-routine-attempt-binding-changed');
      }
      return true;
    },
    getWrittenAttempt({ policyId, proposalId, proposalDigest } = {}) {
      if (policyId !== undefined) return store.db.prepare(`SELECT * FROM ${ATTEMPT_TABLE} WHERE policy_id=? AND proposal_id=? AND proposal_digest=? AND status='written'
        ORDER BY created_at DESC LIMIT 1`).get(policyId, proposalId, proposalDigest) ?? null;
      return store.db.prepare(`SELECT * FROM ${ATTEMPT_TABLE} WHERE proposal_id=? AND proposal_digest=? AND status='written'
        ORDER BY created_at DESC LIMIT 1`).get(proposalId, proposalDigest) ?? null;
    },
    getReconcileAttempt({ proposalId, proposalDigest, sourceKind, sourceId, sourceDigest, checkpointVersion = null, baselineDigest } = {}) {
      return store.db.prepare(`SELECT * FROM ${ATTEMPT_TABLE} WHERE proposal_id=? AND proposal_digest=? AND source_kind=? AND source_id=?
        AND source_digest=? AND checkpoint_version IS ? AND baseline_digest=? AND status IN ('reserved','write_uncertain')
        ORDER BY created_at DESC LIMIT 1`).get(proposalId, proposalDigest, sourceKind, sourceId, sourceDigest, checkpointVersion, baselineDigest) ?? null;
    },
    reconcileWrittenAttempt({ attemptId, proposalId, proposalDigest, sourceKind, sourceId, sourceDigest,
      checkpointVersion = null, baselineDigest, readbackDigest } = {}) {
      required(attemptId, ID, 'attempt-id');
      const attempt = store.db.prepare(`SELECT * FROM ${ATTEMPT_TABLE} WHERE attempt_id=?`).get(attemptId);
      const policy = attempt ? store.db.prepare(`SELECT * FROM ${POLICY_TABLE} WHERE policy_id=?`).get(attempt.policy_id) : null;
      if (!attempt || !policy || !['reserved', 'write_uncertain'].includes(attempt.status)
        || attempt.proposal_id !== proposalId || attempt.proposal_digest !== proposalDigest
        || attempt.source_kind !== sourceKind || attempt.source_id !== sourceId || attempt.source_digest !== sourceDigest
        || attempt.checkpoint_version !== checkpointVersion || attempt.baseline_digest !== baselineDigest
        || attempt.authorization_ref !== policy.authorization_ref || readbackDigest !== proposalDigest) {
        throw new Error('archive-routine-reconcile-evidence-invalid');
      }
      const changed = store.db.prepare(`UPDATE ${ATTEMPT_TABLE} SET status='written',readback_digest=?,updated_at=?
        WHERE attempt_id=? AND status IN ('reserved','write_uncertain')`).run(readbackDigest, new Date(now()).toISOString(), attemptId);
      if (Number(changed.changes) !== 1) throw new Error('archive-routine-attempt-reconcile-race');
      return store.db.prepare(`SELECT * FROM ${ATTEMPT_TABLE} WHERE attempt_id=?`).get(attemptId);
    },
  });
}
