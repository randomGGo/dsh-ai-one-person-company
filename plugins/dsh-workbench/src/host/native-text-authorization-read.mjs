import { createHash } from 'node:crypto';

function authorizationRowId(handoffIdSql) {
  // A query thread's linked authorization takes precedence over the task's own history.
  return `COALESCE(
    (SELECT linked.rowid FROM workbench_query_turns t
      JOIN workbench_query_threads qt ON qt.thread_id=t.thread_id
      JOIN workbench_native_text_authorizations linked ON linked.authorization_id=qt.native_authorization_id
      WHERE t.handoff_id=${handoffIdSql} LIMIT 1),
    (SELECT local.rowid FROM workbench_native_text_authorizations local
      WHERE local.handoff_id=${handoffIdSql} ORDER BY local.issued_at DESC,local.rowid DESC LIMIT 1)
  )`;
}

export function getNativeTextAuthorizationRow(db, handoffId) {
  return db.prepare(`SELECT n.rowid AS revision,n.* FROM workbench_native_text_authorizations n
    WHERE n.rowid=${authorizationRowId('?')}`).get(handoffId, handoffId);
}

export function listNativeTextAuthorizations(db, handoffIds, detailHandoffIds) {
  if (!Array.isArray(handoffIds) || handoffIds.some((id) => typeof id !== 'string')) {
    throw new Error('invalid-native-text-authorization-handoff-ids');
  }
  const authorizations = new Map();
  const uniqueIds = [...new Set(handoffIds)];
  const detail = detailHandoffIds === undefined ? null : new Set(detailHandoffIds);
  const groups = detail ? [
    { ids: uniqueIds.filter(id => detail.has(id)), full: true },
    { ids: uniqueIds.filter(id => !detail.has(id)), full: false },
  ] : [{ ids: uniqueIds, full: true }];
  for (const group of groups) {
    const columns = group.full ? 'n.rowid AS revision,n.*'
      : 'n.authorization_id,n.handoff_id,n.max_model_requests,n.model_requests,n.expires_at,n.revoked_at';
    const convert = group.full ? toNativeTextAuthorization : toNativeTextAuthorizationSummary;
    for (let start = 0; start < group.ids.length; start += 500) {
      const ids = group.ids.slice(start, start + 500);
      const placeholders = ids.map(() => '(?)').join(',');
      const rows = db.prepare(`WITH requested(id) AS (VALUES ${placeholders})
        SELECT requested.id AS requested_handoff_id,${columns} FROM requested
        JOIN workbench_native_text_authorizations n ON n.rowid=${authorizationRowId('requested.id')}`).all(...ids);
      for (const row of rows) {
        authorizations.set(row.requested_handoff_id, convert(row, row.requested_handoff_id));
      }
    }
  }
  return handoffIds.map((id) => authorizations.get(id)).filter(Boolean);
}

function authorizationStatus(row) {
  if (row.revoked_at) return 'revoked';
  if (row.expires_at <= Date.now()) return 'expired';
  return row.model_requests >= row.max_model_requests ? 'exhausted' : 'active';
}

function toNativeTextAuthorizationSummary(row, handoffId) {
  return { authorizationId: row.authorization_id, handoffId, grantHandoffId: row.handoff_id,
    maxModelRequests: row.max_model_requests, modelRequests: row.model_requests,
    expiresAt: row.expires_at, revokedAt: row.revoked_at, status: authorizationStatus(row) };
}

export function toNativeTextAuthorization(row, handoffId) {
  if (!row) return null;
  return { authorizationId: row.authorization_id, handoffId, grantHandoffId: row.handoff_id, employeeId: row.employee_id,
    revision: Number(row.revision), snapshotDigest: row.snapshot_digest, instructionsDigest: row.instructions_digest,
    modelSelection: JSON.parse(row.model_selection_json), provider: row.provider_id, model: row.model_id,
    modelRouteDigest: createHash('sha256').update(JSON.stringify({ provider: row.provider_id, model: row.model_id }), 'utf8').digest('hex'),
    archiveScopeDigest: row.archive_scope_digest,
    allowArchiveExcerpts: row.allow_archive_excerpts === 1, maxModelRequests: row.max_model_requests,
    allowDshFileTools: row.allow_dsh_file_tools === 1,
    targetAttributionScopeDigest: row.target_attribution_scope_digest ?? null,
    targetAttributionScope: row.target_attribution_scope_json ? JSON.parse(row.target_attribution_scope_json) : null,
    modelRequests: row.model_requests, expiresAt: row.expires_at, revokedAt: row.revoked_at,
    issuedAt: row.issued_at, status: authorizationStatus(row) };
}
