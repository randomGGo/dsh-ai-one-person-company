import { digestReviewResult } from './review-verification.mjs';

const workspaceReviewDigests = new WeakMap();
const MAX_REVIEW_DIGEST_CACHE_ENTRIES = 4_096;
const MAX_REVIEW_DIGEST_CACHE_TEXT_LENGTH = 8 * 1024 * 1024;
export const REVIEW_REQUEST_COLUMNS = 'id,handoff_id,session_id,result_digest,result_summary,risk,rationale,authorization_ref,escalation_reason,escalated_at,status,created_at,decided_at,decided_by,reason,reviewer_id,review_evidence,review_signature,reviewer_key_fingerprint';

export const REVIEW_REQUEST_HISTORY_DDL = `CREATE TABLE IF NOT EXISTS workbench_review_request_history (
  id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL, result_digest TEXT NOT NULL CHECK (length(result_digest)=64), result_summary TEXT NOT NULL,
  risk TEXT NOT NULL CHECK (risk IN ('ordinary','important','irreversible','outside_scope')),
  rationale TEXT NOT NULL, authorization_ref TEXT, escalation_reason TEXT, escalated_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending_review','pending_user','accepted','rejected')),
  created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT CHECK (decided_by IN ('owner','independent')),
  reason TEXT NOT NULL DEFAULT '', reviewer_id TEXT, review_evidence TEXT, review_signature TEXT,
  reviewer_key_fingerprint TEXT, archived_at TEXT NOT NULL,
  result_binding TEXT NOT NULL DEFAULT 'stale' CHECK (result_binding='stale')
) STRICT;
CREATE INDEX IF NOT EXISTS idx_workbench_review_request_history_handoff
  ON workbench_review_request_history(handoff_id,created_at DESC)`;

export function hasReviewRequestHistory(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_review_request_history'").get());
}

export function cachedReviewSummaryFor(store) {
  const digests = store.db.isTransaction ? null : workspaceReviewDigests.get(store);
  if (!digests) return null;
  return (row) => {
    const binding = digests.get(row.id);
    if (binding && binding.sessionId === row.execution_session_id && binding.text === row.execution_result_json) return binding.summary;
  };
}

export function clearReviewDigestCache(store) {
  workspaceReviewDigests.delete(store);
}

export function toReviewRequest(row) {
  return {
    id: row.id,
    handoffId: row.handoff_id,
    sessionId: row.session_id,
    resultDigest: row.result_digest,
    resultSummary: row.result_summary,
    risk: row.risk,
    rationale: row.rationale,
    authorizationRef: row.authorization_ref,
    originalRisk: row.escalated_at ? 'ordinary' : null,
    originalRationale: row.escalated_at ? row.rationale : null,
    escalationReason: row.escalation_reason ?? null,
    escalatedAt: row.escalated_at ?? null,
    status: row.status,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    reason: row.reason,
    reviewerId: row.reviewer_id,
    reviewEvidence: row.review_evidence,
    reviewSignature: row.review_signature,
    reviewerKeyFingerprint: row.reviewer_key_fingerprint,
  };
}

function toReviewQueueEntry(row) {
  return {
    id: row.id, handoffId: row.handoff_id, resultSummary: row.result_summary,
    risk: row.risk, rationale: row.rationale, authorizationRef: row.authorization_ref,
    originalRisk: row.escalated_at ? 'ordinary' : null, escalationReason: row.escalation_reason ?? null,
    escalatedAt: row.escalated_at ?? null, status: row.status, createdAt: row.created_at,
    ...(row.reason !== null ? { reason: row.reason } : {}),
  };
}

export function reviewableResultFromRow(row, stale = false) {
  const fail = () => { throw new Error(stale ? 'review-result-stale' : 'review-handoff-not-completed'); };
  if (!row) {
    if (stale) fail();
    throw new Error('handoff-not-found');
  }
  if (row.execution_status !== 'completed' || typeof row.execution_session_id !== 'string' || !row.execution_session_id
    || typeof row.execution_result_json !== 'string') fail();
  let result;
  try { result = JSON.parse(row.execution_result_json); } catch { fail(); }
  if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.summary !== 'string' || !result.summary.trim()) fail();
  return {
    handoffId: row.id,
    sessionId: row.execution_session_id,
    result,
    resultDigest: digestReviewResult(row.id, row.execution_session_id, result),
    resultSummary: result.summary.trim().slice(0, 500),
  };
}

export function listReviewRequests(store, { handoffIds, summary = false, detailCardId, detailHandoffIds } = {}) {
  if (handoffIds?.length === 0) return [];
  const { db } = store;
  const scopedDetail = summary && detailCardId !== undefined && detailHandoffIds?.length !== 0;
  const scopedTasks = scopedDetail && detailHandoffIds !== undefined;
  const cardDetails = 'h.id IS NOT NULL AND h.card_id IS ?1';
  const includeDetails = !summary ? '1' : !scopedDetail ? '0'
    : scopedTasks ? `${cardDetails} AND h.id IN (SELECT value FROM json_each(?2))` : cardDetails;
  const detailColumns = ['decided_at', 'decided_by', 'reviewer_id', 'review_evidence', 'review_signature', 'reviewer_key_fingerprint'];
  const columns = summary ? `r.id,r.handoff_id,r.session_id,r.result_digest,r.result_summary,r.risk,r.rationale,
    r.authorization_ref,r.escalation_reason,r.escalated_at,r.status,r.created_at,
    CASE WHEN r.status IN ('pending_review','pending_user') OR (${includeDetails}) THEN r.reason END AS reason,
    ${detailColumns.map((column) => `CASE WHEN ${includeDetails} THEN r.${column} END AS ${column}`).join(',')}` : 'r.*';
  const scope = handoffIds === undefined ? '' : 'WHERE r.handoff_id IN (SELECT value FROM json_each(?))';
  const bindings = scopedDetail ? [detailCardId] : [];
  if (scopedTasks) bindings.push(JSON.stringify(detailHandoffIds));
  if (handoffIds !== undefined) bindings.push(JSON.stringify(handoffIds));
  const historyExists = hasReviewRequestHistory(db);
  const sources = historyExists
    ? `(SELECT ${REVIEW_REQUEST_COLUMNS},0 AS is_history FROM workbench_review_requests UNION ALL SELECT ${REVIEW_REQUEST_COLUMNS},1 AS is_history FROM workbench_review_request_history)`
    : `(SELECT ${REVIEW_REQUEST_COLUMNS},0 AS is_history FROM workbench_review_requests)`;
  const rows = db.prepare(`SELECT ${columns}, (${includeDetails}) AS include_details, r.is_history,
    CASE WHEN r.is_history=0 AND h.execution_status='completed' AND h.execution_session_id=r.session_id AND r.session_id<>''
      THEN h.execution_result_json END AS current_result_json
    FROM ${sources} r
    LEFT JOIN workbench_handoffs h ON h.id=r.handoff_id
    ${scope} ORDER BY r.created_at DESC`).all(...bindings);
  const cacheable = summary && handoffIds === undefined && !db.isTransaction;
  const priorDigests = cacheable ? workspaceReviewDigests.get(store) : null;
  const nextDigests = cacheable ? new Map() : null;
  let cachedTextLength = 0;
  const requests = rows.map((row) => {
    const request = row.include_details ? toReviewRequest(row) : toReviewQueueEntry(row);
    if (row.is_history || row.current_result_json === null) return { ...request, resultBinding: 'stale' };
    try {
      const text = row.current_result_json;
      let binding = priorDigests?.get(row.handoff_id);
      // SQL still reads the current result and session before reusing a digest or summary.
      if (!binding || binding.sessionId !== row.session_id || binding.text !== text) {
        const current = reviewableResultFromRow({
          id: row.handoff_id, execution_status: 'completed',
          execution_session_id: row.session_id, execution_result_json: text,
        }, true);
        binding = { sessionId: row.session_id, text, digest: current.resultDigest, summary: current.result.summary };
      }
      if (nextDigests && nextDigests.size < MAX_REVIEW_DIGEST_CACHE_ENTRIES
        && cachedTextLength + text.length <= MAX_REVIEW_DIGEST_CACHE_TEXT_LENGTH) {
        nextDigests.set(row.handoff_id, binding);
        cachedTextLength += text.length;
      }
      if (binding.digest !== row.result_digest) request.resultBinding = 'stale';
    } catch { request.resultBinding = 'stale'; }
    return request;
  });
  if (nextDigests) workspaceReviewDigests.set(store, nextDigests);
  return requests;
}
