// Use only evidence already recorded for this task and its current request.
function recordedTime(value) {
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

export function summarizeTaskFailure(execution) {
  if (execution?.status !== 'failed' && execution?.status !== 'interrupted') return null;
  const diagnostic = execution.diagnostic;
  const terminal = diagnostic?.reasonKind === 'completed';
  const rateLimit = diagnostic?.code === 'RATE_LIMIT';
  const resultMissing = terminal && diagnostic.code === 'RESULT_TEXT_MISSING';
  const internalAppendix = terminal && diagnostic.code === 'RESULT_INTERNAL_EXECUTION_APPENDIX';
  const outputFormatFailure = terminal && (internalAppendix || diagnostic.code === 'RESULT_FORMAT_INVALID' || execution.error === 'execution-output-invalid');
  const modelPermissionDenied = !terminal && ['native-text-model-request-not-authorized', 'native-text-model-route-not-authorized']
    .includes(diagnostic?.internalNativeError);
  const telemetry = execution.telemetry;
  const sessionPresent = typeof execution.sessionId === 'string' && execution.sessionId.trim().length > 0;
  const requestPresent = typeof execution.requestId === 'string' && execution.requestId.trim().length > 0;
  const telemetryMatches = sessionPresent && requestPresent
    && telemetry?.sessionId === execution.sessionId && telemetry?.requestId === execution.requestId;
  const category = rateLimit && !terminal ? 'rate-limit' : modelPermissionDenied ? 'authorization'
    : resultMissing ? 'result-missing' : outputFormatFailure ? 'result-format' : terminal ? 'result-check' : execution.status === 'interrupted' ? 'interrupted' : 'unknown';
  let lastConfirmed = null;
  if (terminal) lastConfirmed = 'DSH 回合已结束，尚不能确认任务完成';
  else if (telemetryMatches && recordedTime(telemetry.firstVisibleAt)) lastConfirmed = '已记录本次请求的可见输出，结果未确认';
  else if (sessionPresent) lastConfirmed = '已记录关联会话，后续步骤未确认';
  return {
    status: execution.status,
    category,
    step: resultMissing ? '未收到任务结果正文' : internalAppendix ? '交付包含内部执行说明' : outputFormatFailure ? '执行结果格式校验' : terminal && !rateLimit ? '结果校验或写回' : rateLimit && !terminal ? '模型请求（触发频率限制）'
      : modelPermissionDenied ? '模型权限检查未通过' : null,
    lastConfirmed,
    nextAction: execution.status === 'interrupted' || rateLimit || terminal
      ? '先在原任务中核对已有结果与续作条件；不会自动重试或创建新任务'
      : modelPermissionDenied ? '先核对原任务结果与当前授权，再检查续作条件'
        : '查看原任务的失败原因与已有结果，再决定下一步',
    recoveryCondition: category === 'rate-limit' ? '等待频率限制解除后再查续作条件。当前记录没有可核实的恢复时间。'
      : category === 'authorization' ? '当前授权通过核对后，再检查原任务的续作条件。'
      : resultMissing ? '打开关联 DSH 会话核对回合，再从原任务检查可续作的步骤。'
      : internalAppendix ? '核对原会话的输出，然后从原任务返工，只提交任务要求的成果正文。'
        : category === 'result-format' ? '先核对回合结束后的原始结果与结构化格式提示；不要重派整项任务。'
        : category === 'result-check' ? '先核对回合结束后生成的结果和写回记录。'
          : category === 'interrupted' ? '先核对原会话和已保存结果；冷重开记录本身不能证明原会话仍可连接。'
            : '先查看原任务记录；未核实原因前不要重派。',
  };
}


// These fields are the bounded, already authorized task projection, not a session log.
export function taskFailureEventContext(execution) {
  if (!summarizeTaskFailure(execution)) return null;
  const candidates = [
    ['start', execution.startedAt, '工作台记录启动'],
    ['intent', execution.promptIntentAt, '工作台登记发送意图（不是已发送）'],
  ];
  const telemetry = execution.telemetry;
  if (execution.sessionId && execution.requestId
    && telemetry?.sessionId === execution.sessionId && telemetry?.requestId === execution.requestId) {
    candidates.push(
      ['request', telemetry.requestStartedAt, '记录本次模型请求开始'],
      ['output', telemetry.firstVisibleAt, '记录本次请求首次可见输出'],
    );
  }
  candidates.push(['issue', execution.completedAt, execution.status === 'failed' ? '工作台记录失败' : '工作台记录中断']);
  const anchor = recordedTime(execution.completedAt) ? Date.parse(execution.completedAt) : null;
  const events = candidates.flatMap(([id, at, label]) => {
    if (!recordedTime(at)) return [];
    const moment = Date.parse(at);
    const phase = id === 'issue' ? 'issue' : anchor === null ? 'unknown'
      : moment < anchor ? 'before' : moment > anchor ? 'after' : 'same';
    return [{ id, at: new Date(moment).toISOString(), label, phase, moment }];
  }).sort((left, right) => left.moment - right.moment);
  const picked = new Set(events.filter(event => event.phase === 'before').slice(-2).map(event => event.id));
  const retain = (phase) => {
    const adjacent = events.find(event => event.phase === phase);
    if (adjacent) picked.add(adjacent.id);
  };
  if (anchor === null) for (const event of events.slice(-2)) picked.add(event.id);
  else { retain('same'); retain('issue'); retain('after'); }
  return { anchored: anchor !== null, events, nearby: events.filter(event => picked.has(event.id)),
    hasAfter: events.some(event => event.phase === 'after') };
}
