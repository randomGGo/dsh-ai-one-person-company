import { OS_RUNNER_ID } from '../shared/os-execution-evidence.mjs';

export const CURRENT_NATIVE_AUTHORIZATION_SQL = `COALESCE((SELECT authorization_id FROM workbench_native_text_authorizations n WHERE n.handoff_id=h.id ORDER BY n.issued_at DESC,n.rowid DESC LIMIT 1),
    (SELECT n.authorization_id FROM workbench_query_turns t JOIN workbench_query_threads qt ON qt.thread_id=t.thread_id
      JOIN workbench_native_text_authorizations n ON n.authorization_id=qt.native_authorization_id WHERE t.handoff_id=h.id LIMIT 1))`;

export const HANDOFF_SELECT = `SELECT h.id,h.request_id,h.goal,h.card_id,h.agent_id,h.status,h.created_at,h.snapshot_json,
  h.execution_status,h.execution_session_id,h.execution_request_id,h.execution_source_id,h.execution_error,
  h.execution_diagnostic_json,h.execution_model_selection_json,h.execution_result_json,h.execution_telemetry_json,
  h.execution_started_at,h.execution_completed_at,h.execution_prompt_intent_at,h.execution_prompt_intent_authorization_id,
  h.execution_prompt_intent_session_id,h.execution_prompt_intent_request_id,
  CASE WHEN gu.handoff_id IS NOT NULL THEN COALESCE(gu.decision,'pending') END AS github_upgrade_status,
  q.state AS queue_state, q.seq AS queue_seq,
  q.requested_at AS queue_requested_at, q.pause_reason AS queue_pause_reason,
  p.session_id AS slot_park_session_id, p.request_id AS slot_park_request_id,
  p.terminal_seq AS slot_park_terminal_seq, p.terminal_turn AS slot_park_terminal_turn,
  p.status AS slot_park_status, p.version AS slot_park_version,
  p.created_at AS slot_park_created_at, p.updated_at AS slot_park_updated_at
  ,CASE WHEN h.execution_prompt_intent_at IS NOT NULL THEN ${CURRENT_NATIVE_AUTHORIZATION_SQL} END AS current_native_text_authorization_id
  FROM workbench_handoffs h LEFT JOIN workbench_execution_queue q ON q.handoff_id = h.id
  LEFT JOIN workbench_execution_slot_parks p ON p.handoff_id = h.id
  LEFT JOIN workbench_github_upgrade_tasks gu ON gu.handoff_id = h.id`;

export function normalizeExecutionDiagnostic(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['reasonKind', 'code', 'internalNativeError', 'retry', 'maxRetries'].includes(key))) {
    throw new Error('invalid-execution-diagnostic');
  }
  const reasonKind = value.reasonKind;
  const code = value.code;
  const internalNativeError = value.internalNativeError;
  const retry = value.retry;
  const maxRetries = value.maxRetries;
  if (typeof reasonKind !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(reasonKind)) throw new Error('invalid-execution-diagnostic');
  if (code !== null && (typeof code !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(code))) throw new Error('invalid-execution-diagnostic');
  if (internalNativeError != null && !['native-text-model-request-not-authorized', 'native-text-model-route-not-authorized', 'native-text-model-request-budget-exhausted'].includes(internalNativeError)) throw new Error('invalid-execution-diagnostic');
  if (retry !== null && (!Number.isSafeInteger(retry) || retry < 0)) throw new Error('invalid-execution-diagnostic');
  if (maxRetries !== null && (!Number.isSafeInteger(maxRetries) || maxRetries < 0)) throw new Error('invalid-execution-diagnostic');
  return {
    reasonKind, code,
    ...(internalNativeError == null ? {} : { internalNativeError }),
    retry, maxRetries,
  };
}

function normalizeExecutionTokenUsage(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['source', 'inputTokens', 'outputTokens', 'totalTokens'].includes(key))
    || value.source !== 'openai-compatible-local'
    || ['inputTokens', 'outputTokens', 'totalTokens'].some((key) => !Number.isSafeInteger(value[key]) || value[key] < 0)) {
    throw new Error('invalid-execution-token-usage');
  }
  return { source: value.source, inputTokens: value.inputTokens, outputTokens: value.outputTokens, totalTokens: value.totalTokens };
}

export function normalizeExecutionTelemetryPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['requestStartedAt', 'firstVisibleAt', 'tokenUsage'].includes(key))) {
    throw new Error('invalid-execution-telemetry');
  }
  const patch = {};
  for (const key of ['requestStartedAt', 'firstVisibleAt']) {
    if (Object.hasOwn(value, key)) {
      if (typeof value[key] !== 'string' || !Number.isFinite(Date.parse(value[key]))) throw new Error('invalid-execution-telemetry');
      patch[key] = value[key];
    }
  }
  if (Object.hasOwn(value, 'tokenUsage')) patch.tokenUsage = normalizeExecutionTokenUsage(value.tokenUsage);
  if (Object.keys(patch).length === 0) throw new Error('invalid-execution-telemetry');
  return patch;
}

export function handoffExecutionStatus(row) {
  const status = row.execution_status ?? 'pending';
  return status === 'pending' && ['queued', 'queued_paused', 'cancelled'].includes(row.queue_state) ? row.queue_state : status;
}

export function hasCurrentExecutionSlotPark(row) {
  return row.slot_park_status && row.execution_status === 'interrupted'
    && row.slot_park_session_id === row.execution_session_id && row.slot_park_request_id === row.execution_request_id
    && row.execution_source_id === null;
}

export function toHandoff(row, compactResult) {
  const promptIntentMatches = row.execution_prompt_intent_at
    && row.execution_prompt_intent_session_id === row.execution_session_id
    && row.execution_prompt_intent_request_id === row.execution_request_id
    && row.execution_prompt_intent_authorization_id === row.current_native_text_authorization_id;
  const slotPark = hasCurrentExecutionSlotPark(row) ? {
    handoffId: row.id,
    sessionId: row.slot_park_session_id,
    requestId: row.slot_park_request_id,
    terminalSeq: Number(row.slot_park_terminal_seq),
    terminalTurn: row.slot_park_terminal_turn,
    status: row.slot_park_status,
    version: Number(row.slot_park_version),
    createdAt: row.slot_park_created_at,
    updatedAt: row.slot_park_updated_at,
  } : null;
  const queue = row.queue_state ? {
    state: row.queue_state,
    seq: Number(row.queue_seq),
    requestedAt: row.queue_requested_at,
    pauseReason: row.queue_pause_reason?.startsWith('workbench-live-update:')
      ? '工作台升级期间保留该任务；在原任务核对进度' : row.queue_pause_reason ?? null,
    slotParkStatus: slotPark?.status === 'parked' ? 'parked-awaiting-governance' : null,
  } : null;
  const savedTelemetry = row.execution_telemetry_json ? JSON.parse(row.execution_telemetry_json) : null;
  const telemetry = savedTelemetry?.sessionId === (row.execution_session_id ?? null)
    && savedTelemetry?.requestId === (row.execution_request_id ?? null) ? savedTelemetry : null;
  return {
    id: row.id,
    requestId: row.request_id,
    goal: row.goal,
    cardId: row.card_id,
    agentId: row.agent_id,
    snapshot: JSON.parse(row.snapshot_json),
    ...(row.github_upgrade_status ? { githubUpgradeStatus: row.github_upgrade_status } : {}),
    status: row.status,
    createdAt: row.created_at,
    execution: {
      status: handoffExecutionStatus(row),
      queue,
      sessionId: row.execution_session_id ?? null,
      requestId: row.execution_request_id ?? null,
      osRunnerBound: row.execution_source_id === OS_RUNNER_ID,
      promptIntentAt: promptIntentMatches ? row.execution_prompt_intent_at : null,
      promptIntentAuthorizationId: promptIntentMatches ? row.execution_prompt_intent_authorization_id : null,
      promptIntentSessionId: promptIntentMatches ? row.execution_prompt_intent_session_id : null,
      promptIntentRequestId: promptIntentMatches ? row.execution_prompt_intent_request_id : null,
      error: row.execution_error ?? null,
      diagnostic: row.execution_diagnostic_json ? JSON.parse(row.execution_diagnostic_json) : null,
      modelSelection: row.execution_model_selection_json ? JSON.parse(row.execution_model_selection_json) : null,
      result: compactResult ?? (row.execution_result_json ? JSON.parse(row.execution_result_json) : null),
      telemetry,
      startedAt: row.execution_started_at ?? null,
      completedAt: row.execution_completed_at ?? null,
      slotPark,
    },
  };
}
