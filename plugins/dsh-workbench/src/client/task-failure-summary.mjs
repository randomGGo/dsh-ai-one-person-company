// Use only evidence already recorded for this task and its current request.
function recordedTime(value) {
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

export function summarizeTaskFailure(execution) {
  if (execution?.status !== 'failed' && execution?.status !== 'interrupted') return null;
  const diagnostic = execution.diagnostic;
  const terminal = diagnostic?.reasonKind === 'completed';
  const rateLimit = diagnostic?.code === 'RATE_LIMIT';
  const telemetry = execution.telemetry;
  const sessionPresent = typeof execution.sessionId === 'string' && execution.sessionId.trim().length > 0;
  const requestPresent = typeof execution.requestId === 'string' && execution.requestId.trim().length > 0;
  const telemetryMatches = sessionPresent && requestPresent
    && telemetry?.sessionId === execution.sessionId && telemetry?.requestId === execution.requestId;
  let lastConfirmed = null;
  if (terminal) lastConfirmed = 'DSH 回合已结束，尚不能确认任务完成';
  else if (telemetryMatches && recordedTime(telemetry.firstVisibleAt)) lastConfirmed = '已记录本次请求的可见输出，结果未确认';
  else if (sessionPresent) lastConfirmed = '已记录关联会话，后续步骤未确认';
  return {
    status: execution.status,
    step: terminal && !rateLimit ? '结果校验或写回' : rateLimit && !terminal ? '模型请求（触发频率限制）' : null,
    lastConfirmed,
  };
}
