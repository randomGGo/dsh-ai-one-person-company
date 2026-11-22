import { PREVIEW_ARCHIVE_RUNNER_ID, PREVIEW_ARCHIVE_SAMPLE_NAME } from './archive-summary-runner.mjs';

export { PREVIEW_ARCHIVE_SAMPLE_NAME };

const HANDOFF_GOAL = `只读汇总固定合成样例 ${PREVIEW_ARCHIVE_SAMPLE_NAME}`;
const ARCHIVE_AGENT_ID = 'dsh-workbench-default-org-v1-archive';
const ARCHIVE_CARD_ID = 'dsh-workbench-default-card-v1-archive';
const SAMPLE_SCOPE = ['archive-summary-sample'];
const AUTH_TTL_MS = 5 * 60 * 1000;

export function installPreviewArchiveSummaryProof(store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS preview_archive_summary_grants (
    request_id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL UNIQUE, permission_request_id TEXT NOT NULL UNIQUE,
    runner_id TEXT NOT NULL, sample_name TEXT NOT NULL, authorization_ref TEXT NOT NULL,
    expires_at INTEGER NOT NULL, session_id TEXT UNIQUE, execution_request_id TEXT UNIQUE
  ) STRICT`);
  const adapter = {
    selectPermissionRequestId({ handoffId, phase, requestId, sessionId }) {
      const grant = store.db.prepare('SELECT * FROM preview_archive_summary_grants WHERE handoff_id=?').get(handoffId);
      if (!grant || grant.runner_id !== PREVIEW_ARCHIVE_RUNNER_ID || grant.sample_name !== PREVIEW_ARCHIVE_SAMPLE_NAME
        || grant.expires_at <= Date.now()) throw new Error('preview-archive-grant-unavailable');
      if (phase === 'claim') {
        if (grant.execution_request_id || grant.session_id) throw new Error('preview-archive-grant-replayed');
        store.db.prepare('UPDATE preview_archive_summary_grants SET execution_request_id=?,session_id=? WHERE handoff_id=? AND execution_request_id IS NULL AND session_id IS NULL')
          .run(requestId, sessionId, handoffId);
      } else if (phase === 'create' || phase === 'prompt') {
        if (grant.execution_request_id !== requestId || grant.session_id !== sessionId) throw new Error('preview-archive-session-binding-changed');
      }
      return grant.permission_request_id;
    },
    proveExecutionScope(evidence) {
      const grant = store.db.prepare('SELECT * FROM preview_archive_summary_grants WHERE handoff_id=? AND permission_request_id=?')
        .get(evidence.handoffId, evidence.permissionRequestId);
      const handoff = store.getHandoff(evidence.handoffId);
      const expectedScope = { handoffId: evidence.handoffId, tools: ['project_files'], directories: SAMPLE_SCOPE, domains: [], sideEffects: ['read_only'], terminalCommands: [] };
      if (!grant || !handoff || grant.expires_at <= Date.now() || grant.runner_id !== PREVIEW_ARCHIVE_RUNNER_ID
        || grant.sample_name !== PREVIEW_ARCHIVE_SAMPLE_NAME || handoff.goal !== HANDOFF_GOAL
        || handoff.agentId !== ARCHIVE_AGENT_ID || handoff.cardId !== ARCHIVE_CARD_ID
        || handoff.requestId !== grant.request_id || handoff.snapshot?.agent?.id !== ARCHIVE_AGENT_ID
        || handoff.snapshot?.card?.id !== ARCHIVE_CARD_ID || handoff.snapshot?.temporaryAssignment
        || JSON.stringify(evidence.scope) !== JSON.stringify(expectedScope)
        || (evidence.phase !== 'queue' && (grant.execution_request_id !== evidence.requestId || grant.session_id !== evidence.sessionId))) {
        throw new Error('preview-archive-scope-mismatch');
      }
      return {
        authorizationVerified: true, isolationApplied: true, phase: evidence.phase,
        handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: grant.permission_request_id, scopeSignature: evidence.scopeSignature,
        authorizationRef: grant.authorization_ref, expiresAt: grant.expires_at, runnerId: grant.runner_id,
      };
    },
  };
  store.executionScopeProofAdapter = adapter;
  return adapter;
}

export function createPreviewArchiveSummaryHandoff({ store, executor, runner }) {
  if (!store || !executor || !runner || runner.runnerId !== PREVIEW_ARCHIVE_RUNNER_ID) throw new Error('preview-archive-summary-unavailable');
  installPreviewArchiveSummaryProof(store);
  return async (input) => {
    if (!input || Object.keys(input).length !== 1 || typeof input.requestId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId)) throw new Error('preview-archive-request-id-invalid');
    const existing = store.db.prepare('SELECT handoff_id FROM preview_archive_summary_grants WHERE request_id=?').get(input.requestId);
    if (existing) return store.getHandoff(existing.handoff_id);
    const unresolved = store.db.prepare(`SELECT g.handoff_id FROM preview_archive_summary_grants g JOIN workbench_handoffs h ON h.id=g.handoff_id
      WHERE h.execution_status IN ('pending','starting','running','interrupted') ORDER BY h.created_at DESC LIMIT 1`).get();
    if (unresolved) return store.getHandoff(unresolved.handoff_id);
    const card = store.getCard(ARCHIVE_CARD_ID);
    const agent = store.listAgents().find((item) => item.id === ARCHIVE_AGENT_ID && item.status === 'enabled');
    if (!card || !agent || card.responsibleAgentId !== ARCHIVE_AGENT_ID) throw new Error('preview-archive-default-assignment-unavailable');
    store.requireEligibleAgent(ARCHIVE_AGENT_ID, card.projectName);
    const handoff = store.createHandoff({ requestId: input.requestId, goal: HANDOFF_GOAL, cardId: card.id, agentId: ARCHIVE_AGENT_ID });
    const scope = { handoffId: handoff.id, tools: ['project_files'], directories: SAMPLE_SCOPE, domains: [], sideEffects: ['read_only'] };
    const permission = store.createExecutionPermissionRequest(scope);
    const expiresAt = Date.now() + AUTH_TTL_MS;
    store.transaction(() => store.db.prepare(`INSERT INTO preview_archive_summary_grants
      (request_id,handoff_id,permission_request_id,runner_id,sample_name,authorization_ref,expires_at)
      VALUES (?,?,?,?,?,?,?)`).run(input.requestId, handoff.id, permission.id, runner.runnerId, PREVIEW_ARCHIVE_SAMPLE_NAME, `preview-click:${input.requestId}`, expiresAt));
    return executor.start(handoff.id);
  };
}

export function previewArchiveSummaryState(store, requestId = null) {
  const row = requestId
    ? store.db.prepare('SELECT * FROM preview_archive_summary_grants WHERE request_id=?').get(requestId)
    : store.db.prepare('SELECT * FROM preview_archive_summary_grants ORDER BY rowid DESC LIMIT 1').get();
  if (!row) return null;
  const handoff = store.getHandoff(row.handoff_id);
  return { requestId: row.request_id, handoffId: row.handoff_id, sampleName: row.sample_name, status: handoff?.execution?.status ?? 'missing', summary: handoff?.execution?.result?.summary ?? null };
}

export function refreshPreviewArchiveSummary({ store, executor }, input) {
  if (!input || Object.keys(input).length !== 1 || typeof input.requestId !== 'string') throw new Error('preview-archive-request-id-invalid');
  const grant = store.db.prepare('SELECT handoff_id FROM preview_archive_summary_grants WHERE request_id=?').get(input.requestId);
  if (!grant) throw new Error('preview-archive-task-not-found');
  return executor.refresh(grant.handoff_id);
}
