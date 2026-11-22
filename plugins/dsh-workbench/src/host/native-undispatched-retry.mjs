import { createHash, randomUUID } from 'node:crypto';
import { createEventCollector } from './execution.mjs';

const TABLE = 'workbench_native_undispatched_retry_receipts';
const DENIAL_CODES = new Set(['native-text-model-request-not-authorized', 'native-text-model-route-not-authorized']);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createUndispatchedTerminalVerifier({ sessionController } = {}) {
  if (typeof sessionController?.follow !== 'function') throw new Error('native-retry-history-unavailable');
  return async ({ handoffId, snapshot, execution }) => {
    const controller = new AbortController();
    const iterator = sessionController.follow({ address: { kind: 'session', sessionId: execution.sessionId } }, controller.signal)[Symbol.asyncIterator]();
    let first;
    try { first = await iterator.next(); }
    finally { controller.abort(); try { await iterator.return?.(); } catch {} }
    const page = first?.value;
    if (first?.done || page?.type !== 'snapshot' || page.hasMore === true || !Number.isSafeInteger(page.cursor)
      || page.cursor < 0 || !Array.isArray(page.records) || page.records.length > 200) throw new Error('native-retry-complete-short-history-required');
    const events = page.records.map((record) => record.event).sort((a, b) => a.seq - b.seq);
    if (events.length !== page.cursor + 1 || events.some((event, index) => event?.seq !== index)) {
      throw new Error('native-retry-history-gap-or-duplicate');
    }
    let failure = null;
    let terminalSeq = null;
    let otherOutcome = false;
    const collect = createEventCollector({ requestId: execution.requestId, snapshot,
      fail: async (_message, diagnostic) => { failure = diagnostic; },
      complete: async () => { otherOutcome = true; }, interrupt: async () => { otherOutcome = true; } });
    for (const event of events) {
      if (await collect(event)) { terminalSeq = event.seq; break; }
    }
    const errorCode = failure?.internalNativeError ?? failure?.code;
    if (otherOutcome || failure?.reasonKind !== 'error' || !DENIAL_CODES.has(errorCode)
      || terminalSeq !== page.cursor || events.at(-1)?.type !== 'turn/end') {
      throw new Error('native-retry-explicit-admission-denial-proof-required');
    }
    return { sessionId: execution.sessionId, requestId: execution.requestId, terminalReason: 'error',
      errorCode, terminalSeq, sourceEvidenceDigest: digest({ handoffId, sessionId: execution.sessionId,
        requestId: execution.requestId, cursor: page.cursor, events }) };
  };
}

// Preparing another attempt never issues a grant, queues work, or changes the old Session.
export function createNativeUndispatchedRetry({ store, verifyTerminal, isOwnerAction = () => false, now = Date.now } = {}) {
  if (!store?.db || typeof store.transaction !== 'function' || typeof store.getHandoff !== 'function'
    || typeof verifyTerminal !== 'function') throw new Error('native-retry-dependencies-invalid');
  store.db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    receipt_id TEXT PRIMARY KEY,
    handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id),
    preview_digest TEXT NOT NULL UNIQUE,
    previous_execution_json TEXT NOT NULL,
    previous_queue_json TEXT NOT NULL,
    previous_choice_json TEXT,
    previous_binding_json TEXT NOT NULL,
    previous_session_record_json TEXT NOT NULL,
    terminal_evidence_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT`);
  function owner() { if (isOwnerAction() !== true) throw new Error('native-retry-owner-required'); }
  function current(handoffId) {
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.execution?.status !== 'failed' || handoff.execution.result != null
      || handoff.execution.sourceId != null || !handoff.execution.sessionId || !handoff.execution.requestId) {
      throw new Error('native-retry-failed-native-task-required');
    }
    if (store.getExecutionSourceId(handoffId, handoff.execution.requestId, handoff.execution.sessionId) !== null) {
      throw new Error('native-retry-execution-source-unsupported');
    }
    if (store.hasCurrentOsExecutionGrant?.(handoffId)) throw new Error('native-retry-os-grant-unsupported');
    const binding = store.db.prepare('SELECT * FROM workbench_agent_session_bindings WHERE employee_id=? AND task_id=?').get(handoff.agentId, handoffId);
    const sessionRecord = store.db.prepare('SELECT * FROM workbench_agent_session_records WHERE session_id=?').get(handoff.execution.sessionId);
    if (!binding || binding.session_id !== handoff.execution.sessionId || !Number.isSafeInteger(binding.binding_version)
      || !sessionRecord || sessionRecord.task_id !== handoffId || sessionRecord.employee_id !== handoff.agentId) {
      throw new Error('native-retry-original-session-binding-required');
    }
    if (handoff.snapshot?.purpose === 'query' || handoff.snapshot?.temporaryAssignment
      || store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()
        && store.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId)) {
      throw new Error('native-retry-specialized-task-unsupported');
    }
    const queue = store.db.prepare('SELECT * FROM workbench_execution_queue WHERE handoff_id=?').get(handoffId);
    if (queue?.state !== 'done') throw new Error('native-retry-terminal-queue-required');
    const grants = store.db.prepare(`SELECT authorization_id,model_requests,revoked_at,expires_at
      FROM workbench_native_text_authorizations WHERE handoff_id=? ORDER BY authorization_id`).all(handoffId);
    if (!grants.length || grants.some((grant) => grant.model_requests !== 0
      || grant.revoked_at === null && grant.expires_at > now())) throw new Error('native-retry-unused-inactive-grants-required');
    if (store.db.prepare('SELECT 1 FROM workbench_native_model_usage_receipts WHERE handoff_id=? LIMIT 1').get(handoffId)) {
      throw new Error('native-retry-dispatch-receipt-present');
    }
    if (store.db.prepare(`SELECT 1 FROM workbench_handoffs WHERE execution_session_id=?
      AND execution_status IN ('starting','running','interrupted') LIMIT 1`).get(handoff.execution.sessionId)) {
      throw new Error('native-retry-session-not-terminal');
    }
    const choice = store.db.prepare('SELECT * FROM workbench_managed_session_execution_choices WHERE handoff_id=?').get(handoffId) ?? null;
    if (choice?.mode === 'reuse') throw new Error('native-retry-reused-session-unsupported');
    return { handoffId, employeeId: handoff.agentId, snapshot: handoff.snapshot, execution: handoff.execution,
      queue, choice, grants, binding, sessionRecord };
  }
  async function preview(handoffId) {
    owner();
    const before = current(handoffId);
    const evidence = await verifyTerminal(before);
    if (evidence?.sessionId !== before.execution.sessionId || evidence?.requestId !== before.execution.requestId
      || evidence?.terminalReason !== 'error' || !DENIAL_CODES.has(evidence?.errorCode)
      || !Number.isSafeInteger(evidence?.terminalSeq) || evidence.terminalSeq < 0
      || !/^[a-f0-9]{64}$/.test(evidence?.sourceEvidenceDigest ?? '')) {
      throw new Error('native-retry-explicit-admission-denial-proof-required');
    }
    if (digest(current(handoffId)) !== digest(before)) throw new Error('native-retry-state-changed');
    return { ...before, terminalEvidence: evidence, previewDigest: digest({ before, evidence }),
      nextStep: 'Requires a new Native grant and explicit new Session selection; preparation does not start execution.' };
  }
  async function prepare(input) {
    owner();
    if (!input || Object.keys(input).sort().join(',') !== 'expectedPreviewDigest,handoffId,reviewed'
      || input.reviewed !== true || !/^[a-f0-9]{64}$/.test(input.expectedPreviewDigest ?? '')) {
      throw new Error('native-retry-explicit-review-required');
    }
    const previous = store.db.prepare(`SELECT receipt_id,handoff_id FROM ${TABLE} WHERE preview_digest=?`).get(input.expectedPreviewDigest);
    if (previous) {
      if (previous.handoff_id !== input.handoffId) throw new Error('native-retry-receipt-binding-mismatch');
      return { receiptId: previous.receipt_id, handoffId: input.handoffId, alreadyPrepared: true };
    }
    const reviewed = await preview(input.handoffId);
    if (reviewed.previewDigest !== input.expectedPreviewDigest) throw new Error('native-retry-preview-stale');
    return store.transaction(() => {
      if (digest(current(input.handoffId)) !== digest({ handoffId: reviewed.handoffId, employeeId: reviewed.employeeId,
        snapshot: reviewed.snapshot, execution: reviewed.execution, queue: reviewed.queue, choice: reviewed.choice, grants: reviewed.grants,
        binding: reviewed.binding, sessionRecord: reviewed.sessionRecord })) {
        throw new Error('native-retry-state-changed');
      }
      const receiptId = randomUUID();
      store.db.prepare(`INSERT INTO ${TABLE} VALUES (?,?,?,?,?,?,?,?,?,?)`).run(receiptId, input.handoffId,
        reviewed.previewDigest, JSON.stringify(reviewed.execution), JSON.stringify(reviewed.queue),
        reviewed.choice ? JSON.stringify(reviewed.choice) : null, JSON.stringify(reviewed.binding), JSON.stringify(reviewed.sessionRecord),
        JSON.stringify(reviewed.terminalEvidence), new Date(now()).toISOString());
      store.db.prepare('DELETE FROM workbench_execution_queue WHERE handoff_id=? AND state=\'done\'').run(input.handoffId);
      store.db.prepare('DELETE FROM workbench_managed_session_execution_choices WHERE handoff_id=?').run(input.handoffId);
      const changed = store.db.prepare(`UPDATE workbench_handoffs SET execution_status='pending',
        execution_session_id=NULL,execution_request_id=NULL,execution_source_id=NULL,execution_error=NULL,
        execution_diagnostic_json=NULL,execution_model_selection_json=NULL,execution_result_json=NULL,execution_telemetry_json=NULL,
        execution_started_at=NULL,execution_completed_at=NULL,execution_prompt_intent_at=NULL,
        execution_prompt_intent_authorization_id=NULL,execution_prompt_intent_session_id=NULL,execution_prompt_intent_request_id=NULL
        WHERE id=? AND execution_status='failed'`).run(input.handoffId);
      if (Number(changed.changes) !== 1) throw new Error('native-retry-state-changed');
      return { receiptId, handoffId: input.handoffId, alreadyPrepared: false, started: false };
    });
  }
  function history(handoffId) {
    owner();
    if (!store.getHandoff(handoffId)) throw new Error('handoff-not-found');
    return store.db.prepare(`SELECT * FROM ${TABLE} WHERE handoff_id=? ORDER BY created_at,receipt_id`).all(handoffId)
      .map((row) => ({ receiptId: row.receipt_id, handoffId: row.handoff_id, createdAt: row.created_at,
        previewDigest: row.preview_digest,
        previousExecution: JSON.parse(row.previous_execution_json), terminalEvidence: JSON.parse(row.terminal_evidence_json) }));
  }
  return { preview, prepare, history };
}
