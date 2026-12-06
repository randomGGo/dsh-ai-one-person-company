import { createHash, randomUUID } from 'node:crypto';
import { parseExecutionOutput } from './execution.mjs';
import { withinNativeFileContinuationScope } from './dsh-session-settings.mjs';
import { goalWorkflowPlanDigest } from '../shared/goal-workflow-plan.mjs';
import { runtimeCheckpointForRequest } from '../shared/runtime-checkpoint.mjs';
import { stableJsonString as stableJson } from '../shared/stable-json.mjs';

const liveStatuses = ['starting', 'running', 'interrupted'];
const PAGE_SIZE = 200;
const MAX_HISTORY_EVENTS = 20_000;
const RECEIPT_TABLE = 'workbench_owner_task_continuation_receipts';
const RECEIPT_OPEN_INDEX = 'workbench_owner_task_continuation_one_open';
const receiptOpenIndexSql = `CREATE UNIQUE INDEX ${RECEIPT_OPEN_INDEX} ON ${RECEIPT_TABLE}(handoff_id)
  WHERE superseded_by_receipt_id IS NULL AND status IN ('approved','launch_claimed','bound','outcome_unknown')`;
// RC5 SessionEventMap TurnEndReasonMap; forked is excluded because the request left this session's task scope.
const TERMINAL_TURN_REASONS = new Set(['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted']);

const schemaSql = `CREATE TABLE IF NOT EXISTS ${RECEIPT_TABLE} (
  receipt_id TEXT PRIMARY KEY,
  handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id),
  employee_id TEXT NOT NULL,
  from_session_id TEXT NOT NULL,
  from_request_id TEXT NOT NULL,
  binding_version INTEGER NOT NULL,
  park_version INTEGER,
  terminal_seq INTEGER NOT NULL,
  terminal_reason TEXT NOT NULL,
  terminal_turn_json TEXT NOT NULL,
  snapshot_cursor INTEGER NOT NULL,
  source_evidence_digest TEXT NOT NULL,
  checkpoint_version INTEGER NOT NULL,
  packet_version INTEGER NOT NULL,
  summary_digest TEXT NOT NULL,
  packet_json TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  original_result_reviewed INTEGER NOT NULL DEFAULT 0 CHECK(original_result_reviewed IN (0,1)),
  authorization_id TEXT NOT NULL,
  authorization_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('approved','cancelled','launch_claimed','bound','started','outcome_unknown')),
  target_session_id TEXT,
  target_request_id TEXT,
  superseded_by_receipt_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_owner_task_continuation_result_receipts (
  receipt_id TEXT PRIMARY KEY,
  handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id),
  employee_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  terminal_seq INTEGER NOT NULL,
  terminal_reason TEXT NOT NULL,
  terminal_turn_json TEXT NOT NULL,
  snapshot_cursor INTEGER NOT NULL,
  source_evidence_digest TEXT NOT NULL,
  original_turn_digest TEXT NOT NULL,
  result_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(handoff_id,request_id)
) STRICT;
`;

function digest(value) { return createHash('sha256').update(stableJson(value), 'utf8').digest('hex'); }
function routeDigest(provider, model) { return createHash('sha256').update(JSON.stringify({ provider, model }), 'utf8').digest('hex'); }
function validId(value) { return typeof value === 'string' && value.trim().length > 0 && value.length <= 200; }
function normalizeSql(value) { return String(value ?? '').replace(/\s+/g, ' ').trim(); }

function decodeReceipt(row) {
  if (!row) return null;
  return {
    receiptId: row.receipt_id, handoffId: row.handoff_id, employeeId: row.employee_id,
    fromSessionId: row.from_session_id, fromRequestId: row.from_request_id,
    expectedBindingVersion: Number(row.binding_version), parkVersion: row.park_version === null ? null : Number(row.park_version),
    terminalSeq: Number(row.terminal_seq), terminalReason: row.terminal_reason, terminalTurn: JSON.parse(row.terminal_turn_json),
    snapshotCursor: Number(row.snapshot_cursor), sourceEvidenceDigest: row.source_evidence_digest,
    checkpointVersion: Number(row.checkpoint_version), packetVersion: Number(row.packet_version),
    summaryDigest: row.summary_digest, resumePacket: JSON.parse(row.packet_json), ownerActorId: row.owner_actor_id,
    authorizationId: row.authorization_id, authorization: JSON.parse(row.authorization_json),
    originalResultReviewed: row.original_result_reviewed === 1,
    status: row.status, targetSessionId: row.target_session_id, targetRequestId: row.target_request_id,
    supersededByReceiptId: row.superseded_by_receipt_id ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function createTaskContinuationService({ store, sessionController, agentRegistry, contextGovernance,
  nativeSessionSettings = null, inspectManualFileSession = null, isOwnerAction, authorizeOwnerContinuation, startOwnerApprovedContinuation, onOriginalResultCaptured = async () => {}, now = Date.now } = {}) {
  if (!store?.db?.exec || !store.db.prepare || typeof store.getHandoff !== 'function'
    || typeof store.getAgentSessionState !== 'function' || typeof store.getExecutionSettings !== 'function'
    || typeof store.getExecutionSlotPark !== 'function' || typeof store.getExecutionSourceId !== 'function'
    || typeof store.listAgentSessionUsages !== 'function' || typeof sessionController?.follow !== 'function'
    || typeof sessionController?.page !== 'function' || typeof contextGovernance?.get !== 'function'
    || typeof contextGovernance?.prepareRotation !== 'function' || typeof contextGovernance?.readResumePacket !== 'function'
    || typeof isOwnerAction !== 'function' || typeof authorizeOwnerContinuation !== 'function'
    || typeof startOwnerApprovedContinuation !== 'function' || typeof onOriginalResultCaptured !== 'function' || typeof now !== 'function') {
    throw new Error('task-continuation-dependencies-invalid');
  }
  store.db.exec(schemaSql);
  const receiptColumns = new Set(store.db.prepare(`PRAGMA table_info(${RECEIPT_TABLE})`).all().map((column) => column.name));
  if (!receiptColumns.has('superseded_by_receipt_id')) {
    store.db.exec(`ALTER TABLE ${RECEIPT_TABLE} ADD COLUMN superseded_by_receipt_id TEXT`);
  }
  const currentOpenIndex = store.db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?")
    .get(RECEIPT_OPEN_INDEX)?.sql ?? null;
  if (!currentOpenIndex) {
    store.db.exec(receiptOpenIndexSql);
  } else if (normalizeSql(currentOpenIndex) !== normalizeSql(receiptOpenIndexSql)) {
    store.transaction(() => {
      store.db.exec(`DROP INDEX ${RECEIPT_OPEN_INDEX}`);
      store.db.exec(receiptOpenIndexSql);
    });
  }

  function owner(action, handoffId) {
    const context = isOwnerAction({ action, handoffId });
    if (!context || context.authorized !== true || !validId(context.actorId)) throw new Error('task-continuation-owner-required');
    return context;
  }

  function receiptRow(receiptId) {
    return store.db.prepare(`SELECT * FROM ${RECEIPT_TABLE} WHERE receipt_id=?`).get(receiptId) ?? null;
  }

  function getReceipt(receiptId) {
    return decodeReceipt(receiptRow(receiptId));
  }

  function latestOpenReceipt(handoffId) {
    return decodeReceipt(store.db.prepare(`SELECT * FROM ${RECEIPT_TABLE} WHERE handoff_id=? AND superseded_by_receipt_id IS NULL
      AND status IN ('approved','launch_claimed','bound','outcome_unknown') ORDER BY created_at DESC LIMIT 1`).get(handoffId));
  }

  function assertNativeInterrupted(handoffId) {
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.execution?.status !== 'interrupted' || !validId(handoff.agentId)
      || !validId(handoff.execution.sessionId) || !validId(handoff.execution.requestId)) throw new Error('task-continuation-task-not-interrupted');
    if (handoff.execution.result !== null && handoff.execution.result !== undefined) throw new Error('task-continuation-interrupted-result-present');
    if (store.getExecutionSourceId(handoffId, handoff.execution.requestId, handoff.execution.sessionId) !== null) {
      throw new Error('task-continuation-execution-source-unsupported');
    }
    const bindings = store.getAgentSessionState({ employeeId: handoff.agentId, taskId: handoffId })
      .filter((item) => item?.isCurrent === true);
    if (bindings.length !== 1 || bindings[0].handoffId !== handoffId || bindings[0].employeeId !== handoff.agentId
      || bindings[0].sessionId !== handoff.execution.sessionId || !Number.isSafeInteger(bindings[0].bindingVersion)) {
      throw new Error('task-continuation-binding-invalid');
    }
    const { sessionId } = handoff.execution;
    const usages = store.listAgentSessionUsages(undefined, { sessionId, statuses: liveStatuses })
      .filter((item) => item.sessionId === sessionId && liveStatuses.includes(item.status));
    if (usages.some((item) => item.taskId !== handoffId || item.requestId !== handoff.execution.requestId
      || item.employeeId !== handoff.agentId)) throw new Error('task-continuation-session-has-other-live-usage');
    const park = store.getExecutionSlotPark(handoffId);
    if (park && (park.sessionId !== handoff.execution.sessionId || park.requestId !== handoff.execution.requestId
      || park.status !== 'parked' && park.status !== 'reclaimed')) throw new Error('task-continuation-park-binding-invalid');
    return { handoff, binding: bindings[0], park };
  }

  function assertNativeGoalWorkflowControlledWait(handoffId) {
    const handoff = store.getHandoff(handoffId);
    const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
    const decision = task && store.db.prepare(`SELECT * FROM workbench_goal_workflow_decisions
      WHERE task_handoff_id=? AND task_request_id=? AND source_execution_request_id=? AND session_id=?
        AND status IN ('pending_user','answered') ORDER BY version DESC LIMIT 1`)
      .get(handoffId, task.request_id, handoff?.execution?.requestId, handoff?.execution?.sessionId);
    let persistedWait = null;
    try { persistedWait = decision?.controlled_wait_json ? JSON.parse(decision.controlled_wait_json) : null; } catch {}
    const hostReceipt = persistedWait?.hostReceipt ?? persistedWait;
    const parent = task && store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(task.grant_id);
    const plan = parent && store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(parent.root_handoff_id);
    const root = parent && store.getHandoff(parent.root_handoff_id);
    const queue = store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(handoffId);
    const openReceipt = queue?.state === 'claimed'
      ? store.db.prepare(`SELECT authorization_json FROM ${RECEIPT_TABLE} WHERE handoff_id=? AND from_session_id=? AND from_request_id=?
        AND status='launch_claimed' AND superseded_by_receipt_id IS NULL ORDER BY created_at DESC LIMIT 1`)
        .get(handoffId, handoff?.execution?.sessionId, handoff?.execution?.requestId) : null;
    let openRecovery = null;
    try { openRecovery = JSON.parse(openReceipt?.authorization_json ?? 'null')?.goalWorkflowRecovery ?? null; } catch {}
    const answer = decision?.answer_json ? JSON.parse(decision.answer_json) : null;
    if (!handoff || handoff.execution?.status !== 'failed' || handoff.execution?.result != null
      || !task || task.role !== 'executor' || !['running','failed','queued'].includes(task.status)
      || !decision || decision.status === 'answered' && answer?.effect !== 'continue'
      || !parent || !root || !plan
      || hostReceipt?.kind !== 'native-finalizer-limit-v1' || !validId(hostReceipt.attemptId)
      || hostReceipt.decisionId !== decision.decision_id || hostReceipt.decisionVersion !== (persistedWait.sourceDecisionVersion ?? persistedWait.decisionVersion)
      || hostReceipt.rootHandoffId !== parent.root_handoff_id || hostReceipt.grantId !== decision.source_grant_id
      || hostReceipt.planDigest !== parent.plan_digest || hostReceipt.taskRequestId !== task.request_id
      || hostReceipt.handoffId !== handoffId || hostReceipt.employeeId !== handoff.agentId
      || hostReceipt.authorizationId !== decision.source_authorization_id || hostReceipt.sessionId !== handoff.execution.sessionId
      || hostReceipt.sourceExecutionRequestId !== handoff.execution.requestId
      || hostReceipt.sourceModelRequestBaseline !== decision.source_model_request_baseline
      || hostReceipt.deniedAtModelRequest !== decision.source_model_request_baseline + 2
      || !/^[a-f0-9]{64}$/.test(hostReceipt.rootSnapshotDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(hostReceipt.checkpointDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(hostReceipt.remainingDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(hostReceipt.receiptDigest ?? '')
      || ['cancelled','complete'].includes(parent.status)
      || goalWorkflowPlanDigest(JSON.parse(plan.workflow_json)) !== parent.plan_digest
      || decision.plan_digest !== parent.plan_digest || decision.root_handoff_id !== parent.root_handoff_id
      || decision.step_id !== task.step_id || decision.attempt !== task.attempt
      || task.root_handoff_id !== parent.root_handoff_id || parent.grant_id !== decision.grant_id
      || hostReceipt.grantId !== decision.source_grant_id
      || hostReceipt.rootSnapshotDigest !== createHash('sha256').update(JSON.stringify(root.snapshot), 'utf8').digest('hex')
      || hostReceipt.checkpointVersion + 1 > store.db.prepare('SELECT version FROM workbench_context_governance WHERE handoff_id=?').get(handoffId)?.version
      || !(() => {
        const checkpoint = contextGovernance.get(handoffId);
        const sessionHistory = checkpoint?.runtimeSessions?.filter((item) => item.sessionId === handoff.execution.sessionId) ?? [];
        const legacyCheckpoint = sessionHistory.length === 1 && sessionHistory[0].requestId === undefined ? sessionHistory[0] : null;
        const runtime = runtimeCheckpointForRequest(checkpoint, handoff.execution) ?? legacyCheckpoint;
        return runtime?.stage === 'terminal' && (checkpoint.version === hostReceipt.checkpointVersion + 1 || checkpoint.savedBy?.kind === 'owner');
      })()
      || !/^[a-f0-9]{64}$/.test(hostReceipt.checkpointDigest ?? '')
      || hostReceipt.remainingDigest !== createHash('sha256').update(JSON.stringify(JSON.parse(plan.workflow_json).steps?.filter((step) => step.status !== 'accepted')
        .map((step) => ({ id: step.id, status: step.status, attempt: step.attempt }))), 'utf8').digest('hex')
      || (() => { const { receiptDigest, ...base } = hostReceipt; return receiptDigest !== createHash('sha256').update(JSON.stringify(base), 'utf8').digest('hex'); })()
      || queue?.state === 'claimed' && (!openRecovery?.controlledWait || openRecovery.controlledWait.decisionId !== decision.decision_id
        || openRecovery.controlledWait.decisionVersion !== decision.version
        || openRecovery.controlledWait.receiptDigest !== createHash('sha256').update(JSON.stringify(persistedWait), 'utf8').digest('hex'))
      || task.agent_id !== handoff.agentId || handoff.execution.requestId !== decision.source_execution_request_id
      || handoff.execution.sessionId !== decision.session_id || store.getExecutionSourceId(handoffId,
        handoff.execution.requestId, handoff.execution.sessionId) !== null || !['done','claimed'].includes(queue?.state)) {
      throw new Error('task-continuation-goal-workflow-controlled-wait-binding-invalid');
    }
    const bindings = store.getAgentSessionState({ employeeId: handoff.agentId, taskId: handoffId })
      .filter((item) => item?.isCurrent === true);
    if (bindings.length !== 1 || bindings[0].handoffId !== handoffId || bindings[0].employeeId !== handoff.agentId
      || bindings[0].sessionId !== handoff.execution.sessionId || !Number.isSafeInteger(bindings[0].bindingVersion)) {
      throw new Error('task-continuation-binding-invalid');
    }
    const { sessionId } = handoff.execution;
    const usages = store.listAgentSessionUsages(undefined, { sessionId, statuses: liveStatuses })
      .filter((item) => item.sessionId === sessionId && liveStatuses.includes(item.status));
    if (usages.some((item) => item.taskId !== handoffId || item.requestId !== handoff.execution.requestId
      || item.employeeId !== handoff.agentId)) throw new Error('task-continuation-session-has-other-live-usage');
    return { handoff, binding: bindings[0], park: null, decision, hostReceipt };
  }

  function assertNativeCompleted(handoff) {
    if (!handoff || handoff.execution?.status !== 'completed' || !validId(handoff.agentId)
      || !validId(handoff.execution.sessionId) || !validId(handoff.execution.requestId)
      || store.getExecutionSourceId(handoff.id, handoff.execution.requestId, handoff.execution.sessionId) !== null) {
      throw new Error('task-continuation-completed-binding-invalid');
    }
    const { sessionId } = handoff.execution;
    const usages = store.listAgentSessionUsages(undefined, { sessionId, statuses: liveStatuses })
      .filter((item) => item.sessionId === sessionId && liveStatuses.includes(item.status));
    if (usages.some((item) => item.taskId !== handoff.id || item.requestId !== handoff.execution.requestId
      || item.employeeId !== handoff.agentId)) throw new Error('task-continuation-session-has-other-live-usage');
    return handoff;
  }

  async function readHistory(handoff) {
    const sessionId = handoff.execution.sessionId;
    const address = { kind: 'session', sessionId };
    const controller = new AbortController();
    const iterator = sessionController.follow({ address }, controller.signal)[Symbol.asyncIterator]();
    let opening;
    try {
      opening = await iterator.next();
    } finally {
      controller.abort();
      try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
    }
    if (opening?.done || opening.value?.type !== 'snapshot' || !Number.isSafeInteger(opening.value.cursor)
      || opening.value.cursor < 0 || !Array.isArray(opening.value.records)) throw new Error('task-continuation-history-snapshot-invalid');
    const cursor = opening.value.cursor;
    const events = new Map();
    const add = (records, before) => {
      for (const record of records) {
        const event = record?.event;
        if (!Number.isSafeInteger(event?.seq) || event.seq < 0 || event.seq > cursor || (before !== undefined && event.seq >= before)) continue;
        events.set(event.seq, event);
      }
      if (events.size > MAX_HISTORY_EVENTS) throw new Error('task-continuation-history-scan-limit');
    };
    add(opening.value.records);
    let beforeSeq = events.size ? Math.min(...events.keys()) : cursor + 1;
    let hasMore = opening.value.hasMore === true;
    const hasTargetStart = () => {
      const ordered = [...events.values()].sort((a, b) => a.seq - b.seq);
      for (let requestIndex = 0; requestIndex < ordered.length; requestIndex += 1) {
        const event = ordered[requestIndex];
        if (event.type !== 'user/message' || event.data?.source?.kind !== 'user'
          || event.data.source.rpcId !== handoff.execution.requestId) continue;
        for (let startIndex = requestIndex - 1; startIndex >= 0; startIndex -= 1) {
          const start = ordered[startIndex];
          if (start.type !== 'turn/start') continue;
          const target = start.data?.turn;
          if (target === undefined || target === null) return false;
          const closedBeforeRequest = ordered.slice(startIndex + 1, requestIndex)
            .some((item) => item.type === 'turn/end' && stableJson(item.data?.turn) === stableJson(target));
          if (!closedBeforeRequest) return true;
        }
        return false;
      }
      return false;
    };
    while (!hasTargetStart() && hasMore) {
      const page = await sessionController.page({ address, throughSeq: cursor, beforeSeq, maxMessages: PAGE_SIZE });
      if (!Array.isArray(page?.records) || page.records.length === 0) throw new Error('task-continuation-history-cursor-stalled');
      const previousBefore = beforeSeq;
      add(page.records, previousBefore);
      const seqs = page.records.map((record) => record?.event?.seq).filter((seq) => Number.isSafeInteger(seq) && seq < previousBefore);
      const next = seqs.length ? Math.min(...seqs) : null;
      if (next === null || next >= previousBefore) throw new Error('task-continuation-history-cursor-stalled');
      beforeSeq = next;
      hasMore = page.hasMore === true;
    }
    const ordered = [...events.values()].sort((a, b) => a.seq - b.seq);
    if (!ordered.length || Math.max(...ordered.map((event) => event.seq)) !== cursor || !hasTargetStart()) {
      throw new Error('task-continuation-history-cursor-incomplete');
    }
    const requestIndex = ordered.findIndex((event) => event.type === 'user/message'
      && event.data?.source?.kind === 'user' && event.data.source.rpcId === handoff.execution.requestId);
    const startIndex = ordered.slice(0, requestIndex).map((event, index) => ({ event, index }))
      .filter(({ event }) => event.type === 'turn/start').map(({ index }) => index).at(-1);
    if (!Number.isSafeInteger(startIndex)) throw new Error('task-continuation-turn-start-unavailable');
    return { cursor, events: ordered.slice(startIndex) };
  }

  async function terminalEvidence(handoff) {
    const liveAgent = agentRegistry.get(handoff.execution.sessionId);
    if (liveAgent) {
      if (liveAgent.id !== handoff.execution.sessionId || liveAgent.session?.id !== handoff.execution.sessionId
        || typeof liveAgent.whenIdle !== 'function' || agentRegistry.get(handoff.execution.sessionId) !== liveAgent) {
        throw new Error('task-continuation-live-agent-state-unknown');
      }
      await liveAgent.whenIdle();
      if (agentRegistry.get(handoff.execution.sessionId) !== liveAgent) throw new Error('task-continuation-live-agent-changed');
    }
    const { cursor, events } = await readHistory(handoff);
    const ordered = [...events].sort((left, right) => left.seq - right.seq);
    const turns = new Map();
    const requests = new Map();
    let active = null;
    for (const event of events) {
      if (event.type === 'turn/start') {
        const turn = event.data?.turn;
        if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || active !== null) throw new Error('task-continuation-overlapping-turns');
        active = turn;
        turns.set(stableJson(turn), { turn: String(turn), startSeq: event.seq, endSeq: null, reason: null, requestIds: [] });
      } else if (event.type === 'user/message' && event.data?.source?.kind === 'user' && active !== null) {
        const turn = turns.get(stableJson(active));
        const requestId = event.data.source.rpcId;
        if (!validId(requestId)) throw new Error('task-continuation-user-request-id-invalid');
        turn.requestIds.push({ requestId, seq: event.seq });
        requests.set(requestId, (requests.get(requestId) ?? 0) + 1);
      } else if (event.type === 'turn/end') {
        if (active === null || stableJson(event.data?.turn) !== stableJson(active)) throw new Error('task-continuation-turn-end-mismatch');
        const turn = turns.get(stableJson(active));
        turn.endSeq = event.seq;
        turn.reason = event.data?.reason?.kind ?? null;
        if (!TERMINAL_TURN_REASONS.has(turn.reason)) throw new Error('task-continuation-turn-end-reason-unsupported');
        active = null;
      }
    }
    if (active !== null) throw new Error('task-continuation-live-turn-unknown');
    const matches = [...turns.values()].filter((turn) => turn.requestIds.some((item) => item.requestId === handoff.execution.requestId));
    if (matches.length !== 1) throw new Error('task-continuation-request-turn-ambiguous');
    const turn = matches[0];
    if (turn.requestIds.length !== 1 || requests.get(handoff.execution.requestId) !== 1
      || turn.endSeq === null || !TERMINAL_TURN_REASONS.has(turn.reason) || turn.endSeq > cursor) {
      throw new Error('task-continuation-request-terminal-unknown');
    }
    const publicEvents = events.map(({ seq, type, data }) => ({
      seq, type,
      turn: data?.turn ?? null,
      requestId: type === 'user/message' ? data?.source?.rpcId ?? null : null,
      terminalReason: type === 'turn/end' ? data?.reason?.kind ?? null : null,
      terminalErrorCode: type === 'turn/end' && typeof data?.reason?.error?.code === 'string' ? data.reason.error.code : null,
    }));
    const terminalEvent = ordered.find((event) => event.type === 'turn/end' && String(event.data?.turn) === turn.turn);
    let originalTurnText = ordered.slice(
      ordered.findIndex((event) => event.type === 'turn/start' && String(event.data?.turn) === turn.turn) + 1,
      ordered.findIndex((event) => event.type === 'turn/end' && String(event.data?.turn) === turn.turn),
    ).filter((event) => event.type === 'assistant/message' && String(event.data?.turn) === turn.turn)
      .flatMap((event) => Array.isArray(event.data?.message?.content) ? event.data.message.content : [])
      .filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('');
    let structuredResult = null;
    if (turn.reason === 'completed') {
      try { structuredResult = parseExecutionOutput(originalTurnText, handoff.snapshot); } catch { structuredResult = null; }
    }
    return { cursor, terminalSeq: turn.endSeq, terminalReason: turn.reason, terminalTurn: turn.turn,
      sourceEvidenceDigest: digest({ handoffId: handoff.id, sessionId: handoff.execution.sessionId,
        requestId: handoff.execution.requestId, cursor, events: publicEvents, originalTurnDigest: digest(originalTurnText) }),
      originalTurnText, originalTurnDigest: digest(originalTurnText), structuredResult,
      terminalErrorCode: typeof terminalEvent?.data?.reason?.error?.code === 'string' ? terminalEvent.data.reason.error.code : null };
  }

  async function currentEvidence(handoffId, { packetVersion = null } = {}) {
    const existingHandoff = store.getHandoff(handoffId);
    const readCapture = (requestId) => store.db.prepare(`SELECT * FROM workbench_owner_task_continuation_result_receipts WHERE handoff_id=? AND request_id=?`)
      .get(handoffId, requestId);
    let captured = existingHandoff?.execution?.status === 'completed' ? readCapture(existingHandoff.execution.requestId) : null;
    const completed = !captured && existingHandoff?.execution?.status === 'completed' ? assertNativeCompleted(existingHandoff) : null;
    let controlledWait = null;
    if (!captured && !completed && existingHandoff?.execution?.status === 'failed') {
      controlledWait = assertNativeGoalWorkflowControlledWait(handoffId);
    }
    const interrupted = captured || completed || controlledWait ? null : assertNativeInterrupted(handoffId);
    const handoff = captured ? existingHandoff : completed ?? controlledWait?.handoff ?? interrupted.handoff;
    const binding = captured || controlledWait ? (captured ? store.getAgentSessionState({ employeeId: handoff.agentId, taskId: handoffId })
      .find((item) => item?.isCurrent === true) : controlledWait.binding) : interrupted?.binding ?? null;
    const park = interrupted?.park ?? null;
    const evidence = await terminalEvidence(handoff);
    if (controlledWait && evidence.terminalReason !== 'error') {
      throw new Error('task-continuation-goal-workflow-terminal-proof-mismatch');
    }
    if (controlledWait) {
      evidence.controlledWait = true;
      evidence.controlledWaitReceipt = controlledWait.hostReceipt;
    }
    // Another check may have saved this exact request while Session history was being read.
    if (!captured && evidence.structuredResult) captured = readCapture(handoff.execution.requestId);
    if (captured) {
      const completedHandoff = store.getHandoff(handoffId);
      if (captured.session_id !== handoff.execution.sessionId || captured.employee_id !== handoff.agentId
        || captured.request_id !== handoff.execution.requestId || captured.terminal_seq !== evidence.terminalSeq
        || captured.snapshot_cursor !== evidence.cursor || captured.source_evidence_digest !== evidence.sourceEvidenceDigest
        || captured.original_turn_digest !== evidence.originalTurnDigest
        || completedHandoff?.execution.status !== 'completed' || completedHandoff.agentId !== captured.employee_id
        || completedHandoff.execution.sessionId !== captured.session_id || completedHandoff.execution.requestId !== captured.request_id
        || captured.result_digest !== createHash('sha256').update(JSON.stringify(completedHandoff.execution.result), 'utf8').digest('hex')) {
        throw new Error('task-continuation-captured-result-binding-stale');
      }
      store.retireContinuationApprovalForCapturedResult(captured.receipt_id);
      await onOriginalResultCaptured({ handoff: completedHandoff, evidence, result: completedHandoff.execution.result, resultReceiptId: captured.receipt_id });
      const error = new Error('task-continuation-original-result-found');
      error.originalResult = { receiptId: captured.receipt_id, handoffId, result: completedHandoff.execution.result,
        terminalSeq: evidence.terminalSeq, terminalReason: evidence.terminalReason, terminalTurn: evidence.terminalTurn,
        snapshotCursor: evidence.cursor, sourceEvidenceDigest: evidence.sourceEvidenceDigest };
      throw error;
    }
    if (evidence.terminalReason === 'completed' && evidence.structuredResult) {
      const resultReceiptId = randomUUID();
      const managedSession = store.getManagedSessionReuseForHandoff?.(handoffId) ?? null;
      const resultReceipt = { receiptId: resultReceiptId, handoffId, employeeId: handoff.agentId, sessionId: handoff.execution.sessionId,
        requestId: handoff.execution.requestId, terminalSeq: evidence.terminalSeq, terminalReason: evidence.terminalReason,
        terminalTurn: evidence.terminalTurn, snapshotCursor: evidence.cursor, sourceEvidenceDigest: evidence.sourceEvidenceDigest,
        originalTurnDigest: evidence.originalTurnDigest,
        managedSessionRecovery: managedSession ? { assignmentId: managedSession.assignmentId, grantId: managedSession.grantId,
          nativeAuthorizationId: managedSession.targetNativeAuthorizationId } : null };
      const recovered = store.completeHandoffExecution(handoffId, handoff.execution.sessionId, evidence.structuredResult,
        handoff.execution.requestId, { ownerReviewedSourceEvidence: resultReceipt });
      await onOriginalResultCaptured({ handoff: recovered, evidence, result: recovered.execution.result,
        resultReceiptId });
      const error = new Error('task-continuation-original-result-found');
      error.originalResult = { receiptId: resultReceiptId, handoffId, result: recovered.execution.result,
        terminalSeq: evidence.terminalSeq, terminalReason: evidence.terminalReason, terminalTurn: evidence.terminalTurn,
        snapshotCursor: evidence.cursor, sourceEvidenceDigest: evidence.sourceEvidenceDigest };
      throw error;
    }
    if (park && (park.terminalSeq !== evidence.terminalSeq || stableJson(park.terminalTurn) !== stableJson(evidence.terminalTurn))) {
      throw new Error('task-continuation-park-terminal-mismatch');
    }
    const checkpoint = contextGovernance.get(handoffId);
    if (!checkpoint || !Number.isSafeInteger(checkpoint.version)) throw new Error('task-continuation-checkpoint-missing');
    const sourceSessionId = handoff.execution.sessionId;
    const choice = store.getManagedSessionExecutionChoice?.(handoffId);
    if (choice?.nativeSessionSettingsInvalid) throw new Error('managed-session-native-settings-invalid');
    const sourceActor = agentRegistry.get(sourceSessionId);
    const nativeReselection = choice?.nativeSessionSettings && (!sourceActor
      || store.hasRequiredSessionGovernanceEvent?.(sourceSessionId) === true
      || store.getAgentSessionSwitchRequests?.({ taskId: handoffId })?.some((request) => request.fromSessionId === sourceSessionId && request.status === 'ready'))
      ? choice : null;
    if (nativeReselection) {
      if (!nativeSessionSettings || choice.mode !== 'new' || choice.choiceSource !== 'owner' || controlledWait) {
        throw new Error('continuation-native-session-settings-reselection-required');
      }
    }
    const fileScope = nativeReselection
      ? store.getOfflineWorkflowFileScope(handoff) ?? store.getNativeFileContinuationScope(handoff) : null;
    if (fileScope?.workflow && sourceActor) throw new Error('continuation-native-session-settings-reselection-required');
    let selectedPacketVersion = packetVersion;
    let preparedDigest = null;
    if (selectedPacketVersion === null) {
      const prepared = await contextGovernance.prepareRotation(handoffId, checkpoint.version);
      if (prepared?.status !== 'ready' || !Number.isSafeInteger(prepared.packetVersion)) {
        throw new Error(prepared?.blockedReason ?? 'task-continuation-resume-packet-not-ready');
      }
      selectedPacketVersion = prepared.packetVersion;
      preparedDigest = prepared.summaryDigest;
    }
    const packet = await contextGovernance.readResumePacket(handoffId, selectedPacketVersion, checkpoint.version);
    const packetBindings = packet?.executionBinding?.sessionBinding?.filter((item) => item?.isCurrent === true) ?? [];
    if (packet?.status !== 'ready' || packet.handoffId !== handoffId
      || packet.executionBinding?.sessionId !== handoff.execution.sessionId
      || packet.executionBinding?.requestId !== handoff.execution.requestId
      || packet.executionBinding?.status !== (controlledWait ? 'failed' : 'interrupted')
      || packet.executionBinding?.resultDigest !== null || packetBindings.length !== 1
      || packetBindings[0].employeeId !== handoff.agentId || packetBindings[0].taskId !== handoffId
      || packetBindings[0].handoffId !== handoffId || packetBindings[0].sessionId !== handoff.execution.sessionId
      || packetBindings[0].bindingVersion !== binding.bindingVersion
      || packet.checkpointVersion !== checkpoint.version || !/^[a-f0-9]{64}$/.test(packet.summaryDigest ?? '')
      || (preparedDigest !== null && packet.summaryDigest !== preparedDigest)) {
      throw new Error(packet?.blockedReason ?? 'task-continuation-resume-packet-binding-invalid');
    }
    const confirmed = controlledWait ? assertNativeGoalWorkflowControlledWait(handoffId) : assertNativeInterrupted(handoffId);
    const latestCheckpoint = contextGovernance.get(handoffId);
    const latestPark = confirmed.park;
    const latestEvidence = await terminalEvidence(confirmed.handoff);
    if (confirmed.binding.bindingVersion !== binding.bindingVersion || confirmed.handoff.execution.sessionId !== handoff.execution.sessionId
      || confirmed.handoff.execution.requestId !== handoff.execution.requestId
      || (latestPark?.version ?? null) !== (park?.version ?? null)
      || latestCheckpoint?.version !== checkpoint.version
      || latestEvidence.cursor !== evidence.cursor || latestEvidence.sourceEvidenceDigest !== evidence.sourceEvidenceDigest) {
      throw new Error('task-continuation-evidence-changed-during-read');
    }
    return { handoff, binding, park, checkpoint, packet, evidence, controlledWait, nativeReselection, fileScope };
  }

  function bindNativeReselection(current, input, authorization, previous = null) {
    const prior = current.nativeReselection;
    if (!prior) {
      if (input || previous) throw new Error('continuation-native-session-settings-changed');
      return null;
    }
    if (!input || Object.keys(input).some(key => !['workspaceId','permissionPreset'].includes(key))
      || !validId(input.workspaceId) || !validId(input.permissionPreset)) {
      throw new Error('continuation-native-session-settings-reselection-required');
    }
    if (Boolean(current.fileScope) !== Boolean(authorization.allowDshFileTools)) {
      throw new Error('continuation-native-file-authorization-required');
    }
    if (authorization.controlledRecovery || authorization.goalWorkflowRecovery && !current.fileScope?.workflow
      || authorization.managedSessionRecovery || authorization.managedSessionRotation) {
      throw new Error('continuation-native-file-scope-reselection-unavailable');
    }
    const { workspaceTitle, ...settings } = nativeSessionSettings.bind(input);
    if (settings.presetSpec.sandbox === 'danger-full-access') throw new Error('continuation-native-full-access-unavailable');
    if (current.fileScope && (!withinNativeFileContinuationScope(current.fileScope.settings, settings)
      || authorization.allowArchiveExcerpts && authorization.archiveScopeDigest !== current.fileScope.archiveScopeDigest
      || (!current.fileScope.workflow && inspectManualFileSession?.(current.handoff.id, settings)?.issue))) {
      throw new Error('continuation-native-file-selection-outside-scope');
    }
    if (current.fileScope?.workflow) {
      const frozen = current.fileScope.settings;
      if (stableJson(authorization.goalWorkflowRecovery?.fileTools?.selection ?? null) !== stableJson(frozen)
        || settings.workspaceId !== frozen.workspaceId || settings.workspacePath !== frozen.workspacePath
        || settings.permissionPreset !== frozen.permissionPreset || stableJson(settings.presetSpec) !== stableJson(frozen.presetSpec)) {
        throw new Error('continuation-native-file-selection-outside-scope');
      }
    }
    const bound = { selection: { ...settings, nativeAuthorizationId: authorization.authorizationId },
      sourceSelection: prior.nativeSessionSettings, sourceChosenAt: prior.chosenAt,
      ...(current.fileScope ? { sourceFileAuthorizationId: current.fileScope.sourceAuthorizationId } : {}) };
    if (previous && stableJson(previous) !== stableJson(bound)) throw new Error('continuation-native-session-settings-changed');
    return bound;
  }

  function withNativeReselection(authorization, current, input, previous = null) {
    const nativeReselection = bindNativeReselection(current, input, authorization, previous);
    if (!nativeReselection) return authorization;
    const explicitDataScope = { ...authorization.explicitDataScope, nativeReselectionDigest: digest(nativeReselection) };
    return { ...authorization, nativeReselection, explicitDataScope, scopeDigest: digest(explicitDataScope) };
  }

  function recheckNativeReselection(current, authorization, previous) {
    return withNativeReselection(authorization, current, previous && {
      workspaceId: previous.selection.workspaceId, permissionPreset: previous.selection.permissionPreset,
    }, previous);
  }

  function publicReview(value) {
    return {
      handoffId: value.handoff.id, employeeId: value.handoff.agentId,
      sessionId: value.handoff.execution.sessionId, requestId: value.handoff.execution.requestId,
      bindingVersion: value.binding.bindingVersion, parkVersion: value.park?.version ?? null,
      terminalSeq: value.evidence.terminalSeq, terminalReason: value.evidence.terminalReason, terminalTurn: value.evidence.terminalTurn,
      snapshotCursor: value.evidence.cursor, sourceEvidenceDigest: value.evidence.sourceEvidenceDigest,
      originalTurnText: value.evidence.originalTurnText, originalTurnDigest: value.evidence.originalTurnDigest,
      controlledWait: Boolean(value.controlledWait), controlledWaitReceipt: value.controlledWait?.hostReceipt ?? null,
      originalResultReviewRequired: value.evidence.terminalReason === 'completed',
      checkpointVersion: value.checkpoint.version, packetVersion: value.packet.packetVersion,
      summaryDigest: value.packet.summaryDigest,
      checkpoint: value.packet.checkpoint, archive: value.packet.archive,
    };
  }

  function expectedMatches(expected, review) {
    if (!expected || Object.keys(expected).some((key) => !['bindingVersion','parkVersion','terminalSeq','terminalReason','terminalTurn','snapshotCursor',
      'sourceEvidenceDigest','originalTurnDigest','checkpointVersion','packetVersion','summaryDigest','terminalErrorCode','controlledWait','controlledWaitReceipt'].includes(key))) return false;
    return expected.bindingVersion === review.bindingVersion && expected.parkVersion === review.parkVersion
      && expected.terminalSeq === review.terminalSeq && expected.terminalReason === review.terminalReason
      && stableJson(expected.terminalTurn) === stableJson(review.terminalTurn)
      && expected.snapshotCursor === review.snapshotCursor && expected.sourceEvidenceDigest === review.sourceEvidenceDigest
      && expected.originalTurnDigest === review.originalTurnDigest && expected.terminalErrorCode === review.terminalErrorCode
      && expected.controlledWait === review.controlledWait && stableJson(expected.controlledWaitReceipt) === stableJson(review.controlledWaitReceipt)
      && expected.checkpointVersion === review.checkpointVersion && expected.packetVersion === review.packetVersion
      && expected.summaryDigest === review.summaryDigest;
  }

  function receiptMatchesReview(receipt, review) {
    return review.employeeId === receipt.employeeId && review.sessionId === receipt.fromSessionId
      && review.requestId === receipt.fromRequestId && review.bindingVersion === receipt.expectedBindingVersion
      && review.parkVersion === receipt.parkVersion && review.terminalSeq === receipt.terminalSeq
      && review.terminalReason === receipt.terminalReason && stableJson(review.terminalTurn) === stableJson(receipt.terminalTurn)
      && review.snapshotCursor === receipt.snapshotCursor && review.sourceEvidenceDigest === receipt.sourceEvidenceDigest
      && review.checkpointVersion === receipt.checkpointVersion && review.packetVersion === receipt.packetVersion
      && review.summaryDigest === receipt.summaryDigest;
  }

  function inspectExistingApproval(receipt, actor, review = null) {
    if (receipt?.status !== 'approved' || receipt.ownerActorId !== actor.actorId) return {};
    const selected = receipt.authorization?.nativeReselection?.selection;
    return {
      existingReceipt: receipt.receiptId, existingReceiptStatus: 'approved',
      ...(selected ? { existingNativeSelection: { workspaceId: selected.workspaceId, permissionPreset: selected.permissionPreset } } : {}),
      existingReceiptSessionMode: receipt.authorization?.managedSessionRotation?.sessionMode === 'governed-new-session'
        ? 'governed-new-session' : 'same-session',
      existingReceiptEvidenceMatches: review !== null && (!review.originalResultReviewRequired || receipt.originalResultReviewed === true)
        && receiptMatchesReview(receipt, review),
    };
  }

  function validateAuthorization(grant, handoff) {
    if (grant?.authorized === false) throw new Error(grant.reason ?? 'task-continuation-authorization-invalid');
    if (!grant || grant.handoffId !== handoff.id || grant.employeeId !== handoff.agentId
      || !validId(grant.authorizationId) || !/^[a-f0-9]{64}$/.test(grant.snapshotDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(grant.instructionsDigest ?? '')
      || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now()
      || grant.revokedAt !== null || !Number.isSafeInteger(grant.maxModelRequests) || grant.maxModelRequests < 1
      || !Number.isSafeInteger(grant.modelRequests) || grant.modelRequests < 0 || grant.modelRequests >= grant.maxModelRequests
      || typeof grant.allowArchiveExcerpts !== 'boolean'
      || (grant.allowArchiveExcerpts && !/^[a-f0-9]{64}$/.test(grant.archiveScopeDigest ?? ''))
      || (!grant.allowArchiveExcerpts && grant.archiveScopeDigest !== null)
      || !grant.modelSelection || !['agent','dsh-default'].includes(grant.modelSelection.source)
      || typeof grant.provider !== 'string' || !grant.provider.trim()
      || typeof grant.model !== 'string' || !grant.model.trim()
      || grant.modelRouteDigest !== routeDigest(grant.provider, grant.model)) {
      throw new Error(grant?.reason ?? 'task-continuation-authorization-invalid');
    }
    if (grant.modelSelection.source === 'agent' && (grant.modelSelection.selection?.provider !== grant.provider
      || grant.modelSelection.selection?.model !== grant.model)) throw new Error('task-continuation-authorization-route-mismatch');
    const recovery = grant.controlledRecovery ?? null;
    if (recovery && (Object.keys(recovery).some((key) => !['occurrenceId','grantId','projectName','scheduleId','scheduledAt','handoffId',
      'nativeAuthorizationId','provider','model','modelSelection','dataScopeDigest','expiresAt','maxModelRequests','modelRequests'].includes(key))
      || recovery.handoffId !== handoff.id || !validId(recovery.occurrenceId) || !validId(recovery.grantId)
      || !validId(recovery.projectName) || !validId(recovery.scheduleId) || !validId(recovery.scheduledAt)
      || recovery.nativeAuthorizationId !== grant.authorizationId || recovery.provider !== grant.provider || recovery.model !== grant.model
      || stableJson(recovery.modelSelection) !== stableJson(grant.modelSelection)
      || !/^[a-f0-9]{64}$/.test(recovery.dataScopeDigest ?? '') || !Number.isSafeInteger(recovery.expiresAt)
      || grant.expiresAt > recovery.expiresAt || !Number.isSafeInteger(recovery.maxModelRequests)
      || recovery.maxModelRequests < grant.maxModelRequests || !Number.isSafeInteger(recovery.modelRequests)
      || recovery.modelRequests < 0 || recovery.modelRequests >= recovery.maxModelRequests)) {
      throw new Error('task-continuation-controlled-binding-invalid');
    }
    const workflowRecovery = grant.goalWorkflowRecovery ?? null;
    if (workflowRecovery && (Object.keys(workflowRecovery).some((key) => !['version','rootHandoffId','grantId','handoffId','taskRequestId',
      'stepId','attempt','role','agentId','sessionId','sourceRequestId','terminalSeq','terminalReason','terminalTurn','snapshotCursor',
      'sourceEvidenceDigest','originalTurnDigest','checkpointVersion','packetVersion','summaryDigest','planDigest','rootSnapshotDigest',
      'policyDigest','parentExpiresAt','parentMaxDispatches','parentDispatches','parentMaxModelRequests','parentModelRequests',
      'previousAuthorizationId','authorizationId','participantDigest','provider','model','modelSelection','controlledWait','fileTools'].includes(key))
      || workflowRecovery.version !== 1 || workflowRecovery.handoffId !== handoff.id || workflowRecovery.agentId !== handoff.agentId
      || workflowRecovery.sessionId !== handoff.execution.sessionId || workflowRecovery.sourceRequestId !== handoff.execution.requestId
      || workflowRecovery.authorizationId !== grant.authorizationId || !validId(workflowRecovery.rootHandoffId)
      || !validId(workflowRecovery.grantId) || !validId(workflowRecovery.taskRequestId) || !validId(workflowRecovery.stepId)
      || !Number.isSafeInteger(workflowRecovery.attempt) || workflowRecovery.attempt < 1 || !['executor','reviewer'].includes(workflowRecovery.role)
      || workflowRecovery.controlledWait && (Object.keys(workflowRecovery.controlledWait).some((key) => !['decisionId','decisionVersion','receiptDigest'].includes(key))
        || !validId(workflowRecovery.controlledWait.decisionId) || !Number.isSafeInteger(workflowRecovery.controlledWait.decisionVersion)
        || !/^[a-f0-9]{64}$/.test(workflowRecovery.controlledWait.receiptDigest ?? ''))
      || !Number.isSafeInteger(workflowRecovery.terminalSeq) || !Number.isSafeInteger(workflowRecovery.snapshotCursor)
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.originalTurnDigest ?? '') || !/^[a-f0-9]{64}$/.test(workflowRecovery.planDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.rootSnapshotDigest ?? '') || !/^[a-f0-9]{64}$/.test(workflowRecovery.policyDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(workflowRecovery.participantDigest ?? '') || !Number.isSafeInteger(workflowRecovery.parentExpiresAt)
      || grant.expiresAt > workflowRecovery.parentExpiresAt
      || grant.maxModelRequests - (workflowRecovery.controlledWait ? grant.modelRequests : 0)
        > workflowRecovery.parentMaxModelRequests - workflowRecovery.parentModelRequests
      || Boolean(workflowRecovery.fileTools) !== (grant.allowDshFileTools === true)
      || workflowRecovery.fileTools && !store.getWorkflowFileRecoverySelection?.(handoff.id, workflowRecovery, grant.authorizationId)
      || grant.allowArchiveExcerpts || grant.archiveScopeDigest !== null || grant.provider !== workflowRecovery.provider
      || grant.model !== workflowRecovery.model || stableJson(grant.modelSelection) !== stableJson(workflowRecovery.modelSelection))) {
      throw new Error('task-continuation-goal-workflow-binding-invalid');
    }
    const managedSessionRecovery = grant.managedSessionRecovery ?? null;
    if (managedSessionRecovery && (Object.keys(managedSessionRecovery).some((key) => !['version','assignmentId','previousGrantId','grantId',
      'previousNativeAuthorizationId','authorizationId','handoffId','employeeId','sessionId','sourceRequestId','terminalSeq','terminalReason',
      'terminalTurn','snapshotCursor','sourceEvidenceDigest','originalTurnDigest','historyBoundary','lineage','expiresAt'].includes(key))
      || managedSessionRecovery.version !== 1 || managedSessionRecovery.handoffId !== handoff.id
      || managedSessionRecovery.employeeId !== handoff.agentId || managedSessionRecovery.authorizationId !== grant.authorizationId
      || managedSessionRecovery.sessionId !== handoff.execution.sessionId || managedSessionRecovery.sourceRequestId !== handoff.execution.requestId
      || !validId(managedSessionRecovery.assignmentId) || !validId(managedSessionRecovery.previousGrantId)
      || !validId(managedSessionRecovery.grantId) || !validId(managedSessionRecovery.previousNativeAuthorizationId)
      || managedSessionRecovery.previousNativeAuthorizationId === managedSessionRecovery.authorizationId
      || !Number.isSafeInteger(managedSessionRecovery.terminalSeq) || !Number.isSafeInteger(managedSessionRecovery.snapshotCursor)
      || !/^[a-f0-9]{64}$/.test(managedSessionRecovery.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(managedSessionRecovery.originalTurnDigest ?? '')
      || managedSessionRecovery.snapshotCursor !== managedSessionRecovery.historyBoundary?.lastSeq
      || managedSessionRecovery.historyBoundary?.requestIds?.at(-1) !== managedSessionRecovery.sourceRequestId
      || !Array.isArray(managedSessionRecovery.lineage) || !Number.isSafeInteger(managedSessionRecovery.expiresAt)
      || grant.expiresAt > managedSessionRecovery.expiresAt)) throw new Error('task-continuation-managed-session-recovery-binding-invalid');
    const managedSessionRotation = grant.managedSessionRotation ?? null;
    if (managedSessionRotation && (Object.keys(managedSessionRotation).some((key) => !['version','sessionMode','assignmentId','previousGrantId',
      'previousNativeAuthorizationId','authorizationId','handoffId','employeeId','sessionId','sourceTaskId','sourceRequestId','terminalSeq',
      'terminalReason','terminalTurn','snapshotCursor','sourceEvidenceDigest','originalTurnDigest','sourceProjectName','sourceRoute','choiceDigest',
      'previousChoice','ownerDecisionAt','oldHistoryBoundaryDigest','lineageDigest','checkpointVersion','packetVersion','summaryDigest','disclosure','expiresAt',
      'allowArchiveExcerpts','archiveScopeDigest','provider','model','modelSelection'].includes(key))
      || managedSessionRotation.version !== 1 || managedSessionRotation.sessionMode !== 'governed-new-session'
      || managedSessionRotation.handoffId !== handoff.id || managedSessionRotation.employeeId !== handoff.agentId
      || managedSessionRotation.sessionId !== handoff.execution.sessionId || managedSessionRotation.sourceRequestId !== handoff.execution.requestId
      || !validId(managedSessionRotation.assignmentId) || !validId(managedSessionRotation.previousGrantId)
      || !validId(managedSessionRotation.previousNativeAuthorizationId) || managedSessionRotation.authorizationId !== grant.authorizationId
      || !validId(managedSessionRotation.sourceTaskId) || !Number.isSafeInteger(managedSessionRotation.terminalSeq)
      || !Number.isSafeInteger(managedSessionRotation.snapshotCursor) || !Number.isSafeInteger(managedSessionRotation.expiresAt)
      || !Number.isSafeInteger(managedSessionRotation.checkpointVersion) || !Number.isSafeInteger(managedSessionRotation.packetVersion)
      || managedSessionRotation.expiresAt !== grant.expiresAt || !/^[a-f0-9]{64}$/.test(managedSessionRotation.sourceEvidenceDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(managedSessionRotation.originalTurnDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(managedSessionRotation.summaryDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(managedSessionRotation.choiceDigest ?? '')
      || !managedSessionRotation.previousChoice || Object.keys(managedSessionRotation.previousChoice).some((key) =>
        !['handoffId','employeeId','mode','assignmentId','nativeAuthorizationId','choiceSource','chosenAt'].includes(key))
      || managedSessionRotation.previousChoice.handoffId !== handoff.id
      || managedSessionRotation.previousChoice.employeeId !== handoff.agentId
      || managedSessionRotation.previousChoice.mode !== 'reuse'
      || managedSessionRotation.previousChoice.assignmentId !== managedSessionRotation.assignmentId
      || managedSessionRotation.previousChoice.nativeAuthorizationId !== managedSessionRotation.previousNativeAuthorizationId
      || !['owner','agent',null].includes(managedSessionRotation.previousChoice.choiceSource)
      || !Number.isFinite(Date.parse(managedSessionRotation.previousChoice.chosenAt))
      || digest([managedSessionRotation.previousChoice.handoffId, managedSessionRotation.previousChoice.employeeId,
        managedSessionRotation.previousChoice.mode, managedSessionRotation.previousChoice.choiceSource,
        managedSessionRotation.previousChoice.assignmentId, managedSessionRotation.previousChoice.nativeAuthorizationId,
        managedSessionRotation.previousChoice.chosenAt]) !== managedSessionRotation.choiceDigest
      || typeof managedSessionRotation.ownerDecisionAt !== 'string' || !Number.isFinite(Date.parse(managedSessionRotation.ownerDecisionAt))
      || !/^[a-f0-9]{64}$/.test(managedSessionRotation.oldHistoryBoundaryDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(managedSessionRotation.lineageDigest ?? '')
      || typeof managedSessionRotation.allowArchiveExcerpts !== 'boolean'
      || managedSessionRotation.allowArchiveExcerpts !== grant.allowArchiveExcerpts
      || managedSessionRotation.archiveScopeDigest !== grant.archiveScopeDigest
      || (managedSessionRotation.allowArchiveExcerpts && !/^[a-f0-9]{64}$/.test(managedSessionRotation.archiveScopeDigest ?? ''))
      || (!managedSessionRotation.allowArchiveExcerpts && managedSessionRotation.archiveScopeDigest !== null))) {
      throw new Error('task-continuation-managed-session-rotation-binding-invalid');
    }
    const explicitDataScope = { kind: 'native-text-task-only', handoffId: handoff.id, employeeId: handoff.agentId,
      snapshotDigest: grant.snapshotDigest, instructionsDigest: grant.instructionsDigest,
      allowArchiveExcerpts: grant.allowArchiveExcerpts, archiveScopeDigest: grant.archiveScopeDigest,
      ...(grant.allowDshFileTools === true && !workflowRecovery ? { allowDshFileTools: true } : {}),
      ...(recovery ? { controlledRecovery: recovery } : {}), ...(workflowRecovery ? { goalWorkflowRecovery: workflowRecovery } : {}),
      ...(managedSessionRecovery ? { managedSessionRecovery } : {}), ...(managedSessionRotation ? { managedSessionRotation } : {}) };
    return { ...grant, ...(recovery ? { controlledRecovery: recovery } : {}),
      ...(managedSessionRecovery ? { managedSessionRecovery } : {}), ...(managedSessionRotation ? { managedSessionRotation } : {}),
      explicitDataScope, scopeDigest: digest(explicitDataScope) };
  }

  function updateReceiptStatus(receiptId, from, to) {
    const changed = store.db.prepare(`UPDATE ${RECEIPT_TABLE} SET status=?,updated_at=? WHERE receipt_id=? AND status=?`)
      .run(to, new Date(now()).toISOString(), receiptId, from);
    return Number(changed.changes) === 1;
  }

  return Object.freeze({
    async inspect({ handoffId } = {}) {
      const actor = owner('inspect', handoffId);
      if (!validId(handoffId)) throw new Error('task-continuation-handoff-id-invalid');
      const prior = latestOpenReceipt(handoffId);
      if (prior?.status === 'approved' && prior.ownerActorId !== actor.actorId) {
        return { status: 'blocked', blockedReason: 'task-continuation-owner-changed' };
      }
      try {
        const packetVersion = prior?.status === 'approved' ? prior.packetVersion : null;
        const current = await currentEvidence(handoffId, { packetVersion });
        const review = publicReview(current);
        const receipt = latestOpenReceipt(handoffId);
        if (receipt?.status === 'approved' && receipt.ownerActorId !== actor.actorId) {
          return { status: 'blocked', blockedReason: 'task-continuation-owner-changed' };
        }
        const approval = inspectExistingApproval(receipt, actor, review);
        if (approval.existingReceiptEvidenceMatches) {
          try { recheckNativeReselection(current, receipt.authorization, receipt.authorization.nativeReselection); }
          catch { approval.existingReceiptEvidenceMatches = false; }
        }
        const fileRole = current.fileScope?.workflow ? 'executor'
          : current.fileScope ? inspectManualFileSession?.(handoffId, current.fileScope.settings)?.role : null;
        const nativeOptions = current.nativeReselection ? nativeSessionSettings.options({ excludeFullAccess: true,
          fileScope: current.fileScope?.settings ?? null,
          requiredSandbox: fileRole === 'executor' ? 'workspace-write' : fileRole === 'reviewer' ? 'read-only' : null }) : null;
        if (nativeOptions && current.fileScope?.workflow) {
          nativeOptions.workspaces = nativeOptions.workspaces.filter(item => item.id === current.fileScope.settings.workspaceId);
          nativeOptions.permissionPresets = nativeOptions.permissionPresets.filter(item => item.value === current.fileScope.settings.permissionPreset);
        }
        return { status: 'reviewable', review, ownerActorId: actor.actorId,
          existingReceipt: receipt?.receiptId ?? null, existingReceiptStatus: receipt?.status ?? null, existingReceiptSessionMode: null,
          recoveryRequired: Boolean(receipt && ['launch_claimed','bound','outcome_unknown'].includes(receipt.status)),
          ...approval,
          ...(nativeOptions ? { nativeSessionSettingsOptions: nativeOptions } : {}),
          ...(current.fileScope ? { preserveDshFileTools: true } : {}) };
      } catch (error) {
        if (error?.originalResult) return { status: 'original_result_found', originalResult: error.originalResult };
        return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-evidence-unknown',
          ...inspectExistingApproval(latestOpenReceipt(handoffId), actor) };
      }
    },

    async verifyGoalWorkflowControlledWait({ handoffId } = {}) {
      try {
        const handoff = store.getHandoff(handoffId);
        if (handoff?.execution?.status !== 'failed') {
          throw new Error('task-continuation-goal-workflow-controlled-wait-not-eligible');
        }
        const binding = assertNativeGoalWorkflowControlledWait(handoffId);
        const evidence = await terminalEvidence(binding.handoff);
        if (binding.handoff.execution.status !== 'failed' || evidence.terminalReason !== 'error') {
          throw new Error('task-continuation-goal-workflow-terminal-proof-mismatch');
        }
        const checkpoint = contextGovernance.get(handoffId);
        return { status: 'verified', review: { decisionId: binding.decision.decision_id, handoffId, employeeId: binding.handoff.agentId,
          sessionId: binding.handoff.execution.sessionId, requestId: binding.handoff.execution.requestId,
          terminalSeq: evidence.terminalSeq, terminalTurn: evidence.terminalTurn, terminalReason: evidence.terminalReason,
          snapshotCursor: evidence.cursor, sourceEvidenceDigest: evidence.sourceEvidenceDigest,
          originalTurnDigest: evidence.originalTurnDigest, checkpointVersion: checkpoint.version,
          controlledWait: true, controlledWaitReceipt: binding.hostReceipt } };
      } catch (error) {
        return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-goal-workflow-controlled-wait-unverified' };
      }
    },

    async continueGoalWorkflowControlledWait({ handoffId, decisionId, decisionVersion } = {}) {
      let current;
      try { current = await currentEvidence(handoffId); }
      catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-controlled-wait-unavailable' }; }
      const review = publicReview(current);
      const decision = store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(decisionId);
      if (!decision || decision.version !== decisionVersion || decision.status !== 'answered'
        || JSON.parse(decision.answer_json ?? 'null')?.effect !== 'continue'
        || decision.task_handoff_id !== handoffId || !review.controlledWait
        || decision.controlled_wait_json == null || JSON.parse(decision.controlled_wait_json).sourceEvidenceDigest !== review.sourceEvidenceDigest) {
        return { status: 'blocked', blockedReason: 'task-continuation-controlled-wait-binding-stale' };
      }
      const expectedEvidence = Object.fromEntries(['bindingVersion','parkVersion','terminalSeq','terminalReason','terminalTurn','snapshotCursor',
        'sourceEvidenceDigest','originalTurnDigest','checkpointVersion','packetVersion','summaryDigest','terminalErrorCode','controlledWait',
        'controlledWaitReceipt'].map((key) => [key, review[key]]));
      const approved = await this.approve({ handoffId, expectedEvidence });
      if (approved.status !== 'approved') return approved;
      return this.continue({ receiptId: approved.receiptId });
    },

    async approve({ handoffId, expectedEvidence, confirmOriginalResultReviewed = false, continuationSessionMode = 'same-session', nativeSessionSelection = null } = {}) {
      const actor = owner('approve', handoffId);
      if (!validId(handoffId)) throw new Error('task-continuation-handoff-id-invalid');
      const existing = latestOpenReceipt(handoffId);
      const recoverExisting = Boolean(existing && ['launch_claimed','bound','outcome_unknown'].includes(existing.status));
      if (existing && !recoverExisting) return { status: 'blocked', blockedReason: 'task-continuation-receipt-already-open', receiptId: existing.receiptId };
      let current;
      try { current = await currentEvidence(handoffId, { packetVersion: expectedEvidence?.packetVersion ?? null }); }
      catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-evidence-unknown' }; }
      const review = publicReview(current);
      if (!expectedMatches(expectedEvidence, review)) return { status: 'blocked', blockedReason: 'task-continuation-owner-review-stale', review };
      if (recoverExisting) {
        const targetComplete = existing.targetSessionId !== null && existing.targetRequestId !== null;
        const targetPartial = (existing.targetSessionId === null) !== (existing.targetRequestId === null);
        const matchesBoundTarget = targetComplete && existing.targetRequestId !== existing.fromRequestId
          && current.handoff.execution.sessionId === existing.targetSessionId
          && current.handoff.execution.requestId === existing.targetRequestId;
        const matchesUnboundSource = !targetComplete && !targetPartial && ['launch_claimed', 'outcome_unknown'].includes(existing.status)
          && current.handoff.execution.sessionId === existing.fromSessionId
          && current.handoff.execution.requestId === existing.fromRequestId
          && current.binding.bindingVersion === existing.expectedBindingVersion;
        if (!(matchesBoundTarget || matchesUnboundSource)) {
          return { status: 'blocked', blockedReason: 'task-continuation-recovery-binding-mismatch', receiptId: existing.receiptId };
        }
      }
      if (review.originalResultReviewRequired && confirmOriginalResultReviewed !== true) {
        return { status: 'blocked', blockedReason: 'task-continuation-original-result-review-required', review };
      }
      let authorization;
      try {
        authorization = validateAuthorization(await authorizeOwnerContinuation({ phase: 'reserve', handoff: current.handoff,
          binding: current.binding, checkpoint: current.checkpoint, packet: current.packet,
          sourceEvidence: current.evidence, ownerActorId: actor.actorId, continuationSessionMode }), current.handoff);
      } catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-authorization-invalid' }; }
      let confirmed;
      try { confirmed = await currentEvidence(handoffId, { packetVersion: expectedEvidence.packetVersion }); }
      catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-evidence-changed' }; }
      if (!expectedMatches(expectedEvidence, publicReview(confirmed))) return { status: 'blocked', blockedReason: 'task-continuation-evidence-changed' };
      try {
        authorization = withNativeReselection(authorization, confirmed, nativeSessionSelection);
      } catch (error) { return { status: 'blocked', blockedReason: error.message }; }
      const receiptId = randomUUID();
      const at = new Date(now()).toISOString();
      try {
        store.transaction(() => {
          if (recoverExisting) {
            const latest = receiptRow(existing.receiptId);
            const boundToReviewedTuple = latest && latest.status === existing.status && latest.superseded_by_receipt_id == null
              && latest.handoff_id === handoffId && latest.employee_id === confirmed.handoff.agentId
              && ((latest.target_session_id === confirmed.handoff.execution.sessionId && latest.target_request_id === confirmed.handoff.execution.requestId)
                || (latest.target_session_id === null && latest.target_request_id === null && latest.from_session_id === confirmed.handoff.execution.sessionId
                  && latest.from_request_id === confirmed.handoff.execution.requestId && latest.binding_version === confirmed.binding.bindingVersion));
            if (!boundToReviewedTuple) throw new Error('task-continuation-recovery-binding-changed');
            const sealed = store.db.prepare(`UPDATE ${RECEIPT_TABLE} SET superseded_by_receipt_id=?,updated_at=?
              WHERE receipt_id=? AND status=? AND superseded_by_receipt_id IS NULL`).run(receiptId, at, existing.receiptId, existing.status);
            if (Number(sealed.changes) !== 1) throw new Error('task-continuation-recovery-cas-conflict');
          }
          store.db.prepare(`INSERT INTO ${RECEIPT_TABLE} (receipt_id,handoff_id,employee_id,from_session_id,from_request_id,
            binding_version,park_version,terminal_seq,terminal_reason,terminal_turn_json,snapshot_cursor,source_evidence_digest,
            checkpoint_version,packet_version,summary_digest,packet_json,owner_actor_id,original_result_reviewed,authorization_id,authorization_json,status,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'approved',?,?)`).run(receiptId, handoffId, confirmed.handoff.agentId,
            confirmed.handoff.execution.sessionId, confirmed.handoff.execution.requestId, confirmed.binding.bindingVersion,
            confirmed.park?.version ?? null, confirmed.evidence.terminalSeq, confirmed.evidence.terminalReason,
            stableJson(confirmed.evidence.terminalTurn), confirmed.evidence.cursor, confirmed.evidence.sourceEvidenceDigest,
            confirmed.checkpoint.version, confirmed.packet.packetVersion, confirmed.packet.summaryDigest,
            JSON.stringify(confirmed.packet), actor.actorId, review.originalResultReviewRequired ? 1 : 0,
            authorization.authorizationId, JSON.stringify(authorization), at, at);
        });
      } catch (error) {
        if (String(error?.message ?? '').startsWith('task-continuation-recovery-')) {
          return { status: 'blocked', blockedReason: error.message, receiptId: existing?.receiptId };
        }
        if (String(error?.message ?? '').includes('UNIQUE')) return { status: 'blocked', blockedReason: 'task-continuation-receipt-already-open' };
        throw error;
      }
      return { status: 'approved', receiptId, recoveredReceiptId: recoverExisting ? existing.receiptId : null, review, authorization: {
        authorizationId: authorization.authorizationId, expiresAt: authorization.expiresAt,
        explicitDataScope: authorization.explicitDataScope, scopeDigest: authorization.scopeDigest,
        modelSelection: authorization.modelSelection, provider: authorization.provider, model: authorization.model,
        modelRouteDigest: authorization.modelRouteDigest, allowArchiveExcerpts: authorization.allowArchiveExcerpts,
        archiveScopeDigest: authorization.archiveScopeDigest, maxModelRequests: authorization.maxModelRequests,
      } };
    },

    async continue({ receiptId } = {}) {
      const stored = getReceipt(receiptId);
      if (!stored) return { status: 'blocked', blockedReason: 'task-continuation-receipt-not-found' };
      let actor;
      try { actor = owner('continue', stored.handoffId); }
      catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-owner-required' }; }
      if (actor.actorId !== stored.ownerActorId) return { status: 'blocked', blockedReason: 'task-continuation-owner-changed' };
      if (stored.status !== 'approved') return { status: 'blocked', blockedReason: `task-continuation-${stored.status}-not-retryable`, receiptId };
      if (stored.terminalReason === 'completed' && stored.originalResultReviewed !== true) {
        return { status: 'blocked', blockedReason: 'task-continuation-original-result-review-required', receiptId };
      }
      let current;
      try { current = await currentEvidence(stored.handoffId, { packetVersion: stored.packetVersion }); }
      catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-evidence-unknown', receiptId }; }
      const review = publicReview(current);
      if (!receiptMatchesReview(stored, review)) {
        return { status: 'blocked', blockedReason: 'task-continuation-evidence-changed', receiptId };
      }
      let renewed;
      try {
        renewed = validateAuthorization(await authorizeOwnerContinuation({ phase: 'validate', handoff: current.handoff,
          binding: current.binding, checkpoint: current.checkpoint, packet: current.packet,
          sourceEvidence: current.evidence, ownerActorId: actor.actorId, authorizationId: stored.authorizationId,
          previousAuthorization: stored.authorization, receiptId: stored.receiptId,
          continuationSessionMode: stored.authorization.managedSessionRotation ? 'governed-new-session' : 'same-session' }), current.handoff);
        renewed = recheckNativeReselection(current, renewed, stored.authorization.nativeReselection);
      } catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-authorization-stale', receiptId }; }
      if (renewed.authorizationId !== stored.authorizationId || renewed.scopeDigest !== stored.authorization.scopeDigest
        || stableJson(renewed.explicitDataScope) !== stableJson(stored.authorization.explicitDataScope)
        || stableJson(renewed.modelSelection) !== stableJson(stored.authorization.modelSelection)
        || renewed.modelRouteDigest !== stored.authorization.modelRouteDigest
        || renewed.maxModelRequests !== stored.authorization.maxModelRequests) {
        return { status: 'blocked', blockedReason: 'task-continuation-authorization-changed', receiptId };
      }
      let reservation;
      try {
        if (typeof store.reserveOwnerTaskContinuation !== 'function') throw new Error('task-continuation-store-reserve-unsupported');
        reservation = store.reserveOwnerTaskContinuation({ receiptId, handoffId: stored.handoffId, employeeId: stored.employeeId,
          fromSessionId: stored.fromSessionId, fromRequestId: stored.fromRequestId,
          expectedBindingVersion: stored.expectedBindingVersion, parkVersion: stored.parkVersion,
          terminalSeq: stored.terminalSeq, terminalTurn: stored.terminalTurn, snapshotCursor: stored.snapshotCursor,
          terminalReason: stored.terminalReason,
          sourceEvidenceDigest: stored.sourceEvidenceDigest, checkpointVersion: stored.checkpointVersion,
          packetVersion: stored.packetVersion, summaryDigest: stored.summaryDigest,
          authorizationId: stored.authorizationId, authorizationExpiresAt: stored.authorization.expiresAt,
          modelRouteDigest: stored.authorization.modelRouteDigest, archiveScopeDigest: stored.authorization.archiveScopeDigest,
          allowArchiveExcerpts: stored.authorization.allowArchiveExcerpts, maxModelRequests: stored.authorization.maxModelRequests });
      } catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-reservation-failed', receiptId }; }
      if (reservation?.reserved !== true || reservation.status !== 'launch_claimed') {
        return { status: 'blocked', blockedReason: reservation?.reason ?? 'task-continuation-reservation-failed', receiptId };
      }
      try {
        const afterReserve = await currentEvidence(stored.handoffId, { packetVersion: stored.packetVersion });
        const afterReview = publicReview(afterReserve);
        const expectedPostReserveParkVersion = reservation.parkVersionAfter ?? null;
        if (afterReview.sessionId !== stored.fromSessionId || afterReview.requestId !== stored.fromRequestId
          || afterReview.bindingVersion !== stored.expectedBindingVersion || afterReview.parkVersion !== expectedPostReserveParkVersion
          || afterReview.snapshotCursor !== stored.snapshotCursor || afterReview.sourceEvidenceDigest !== stored.sourceEvidenceDigest
          || afterReview.checkpointVersion !== stored.checkpointVersion || afterReview.summaryDigest !== stored.summaryDigest) {
          throw new Error('task-continuation-evidence-changed-after-reserve');
        }
        const launchAuthorization = validateAuthorization(await authorizeOwnerContinuation({ phase: 'launch', handoff: afterReserve.handoff,
          binding: afterReserve.binding, checkpoint: afterReserve.checkpoint, packet: afterReserve.packet,
          sourceEvidence: afterReserve.evidence, ownerActorId: actor.actorId, authorizationId: stored.authorizationId,
          previousAuthorization: stored.authorization, receiptId: stored.receiptId,
          continuationSessionMode: stored.authorization.managedSessionRotation ? 'governed-new-session' : 'same-session' }), afterReserve.handoff);
        const finalAuthorization = recheckNativeReselection(afterReserve, launchAuthorization, stored.authorization.nativeReselection);
        if (finalAuthorization.authorizationId !== stored.authorizationId
          || finalAuthorization.scopeDigest !== stored.authorization.scopeDigest
          || stableJson(finalAuthorization.modelSelection) !== stableJson(stored.authorization.modelSelection)
          || finalAuthorization.modelRouteDigest !== stored.authorization.modelRouteDigest) {
          throw new Error('task-continuation-authorization-changed');
        }
        const result = await startOwnerApprovedContinuation({ handoffId: stored.handoffId, receiptId,
          receipt: stored, resumePacket: stored.resumePacket, authorization: finalAuthorization });
        if (['failed', 'interrupted'].includes(result?.execution?.status)
          && result.execution.sessionId && result.execution.requestId && !result.execution.promptIntentAt) {
          throw new Error(result.execution.error || 'task-continuation-prompt-not-started');
        }
        const row = receiptRow(receiptId);
        if (!row || !['bound','started'].includes(row.status)) throw new Error('task-continuation-executor-did-not-bind');
        if (row.status === 'bound') updateReceiptStatus(receiptId, 'bound', 'started');
        return { status: 'started', receiptId, result };
      } catch (error) {
        store.db.prepare(`UPDATE ${RECEIPT_TABLE} SET status='outcome_unknown',updated_at=? WHERE receipt_id=? AND status IN ('launch_claimed','bound')`)
          .run(new Date(now()).toISOString(), receiptId);
        const controlled = stored.authorization.controlledRecovery;
        if (controlled) store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='outcome_unknown',reason='continuation-launch-outcome-unknown',updated_at=?
          WHERE occurrence_id=? AND grant_id=? AND handoff_id=? AND continuation_receipt_id=? AND status IN ('queued','running')`)
          .run(new Date(now()).toISOString(), controlled.occurrenceId, controlled.grantId, stored.handoffId, receiptId);
        return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-outcome-unknown', receiptId, outcomeUnknown: true };
      }
    },

    cancel({ receiptId } = {}) {
      const stored = getReceipt(receiptId);
      if (!stored) return { status: 'blocked', blockedReason: 'task-continuation-receipt-not-found' };
      let actor;
      try { actor = owner('cancel', stored.handoffId); }
      catch (error) { return { status: 'blocked', blockedReason: error?.message ?? 'task-continuation-owner-required' }; }
      if (actor.actorId !== stored.ownerActorId) return { status: 'blocked', blockedReason: 'task-continuation-owner-changed' };
      if (stored.status !== 'approved') return { status: 'blocked', blockedReason: `task-continuation-${stored.status}-not-cancellable`, receiptId };
      if (!updateReceiptStatus(receiptId, 'approved', 'cancelled')) {
        return { status: 'blocked', blockedReason: 'task-continuation-cancel-cas-conflict', receiptId };
      }
      return { status: 'cancelled', receiptId };
    },

    getReceipt(receiptId) { return getReceipt(receiptId); },
  });
}
