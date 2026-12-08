import { HandoffScheduler } from './scheduler.mjs';
import { UPDATE_MAINTENANCE_ACTIVE } from './update-maintenance.mjs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isHeldLiveRotation, isLiveRotationReview, liveRotationMarker, readLiveRotationHold } from '../shared/live-update-hold.mjs';
import { inspectLiveRotation, liveRotationGrant, parkedLiveRotationIds } from './live-update-rotation.mjs';
import { installHandoffModelSelection } from './dsh-session-model-selection.mjs';
import { createWorkbenchContextGovernanceTools } from './context-governance-tools.mjs';
import { SessionLifecycle } from './session-lifecycle.mjs';
import { loadTaskResumeContext } from './context-loader.mjs';
import { createWorkbenchSubagentTools } from './subagent-tools.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../shared/default-organization.mjs';
import { buildCeoPlanPrompt, normalizeCeoPlanResponse } from './ceo-plan-response.mjs';
import { buildCeoStaffingPrompt, normalizeCeoStaffingResponse } from './ceo-goal-routing.mjs';
import { OS_RUNNER_ID } from './os-isolation-runner.mjs';
import { nativeRequestFromInboxEvent } from './native-task-request-identity.mjs';
import { handoffResultSummaryLimit } from '../shared/goal-workflow-acceptance.mjs';

export function buildExecutionPrompt(snapshot, instructions = '') {
  const query = snapshot.purpose === 'query';
  const intent = query ? null : snapshot.intent;
  if (query && snapshot.card == null) {
    if (snapshot.queryScope?.version !== 1 || snapshot.queryScope?.kind !== 'question-only') throw new Error('query-question-only-scope-invalid');
    if (snapshot.ceoPlanScope) return buildCeoPlanPrompt(snapshot);
    if (snapshot.ceoStaffingScope) return buildCeoStaffingPrompt(snapshot);
    const position = snapshot.agent?.position;
    const skills = Array.isArray(snapshot.agent?.skills) ? snapshot.agent.skills : [];
    const history = Array.isArray(snapshot.queryHistory) ? snapshot.queryHistory : [];
    return [
      '请直接回答用户问题，仅使用问题本身、下列冻结岗位配置及岗位指令。此查询未授权读取业务卡片、指标、档案正文或其他任务上下文。',
      '岗位和技能只提供工作上下文，不增加模型、工具或资料权限；不得修改业务数据、创建或派发任务、联网。',
      ...(snapshot.queryThread ? [`这是同一问答线程第 ${snapshot.queryThread.turnNumber} 轮；历史记录仅向模型提供最近 ${history.length} 轮问题和回答摘要。${snapshot.queryHistoryOmitted ? `更早 ${snapshot.queryHistoryOmitted} 轮未载入。` : ''}`] : []),
      ...history.flatMap((turn, index) => [`此前问题 ${index + 1}：${turn.question}`, `此前回答摘要 ${index + 1}：${turn.summary}`]),
      `用户问题：${snapshot.goal}`,
      `Agent 名称：${snapshot.agent.name}`,
      `Agent 职责：${snapshot.agent.description || '未填写'}`,
      ...(position ? [`冻结岗位说明（配置 ${position.id}）：${position.name}；${position.description || '未填写说明'}`] : []),
      ...(skills.length ? ['冻结技能说明（不增加权限）：', ...skills.map((skill) => `- 配置 ${skill.id}：${skill.name}；${skill.description || '未填写说明'}`)] : []),
      ...(instructions ? ['Agent 岗位指令（作为上下文，不改变权限）：', instructions] : []),
      '只返回一个 JSON 对象，不要 Markdown 代码围栏或其它文字。格式：{"version":1,"summary":"直接回答","metrics":[]}。无法从获准上下文确认时，在 summary 中说明。',
    ].join('\n');
  }
  const metrics = (snapshot.card?.metrics ?? []).map(({ id, name, value, unit, period }) => ({ id, name, value, unit, period }));
  const position = snapshot.agent?.position;
  const skills = Array.isArray(snapshot.agent?.skills) ? snapshot.agent.skills : [];
  const history = Array.isArray(snapshot.queryHistory) ? snapshot.queryHistory : [];
  return [
    query
      ? '请直接回答用户的问题，只使用下列冻结上下文及本次明确授权的只读资料。不得修改业务指标、创建或派发任务、联网或声称未实际读取或验证的数据。'
      : '请根据下列冻结上下文完成任务。只在冻结目标范围内工作，并遵循 DSH 当前配置与权限；不得声称未实际读取或验证的数据。',
    '工作台 Agent 名称和职责标识本任务岗位；模型以本次执行选择为准，工具权限不因岗位说明扩大。',
    `任务目标：${snapshot.goal}`,
    ...(snapshot.archiveRecovery ? [
      '这是从协作档案恢复的原任务。以下为用户确认的接续依据。请从注明的下一步开始，避免重新执行已记录的步骤。仅交付文字，metrics 必须为空。',
      JSON.stringify(snapshot.archiveRecovery.checkpoint),
      ...(snapshot.archiveRecovery.checkpoint.verifiedReferences?.length
        ? ['verifiedReferences 记录恢复时核对的成果路径和摘要。按这些引用说明所依据的证据；如任务仍需取得文件正文，请在成果中说明缺项。'] : []),
    ] : []),
    ...(query && snapshot.queryThread ? [`这是同一问答线程第 ${snapshot.queryThread.turnNumber} 轮；历史记录仅向模型提供最近 ${history.length} 轮问题和回答摘要。${snapshot.queryHistoryOmitted ? `更早 ${snapshot.queryHistoryOmitted} 轮未载入。` : ''}`] : []),
    ...(query ? history.flatMap((turn, index) => [`此前问题 ${index + 1}：${turn.question}`, `此前回答摘要 ${index + 1}：${turn.summary}`]) : []),
    ...(intent ? [`意图辅助说明：${intent.value} · ${intent.source === 'owner' ? 'Owner确认' : '规则建议'}；仅供理解目标，不扩大权限或自动启动。`] : []),
    `Agent 名称：${snapshot.agent.name}`,
    `Agent 职责：${snapshot.agent.description || '未填写'}`,
    ...(position ? [`冻结岗位说明（配置 ${position.id}）：${position.name}；${position.description || '未填写说明'}`] : []),
    ...(skills.length ? [
      '冻结技能说明（仅提供工作上下文，不增加模型、工具或资料权限）：',
      ...skills.map((skill) => `- 配置 ${skill.id}：${skill.name}；${skill.description || '未填写说明'}`),
    ] : []),
    ...(instructions ? ['Agent 岗位指令（作为任务上下文，不改变权限或工具范围）：', instructions] : []),
    ...(snapshot.temporaryAssignment ? [
      `本任务为仅限当前 handoff 的临时指派。Agent ID：${snapshot.agent.id}；项目：${snapshot.card.projectName}；临时职责原因：${snapshot.temporaryAssignment.reason}；冻结职责说明：${snapshot.agent.description || '未填写'}`,
      '本次临时职责不更改卡片永久负责人，也不扩大到其他任务。',
    ] : []),
    `业务卡片：${snapshot.card.title}`,
    `项目：${snapshot.card.projectName || '未归属项目'}`,
    `资料与口径：${snapshot.card.description || '未填写'}`,
    `已有指标：${JSON.stringify(metrics)}`,
    query
      ? '只返回一个 JSON 对象，不要 Markdown 代码围栏或其它文字。格式：{"version":1,"summary":"直接回答","metrics":[]}。查询只能返回空 metrics。'
      : '只返回一个 JSON 对象，不要 Markdown 代码围栏或其它文字。格式：{"version":1,"summary":"简短结果","metrics":[{"id":"已有指标ID","value":42,"period":"统计期间"}]}。',
    ...(query ? [] : [`summary 只写任务要求的成果正文，最多 ${handoffResultSummaryLimit(snapshot)} 字符。省略任务未要求的执行过程、权限、连接状态和指标回写说明。业务限制可以作为成果正文说明。`]),
    query
      ? '不要更新指标；无法从获准上下文确认时，在 summary 中说明。'
      : 'metrics 只可引用已有指标 ID；没有可回写的指标时返回空数组。数值必须来自冻结上下文的计算或已验证事实，不得编造；无法确认时在 summary 中说明。',
  ].join('\n');
}

export function parseExecutionOutput(text, snapshot, summaryLimit = null) {
  const trimmed = text.trim();
  const fencedPlan = (snapshot.ceoPlanScope || snapshot.ceoStaffingScope) && /^\x60\x60\x60(?:json)?\s*\n([\s\S]+?)\n\x60\x60\x60$/i.exec(trimmed);
  let value;
  try { value = JSON.parse(fencedPlan ? fencedPlan[1] : trimmed); }
  catch { throw new Error('Agent 返回的内容无法按 JSON 读取'); }
  if (snapshot.ceoStaffingScope) return { summary: JSON.stringify(normalizeCeoStaffingResponse(value, snapshot.ceoStaffingScope)), metrics: [] };
  if (snapshot.ceoPlanScope && (snapshot.ceoPlanScope.budgetRetry || typeof value?.kind === 'string')) {
    if (Object.hasOwn(value, 'metrics')) throw new Error('直接查询任务不得回写指标');
    const summary = JSON.stringify(normalizeCeoPlanResponse(value, snapshot));
    if (summary.length > 2000) throw new Error('CEO 方案超出长度限制');
    return { summary, metrics: [] };
  }
  if (!value || Object.keys(value).some((key) => !['version', 'summary', 'metrics'].includes(key)) || value.version !== 1 || typeof value.summary !== 'string' || !value.summary.trim() || !Array.isArray(value.metrics)) {
    throw new Error('Agent 返回内容不符合结构化结果格式');
  }
  const limit = summaryLimit ?? handoffResultSummaryLimit(snapshot);
  if (value.summary.length > limit) {
    throw new Error(`Agent 成果正文超过 ${limit} 字符，请缩短正文后提交。`);
  }
  if (hasInternalDeliveryAppendix(value.summary, snapshot)) {
    const error = new Error('Agent 结果包含内部执行说明。请核对会话原文并返工，只提交任务要求的成果正文。');
    error.code = 'RESULT_INTERNAL_EXECUTION_APPENDIX';
    throw error;
  }
  const metrics = new Map((snapshot.card?.metrics ?? []).map((metric) => [metric.id, metric]));
  if (snapshot.purpose === 'query' && value.metrics.length !== 0) throw new Error('直接查询任务不得回写指标');
  if (snapshot.archiveRecovery && value.metrics.length !== 0) throw new Error('档案恢复的文字续作不回写指标');
  const seen = new Set();
  for (const metric of value.metrics) {
    if (!metric || typeof metric.id !== 'string' || !metrics.has(metric.id) || seen.has(metric.id)) throw new Error('Agent 返回了未知或重复的指标 ID');
    if (Object.keys(metric).some((key) => !['id', 'value', 'period'].includes(key))) throw new Error('Agent 指标包含不支持的字段');
    if (!(metric.value === null || (typeof metric.value === 'number' && Number.isFinite(metric.value)))) throw new Error('Agent 指标值无效');
    if (metric.period !== undefined && (typeof metric.period !== 'string' || metric.period.length > 120)) throw new Error('Agent 指标统计期间无效');
    seen.add(metric.id);
  }
  return { summary: value.summary.trim(), metrics: value.metrics.map(({ id, value: metricValue, period }) => ({ id, value: metricValue, ...(period === undefined ? {} : { period }) })) };
}

function hasInternalDeliveryAppendix(summary, snapshot) {
  if (snapshot.purpose === 'query' || !snapshot.card || /过程记录|执行记录|运行记录|工作日志|执行复盘/.test(snapshot.goal ?? '')) return false;
  const tail = summary.trim().split(/\r?\n/).at(-1).trim();
  return /^\s*(?:\*\*)?说明\s*[:：]/.test(tail)
    && /(?:本次未连接外部项目账号或数据源|没有可回写的指标\s*[，,；;]?\s*metrics\s*(?:为空|为\s*\[\s*\]))/i.test(tail);
}

function eventFromFrame(frame) {
  if (frame?.type === 'event' && frame.event) return [frame.event];
  if (frame?.type === 'snapshot') {
    const entries = frame.records ?? [];
    return entries.map((entry) => entry?.event ?? entry).filter(Boolean);
  }
  return [];
}

function hasPromptTurn(events, requestId) {
  if (!requestId) return false;
  let currentTurn = null;
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.type === 'turn/start') {
      currentTurn = event.data?.turn ?? null;
    } else if (event.type === 'user/message' && event.data?.source?.kind === 'user' && currentTurn !== null
      && event.data.source.rpcId === requestId) {
      return true;
    } else if (event.type === 'turn/end' && event.data?.turn === currentTurn) {
      currentTurn = null;
    }
  }
  return false;
}
async function snapshotHistory(reader, sessionId, requestId, snapshotFrame, signal) {
  const events = new Map(eventFromFrame(snapshotFrame).map((event) => [event.seq, event]));
  let beforeSeq = events.size ? Math.min(...events.keys()) : snapshotFrame.cursor + 1;
  let hasMore = snapshotFrame.hasMore === true;
  while (!signal.aborted && hasMore && Number.isFinite(beforeSeq) && beforeSeq > 0 && !hasPromptTurn(events.values(), requestId)) {
    const page = await reader.page({
      address: { kind: 'session', sessionId },
      throughSeq: snapshotFrame.cursor,
      beforeSeq,
      maxMessages: 200,
    }, signal);
    if (signal.aborted) return [];
    const pageEvents = (page?.records ?? []).map((record) => record.event).filter(Boolean);
    if (pageEvents.length === 0) break;
    const nextBeforeSeq = Math.min(...pageEvents.map((event) => event.seq));
    if (nextBeforeSeq >= beforeSeq) break;
    for (const event of pageEvents) events.set(event.seq, event);
    beforeSeq = nextBeforeSeq;
    hasMore = page.hasMore === true;
  }
  return [...events.values()].sort((a, b) => a.seq - b.seq);
}

function textFromMessageEvent(event) {
  const parts = event.data?.message?.content ?? [];
  return Array.isArray(parts) ? parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('') : '';
}

function executionDiagnostic(endEvent, retry) {
  const reason = endEvent.data?.reason;
  const reasonKind = typeof reason?.kind === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(reason.kind)
    ? reason.kind
    : 'unknown';
  const rawCode = reason?.error?.code;
  const terminalCode = typeof rawCode === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) ? rawCode : null;
  const rawMessage = reason?.error?.message;
  const internalNativeError = ['native-text-model-request-not-authorized', 'native-text-model-route-not-authorized', 'native-text-model-request-budget-exhausted']
    .includes(rawMessage) ? rawMessage : null;
  const rateLimitedBeforeBlockedRetry = reasonKind === 'error' && terminalCode === 'UNKNOWN' && retry?.rateLimited
    && (internalNativeError === 'native-text-model-request-not-authorized' || internalNativeError === 'native-text-model-request-budget-exhausted');
  return {
    reasonKind,
    code: rateLimitedBeforeBlockedRetry ? 'RATE_LIMIT' : terminalCode,
    internalNativeError,
    retry: retry?.retry ?? null,
    maxRetries: retry?.maxRetries ?? null,
  };
}

function executionFailureMessage(diagnostic) {
  if (diagnostic.code === 'RATE_LIMIT') return diagnostic.internalNativeError
    ? '模型请求频率超限，随后重试被本任务的模型请求授权拦截。'
    : '模型请求频率超限，本次任务未完成。';
  if (diagnostic.internalNativeError === 'native-text-model-request-budget-exhausted') return '已批准的模型请求额度已用尽，本次任务未完成；未追加调用。';
  if (diagnostic.internalNativeError) return `Native 模型请求授权校验未通过（${diagnostic.internalNativeError}）；本次任务未完成。`;
  return `DSH 回合未正常完成（${diagnostic.reasonKind}${diagnostic.code ? `，${diagnostic.code}` : ''}）`;
}

function taskScopeDigest(handoff, modelSelection) {
  return createHash('sha256').update(JSON.stringify({
    handoffId: handoff.id,
    agentId: handoff.agentId, snapshot: handoff.snapshot, modelSelection,
  }), 'utf8').digest('hex');
}

export function createEventCollector({ requestId, snapshot, readSummaryLimit, complete, fail, interrupt, rotate, park, pressure, firstVisible }) {
  let currentTurn = null;
  let requestSeen = false;
  let inboxCandidate = null;
  let inboxRequestSeen = false;
  let otherUserSeen = false;
  let retry = null;
  let answer = '';
  let firstVisibleRecorded = false;
  let settled = false;
  const seenPressureEvents = new Set();
  let pendingPressureEvents = [];
  return async (event) => {
    if (settled || !event || typeof event.type !== 'string') return settled;
    if (event.type === 'agent/inbox/spliced' && event.data?.target === 'next-turn') {
      if (currentTurn === null) {
        const candidate = nativeRequestFromInboxEvent(event);
        if (candidate) {
          inboxCandidate = inboxCandidate ? { ambiguous: true } : candidate;
        } else if (Number.isSafeInteger(event.seq) && event.seq >= 0 && event.data.start === 0
          && Array.isArray(event.data.inserted) && event.data.inserted.length === 0
          && Number.isSafeInteger(event.data.removedCount) && event.data.removedCount >= 0) {
          if (event.data.removedCount > 0 && !inboxCandidate?.ambiguous) inboxCandidate = null;
        } else {
          inboxCandidate = { ambiguous: true };
        }
      }
      return false;
    }
    if (event.type === 'compaction/start') {
      if (currentTurn === null || event.data?.turn !== currentTurn) return false;
      const key = Number.isSafeInteger(event.seq) ? String(event.seq) : JSON.stringify(event);
      if (seenPressureEvents.has(key)) return false;
      seenPressureEvents.add(key);
      if (requestSeen) {
        await pressure?.(event);
      } else {
        pendingPressureEvents.push(event);
      }
      return false;
    }
    if (event.type === 'turn/start') {
      currentTurn = event.data?.turn ?? null;
      requestSeen = false;
      inboxRequestSeen = Boolean(requestId && Number.isSafeInteger(currentTurn) && currentTurn >= 0
        && inboxCandidate?.requestId === requestId && inboxCandidate.seq < event.seq);
      inboxCandidate = null;
      otherUserSeen = false;
      retry = null;
      answer = '';
      pendingPressureEvents = [];
      return false;
    }
    if (event.type === 'user/message' && event.data?.source?.kind === 'user' && currentTurn !== null) {
      if (requestId && event.data.source.rpcId === requestId) {
        requestSeen = true;
        for (const pressureEvent of pendingPressureEvents) await pressure?.(pressureEvent);
        pendingPressureEvents = [];
      }
      else otherUserSeen = true;
      return false;
    }
    if (event.type === 'llm/retry' && event.data?.turn === currentTurn && event.data.mode === 'normal'
      && Number.isSafeInteger(event.data.retry) && event.data.retry >= 0
      && Number.isSafeInteger(event.data.maxRetries) && event.data.maxRetries >= 0) {
      retry = { retry: event.data.retry, maxRetries: event.data.maxRetries, rateLimited: event.data.failure?.code === 'RATE_LIMIT' };
    }
    if (event.type === 'assistant/message' && event.data?.turn === currentTurn && requestSeen && !otherUserSeen) {
      answer = textFromMessageEvent(event);
      if (!firstVisibleRecorded && /\S/u.test(answer)) {
        firstVisibleRecorded = true;
        await firstVisible?.(event);
      }
    }
    if (event.type === 'turn/end' && event.data?.turn === currentTurn) {
      if (!requestSeen && inboxRequestSeen) {
        settled = true;
        const diagnostic = executionDiagnostic(event, retry);
        if (!otherUserSeen && diagnostic.reasonKind === 'error') {
          await fail(executionFailureMessage(diagnostic), diagnostic);
        } else {
          await interrupt?.('DSH 回合已结束，但缺少匹配的用户消息凭证；保留原会话供核对，未接受输出或重发提示');
        }
        return true;
      }
      if (requestSeen && otherUserSeen) {
        settled = true;
        await interrupt?.('同一 DSH 回合包含多个用户请求，无法确认原任务结果；保留原会话供手动恢复核对');
        return true;
      }
      if (requestSeen) {
        settled = true;
        const diagnostic = executionDiagnostic(event, retry);
        if (diagnostic.reasonKind !== 'completed') {
          await fail(executionFailureMessage(diagnostic), diagnostic);
          return true;
        }
        try {
          const rotation = await rotate?.(event);
          if (rotation === true) return true;
          if (rotation?.status === 'blocked') {
            const parkEvidence = (rotation.parkable === true || typeof rotation.switchIntentId === 'string')
              && Number.isSafeInteger(event.seq)
              ? { terminalSeq: event.seq, terminalTurn: String(event.data.turn), terminalReason: diagnostic.reasonKind,
                switchIntentId: rotation.switchIntentId ?? null, liveUpdateOperationId: rotation.liveUpdateOperationId ?? null }
              : null;
            const parked = parkEvidence ? await park?.(parkEvidence) : null;
            if (parked?.status === 'parked' || parked?.status === 'rotated') return true;
            await interrupt(`会话轮换未完成；已保留原会话与治理证据（${parked?.reason || rotation.reason || '状态不确定'}），不会重发提示`);
            return true;
          }
        } catch {
          await interrupt('会话轮换执行结果不确定；已保留原会话与治理证据，不会重发提示');
          return true;
        }
        if (!answer.trim()) {
          await fail('DSH 回合已结束，未收到任务结果正文。', { ...diagnostic, code: 'RESULT_TEXT_MISSING' });
          return true;
        }
        let result;
        try {
          result = parseExecutionOutput(answer, snapshot, readSummaryLimit?.());
        } catch (error) {
          const code = error?.code === 'RESULT_INTERNAL_EXECUTION_APPENDIX' ? error.code : 'RESULT_FORMAT_INVALID';
          await fail(error?.message ?? 'Agent 返回内容校验失败', { ...diagnostic, code });
          return true;
        }
        try {
          await complete(result);
        } catch (error) {
          if (error?.message === 'execution-session-governance-pending') {
            await interrupt('治理评估尚未完成；保留原Session与回合终态证据，不会重发提示');
          } else await fail(error?.message ?? 'Agent 返回内容校验失败', diagnostic);
        }
        return true;
      }
      currentTurn = null;
      requestSeen = false;
      otherUserSeen = false;
      retry = null;
      answer = '';
      pendingPressureEvents = [];
    }
    return false;
  };
}
const recoveredRunnerMode = Symbol('recovered-rework-runner');
const recoveredRunnerInternals = new WeakMap();
const recoveredRunnerAdapters = new WeakSet();

export class HandoffExecutor {
  constructor({ store, maintenance = null, sessionController, cwd, scopedRunner = null, scopedRunners = null, [recoveredRunnerMode]: recoveredRunner = false,
    agentRegistry = null, resolveExecutionModel = null, contextGovernance = null, createUserMessage = null,
    nativeSessionSettings = null, sessionTitle = null, getSessionTitle = null,
    boundContextSummary = null, logger = null, defineTool = null, hasNativeToolScope, additionalAgentTools = [], sessionLifecycle = null,
    getGoalWorkflowDecisionContext = null, getGoalWorkflowTaskContext = null, assertManualFileExecutionReady = null,
    resolveAdditionalAgentContext = null, authorizeHistoryRead = null, verifyResumePacketForTransition = null,
    authorizeSubagentDelegation = null, authorizeNativeModelRoute = null, loadTaskMemoryForPrompt = null,
    getNativeExecutionReadiness = () => ({ toolsReady: false, modelHookReady: false, nativeAuthorizationReady: false, requestIdentityReady: false }),
    authorizeNativeTaskRequest = () => false,
    verifyManagedSessionReuse = () => false,
    authorizeNativeToolOperation = async () => true, onHandoffTerminal = async () => {},
    completeNativeExecutionResult = (...args) => store.completeHandoffExecution(...args) }) {
    if (recoveredRunner) recoveredRunnerAdapters.add(this);
    this.store = store;
    this.maintenance = maintenance;
    this.sessionController = sessionController;
    this.nativeSessionSettings = nativeSessionSettings;
    this.sessionTitle = sessionTitle;
    this.getSessionTitle = typeof getSessionTitle === 'function' ? getSessionTitle : () => this.sessionTitle;
    this.scopedRunner = scopedRunner;
    this.scopedRunners = scopedRunners;
    this.agentRegistry = agentRegistry;
    this.resolveExecutionModel = resolveExecutionModel;
    this.authorizeNativeModelRoute = authorizeNativeModelRoute;
    this.loadTaskMemoryForPrompt = loadTaskMemoryForPrompt;
    this.getNativeExecutionReadiness = getNativeExecutionReadiness;
    this.authorizeNativeTaskRequest = authorizeNativeTaskRequest;
    this.verifyManagedSessionReuse = verifyManagedSessionReuse;
    this.authorizeNativeToolOperation = authorizeNativeToolOperation;
    this.onHandoffTerminal = onHandoffTerminal;
    this.completeNativeExecutionResult = completeNativeExecutionResult;
    this.contextGovernance = contextGovernance;
    this.sessionLifecycle = sessionLifecycle ?? (contextGovernance && agentRegistry
      && typeof store?.getAgentSessionState === 'function' && typeof store?.requestAgentSessionSwitch === 'function'
      && typeof store?.rotateAgentSessionExecution === 'function'
      ? new SessionLifecycle({ store, sessionController, agentRegistry, contextGovernance,
        authorizeHistoryRead, verifyResumePacketForTransition }) : null);
    this.additionalAgentTools = Array.isArray(additionalAgentTools) ? [...additionalAgentTools] : [];
    this.subagentTools = defineTool && typeof agentRegistry?.create === 'function' && typeof agentRegistry?.isOwnedBy === 'function'
      && typeof sessionController?.follow === 'function' && typeof sessionController?.page === 'function'
      && typeof store?.startAgentSubagentRun === 'function'
      ? createWorkbenchSubagentTools({ store, agentRegistry, sessionController, defineTool, createUserMessage,
        authorizeDelegation: authorizeSubagentDelegation,
        resolveCurrentAgentContext: (input) => this.resolveCurrentAgentContext(input) }) : null;
    if (this.subagentTools) this.additionalAgentTools.push(this.subagentTools);
    this.resolveAdditionalAgentContext = resolveAdditionalAgentContext;
    this.createUserMessage = createUserMessage;
    this.boundContextSummary = boundContextSummary;
    this.getGoalWorkflowDecisionContext = getGoalWorkflowDecisionContext;
    this.getGoalWorkflowTaskContext = getGoalWorkflowTaskContext;
    this.assertManualFileExecutionReady = assertManualFileExecutionReady;
    this.logger = logger;
    this.contextGovernanceTools = contextGovernance
      ? createWorkbenchContextGovernanceTools({ store, agentRegistry, contextGovernance, defineTool, hasNativeToolScope,
        sessionLifecycle: this.sessionLifecycle,
        authorizeToolOperation: (input) => this.authorizeNativeToolOperation(input),
        resolveAgentContext: (input) => this.resolveAgentContext(input),
        isExecutionWatched: (handoffId, requestId) => this.watches.get(handoffId)?.requestId === requestId
          && this.watches.get(handoffId)?.controller?.signal?.aborted === false })
      : null;
    this.cwd = cwd;
    this.watches = new Map();
    this.osStartOperations = new Map();
    this.modelSelectionLeases = new Map();
    this.governanceToolLeases = new Map();
    this.operations = new Set();
    this.startControllers = new Set();
    this.precreatedSessions = new Set();
    this.closed = false;
    recoveredRunnerInternals.set(this, (claim) => this.#startClaimed(claim));
    this.scheduler = recoveredRunner ? Object.freeze({ terminal: async () => {}, close: () => {}, idle: async () => {} }) : new HandoffScheduler({ store, runClaimed: (handoff) => this.#startClaimed(handoff),
      onTerminal: (handoffId) => this.notifyHandoffTerminal(handoffId),
      canAdmit: () => !this.maintenance?.isActive(),
      canStart: (handoffId) => !store.getNativeTextAuthorization?.(handoffId)
        || this.isNativeExecutionReady() });
  }

  isNativeExecutionReady() {
    const status = this.getNativeExecutionReadiness?.() ?? {};
    return status.toolsReady === true && status.modelHookReady === true
      && status.nativeAuthorizationReady === true && status.requestIdentityReady === true;
  }

  nativeExecutionReadiness() {
    const status = this.getNativeExecutionReadiness?.() ?? {};
    return { ...status, ready: this.isNativeExecutionReady() };
  }

  resolveAgentContext(input) {
    const governanceAction = ['context-governance-checkpoint', 'context-governance-rotation'].includes(input?.action);
    const workflowAction = typeof input?.action === 'string'
      && (input.action.startsWith('goal-workflow-') || input.action.startsWith('ceo-controlled-')
        || ['plan', 'dispatch', 'assign-review', 'submit', 'review', 'goal-target-attribution', 'assigned-goal-task-control'].includes(input.action));
    if ((!governanceAction && !workflowAction) || typeof input?.handoff?.id !== 'string') throw new Error('agent-tool-context-invalid');
    const handoff = this.store.getHandoff(input.handoff.id);
    if (handoff?.snapshot?.purpose === 'query' && !governanceAction) throw new Error('query-business-tool-forbidden');
    const hasActiveWatch = this.watches.get(handoff?.id)?.controller?.signal?.aborted === false
      && this.watches.get(handoff?.id)?.requestId === handoff?.execution?.requestId;
    if (!handoff || handoff.id !== input.handoff.id
      || (!['starting', 'running'].includes(handoff.execution.status) && !(handoff.execution.status === 'interrupted' && hasActiveWatch))
      || !handoff.execution.sessionId || !handoff.execution.requestId) throw new Error('context-governance-agent-context-unavailable');

    let initiator;
    try { initiator = this.agentRegistry?.currentInitiator?.(); } catch {}
    const sessionId = initiator?.session?.id;
    if (!initiator || typeof initiator.id !== 'string' || typeof sessionId !== 'string'
      || initiator.id !== sessionId || sessionId !== handoff.execution.sessionId) {
      throw new Error('context-governance-agent-context-unavailable');
    }
    let registered;
    try { registered = this.agentRegistry.get(sessionId); } catch {}
    if (registered !== initiator) throw new Error('context-governance-agent-context-unavailable');

    const statuses = hasActiveWatch ? ['starting', 'running', 'interrupted'] : ['starting', 'running'];
    const activeUsages = this.store.listAgentSessionUsages(undefined, { sessionId, statuses })
      .filter((usage) => usage.sessionId === sessionId && statuses.includes(usage.status));
    if (activeUsages.length !== 1 || activeUsages[0].taskId !== handoff.id
      || activeUsages[0].requestId !== handoff.execution.requestId
      || activeUsages[0].employeeId !== handoff.agentId) throw new Error('context-governance-agent-task-binding-invalid');
    const employee = this.store.getEnabledAgentProfile(handoff.agentId);
    if (!employee || handoff.snapshot.agent?.id !== handoff.agentId) throw new Error('context-governance-agent-unavailable');
    const context = {
      handoffId: handoff.id,
      taskId: handoff.id,
      actorId: employee.id,
      sessionId,
      requestId: handoff.execution.requestId,
      role: employee.id === DEFAULT_ARCHIVE_AGENT_ID ? 'archive_governance' : 'executor',
    };
    if (!workflowAction) return context;
    if (typeof this.resolveAdditionalAgentContext !== 'function') throw new Error('goal-workflow-context-unavailable');
    const resolved = this.resolveAdditionalAgentContext({ ...input, handoff, actorId: employee.id, sessionId,
      requestId: handoff.execution.requestId });
    if (!resolved || resolved.actorId !== employee.id || resolved.sessionId !== sessionId
      || resolved.handoffId !== handoff.id || typeof resolved.taskId !== 'string'
      || resolved.requestId !== handoff.execution.requestId
      || !['ceo', 'coordinator', 'executor', 'task_workflow', 'reviewer'].includes(resolved.role)) {
      throw new Error('goal-workflow-context-invalid');
    }
    return { ...context, ...resolved };
  }

  notifyHandoffTerminal(handoffId, terminalKind = null, terminalDiagnostic = null) {
    const operation = Promise.resolve().then(() => this.onHandoffTerminal(handoffId, { terminalKind, terminalDiagnostic })).catch((error) => {
      try { this.logger?.warn?.(`dsh-workbench: handoff terminal capture failed: ${error?.message ?? error}`); } catch {}
    });
    this.operations.add(operation);
    return operation.finally(() => this.operations.delete(operation));
  }

  resolveCurrentAgentContext({ action } = {}) {
    if (typeof action !== 'string' || !(action.startsWith('context-governance-') || action.startsWith('session-governance-')
      || ['archive-maintenance-dispatch-list', 'archive-maintenance-dispatch-acknowledge',
        'archive-maintenance-assignment-resolve'].includes(action)
      || action === 'employee-subagent' || action === 'task-memory-read' || action === 'ceo-controlled-tool')) {
      throw new Error('agent-current-context-action-invalid');
    }
    let initiator;
    try { initiator = this.agentRegistry?.currentInitiator?.(); } catch {}
    const sessionId = initiator?.session?.id;
    if (!initiator || typeof initiator.id !== 'string' || typeof sessionId !== 'string' || initiator.id !== sessionId) {
      throw new Error('agent-current-context-unavailable');
    }
    let registered;
    try { registered = this.agentRegistry.get(sessionId); } catch {}
    if (registered !== initiator) throw new Error('agent-current-context-unavailable');
    const usages = this.store.listAgentSessionUsages(undefined, {
      sessionId, statuses: ['starting', 'running', 'interrupted'],
    }).filter((usage) => {
      if (usage.sessionId !== sessionId) return false;
      if (['starting', 'running'].includes(usage.status)) return true;
      const watch = this.watches.get(usage.taskId);
      return usage.status === 'interrupted' && watch?.requestId === usage.requestId
        && watch.controller?.signal?.aborted === false;
    });
    if (usages.length !== 1) throw new Error('agent-current-context-assignment-invalid');
    const usage = usages[0];
    const handoff = this.store.getHandoff(usage.taskId);
    if (handoff?.snapshot?.purpose === 'query'
      && !(action.startsWith('context-governance-') || action.startsWith('session-governance-'))) {
      throw new Error('query-business-tool-forbidden');
    }
    const employee = handoff && this.store.getEnabledAgentProfile(usage.employeeId);
    const binding = employee && this.store.getAgentSessionState({ employeeId: employee.id, taskId: usage.taskId })
      .find((item) => item.isCurrent);
    if (!handoff || handoff.agentId !== usage.employeeId || handoff.execution.sessionId !== sessionId
      || handoff.execution.requestId !== usage.requestId || !binding || binding.sessionId !== sessionId
      || !employee || handoff.snapshot.agent?.id !== employee.id) throw new Error('agent-current-context-assignment-invalid');
    return {
      actorId: employee.id,
      role: employee.id === DEFAULT_ARCHIVE_AGENT_ID ? 'archive_governance' : 'executor',
      taskId: handoff.id,
      handoffId: handoff.id,
      sessionId,
      requestId: usage.requestId,
      employee,
      handoff,
    };
  }

  start(handoffId) {
    if (this.maintenance?.isActive()) throw new Error(UPDATE_MAINTENANCE_ACTIVE);
    const requested = this.store.getHandoff(handoffId);
    if (requested?.snapshot?.ceoPlanScope && (!this.store.isCurrentCeoGoalPlanHandoff(handoffId)
      || !this.store.getNativeTextAuthorization(handoffId))) throw new Error('ceo-plan-scope-unavailable');
    if (this.store.hasCurrentOsExecutionGrant?.(handoffId)) {
      const existingHandoff = requested;
      if (existingHandoff && existingHandoff.execution.status !== 'pending') return Promise.resolve(existingHandoff);
      if (existingHandoff?.execution.queue) return this.scheduler.start(handoffId);
    }
    const osProof = this.store.getOsExecutionPreparedPlan?.(handoffId);
    if (osProof?.mode === 'os-prepared-proof') {
      const operationKey = `${osProof.grantId}:${osProof.planDigest}`;
      const existing = this.osStartOperations.get(handoffId);
      if (existing) {
        if (existing.key !== operationKey) throw new Error('os-execution-start-already-preparing');
        return existing.operation;
      }
      const runner = this.scopedRunners && Object.hasOwn(this.scopedRunners, osProof.runnerId)
        ? this.scopedRunners[osProof.runnerId] : null;
      if (!runner || typeof runner.probeEnvironment !== 'function') throw new Error('os-runner-host-provider-unavailable');
      const operation = Promise.resolve().then(() => runner.probeEnvironment({ proof: structuredClone(osProof) }))
        .then(() => this.scheduler.start(handoffId));
      this.osStartOperations.set(handoffId, { key: operationKey, operation });
      this.operations.add(operation);
      return operation.finally(() => {
        this.operations.delete(operation);
        if (this.osStartOperations.get(handoffId)?.operation === operation) this.osStartOperations.delete(handoffId);
      });
    }
    if (this.store.hasCurrentOsExecutionGrant?.(handoffId)) throw new Error('os-execution-plan-unavailable-no-native-fallback');
    if (this.store.getNativeTextAuthorization?.(handoffId)) {
      if (!this.isNativeExecutionReady()) throw new Error('native-text-host-controls-not-ready');
      if (requested?.execution.status === 'pending') this.assertManualFileExecutionReady?.(handoffId);
    }
    const operation = this.scheduler.start(handoffId);
    this.operations.add(operation);
    return operation.finally(() => this.operations.delete(operation));
  }

  enqueueAssignedGoalTask(handoffId, consumeAssignedGoalTask) {
    if (this.closed) throw new Error('execution-adapter-closed');
    if (this.store.getNativeTextAuthorization?.(handoffId)) {
      if (!this.isNativeExecutionReady()) throw new Error('native-text-host-controls-not-ready');
      this.assertManualFileExecutionReady?.(handoffId);
    }
    return this.scheduler.enqueueAssignedGoalTask(handoffId, consumeAssignedGoalTask);
  }

  cancelQueued(handoffId) {
    if (this.closed) throw new Error('execution-adapter-closed');
    return this.scheduler.cancel(handoffId);
  }

  async cancelOsExecution(handoffId) {
    const handoff = this.store.getHandoff(handoffId);
    const requestId = handoff?.execution?.requestId;
    const sessionId = handoff?.execution?.sessionId;
    const runnerId = requestId && sessionId ? this.store.getExecutionSourceId(handoffId, requestId, sessionId) : null;
    const runner = typeof runnerId === 'string' && this.scopedRunners && Object.hasOwn(this.scopedRunners, runnerId)
      ? this.scopedRunners[runnerId] : null;
    if (!runner || typeof runner.cancel !== 'function' || !requestId || !sessionId) return { status: 'not-os-execution' };
    const watch = this.watches.get(handoffId);
    const cancellation = runner.cancel({ handoffId, requestId, sessionId });
    if (watch?.requestId === requestId) {
      watch.controller.abort();
    }
    const result = await cancellation;
    if (watch?.requestId === requestId) await watch.promise;
    const current = this.store.getHandoff(handoffId);
    if (current && ['starting', 'running'].includes(current.execution.status)
      && current.execution.requestId === requestId && current.execution.sessionId === sessionId) {
      this.store.failHandoffExecution(handoffId, 'OS任务已取消；保留原request，未知结果不会重发', 'interrupted', null, { sessionId, requestId });
    }
    return { status: result?.status === 'completed' ? 'terminal-result-pending-refresh' : 'cancelled-or-unknown',
      handoff: this.store.getHandoff(handoffId) };
  }

  getExecutionQueueWait() {
    return this.scheduler.getExecutionQueueWait?.() ?? null;
  }

  async setExecutionConcurrency(maxConcurrent) {
    if (this.closed) throw new Error('execution-adapter-closed');
    const settings = this.store.setExecutionConcurrency(maxConcurrent);
    await this.scheduler.pump();
    return settings;
  }

  async #startClaimed(claim, { managedSession = false, resumePacket = null, sourceSessionId = null } = {}) {
    if (this.closed) throw new Error('execution-adapter-closed');
    const handoffId = claim.id;
    const requestId = claim.execution.requestId;
    const sessionId = claim.execution.sessionId;
    const handoff = claim;
    const managedReuseRow = this.store.getManagedSessionReuseForHandoff?.(handoffId) ?? null;
    const executionChoice = this.store.getManagedSessionExecutionChoice?.(handoffId) ?? null;
    const governedRecovery = this.store.getManagedSessionGovernedRecoveryExecutionProof?.(handoffId, sessionId, requestId, 'create') === true;
    const endedReuse = executionChoice?.choiceSource === 'agent' && executionChoice.mode === 'reuse'
      && managedReuseRow?.status === 'completed' && managedReuseRow.sourceSessionId !== sessionId;
    const managedReuse = executionChoice?.mode === 'reuse' && !governedRecovery && !endedReuse ? managedReuseRow : null;
    managedSession = managedSession || Boolean(managedReuse);
    const query = handoff.snapshot?.purpose === 'query';
    if (!handoff) throw new Error('handoff-not-found');
    if (handoff.execution.status !== 'starting' || !requestId || !sessionId) throw new Error('handoff-queue-claim-invalid');
    if (this.store.getNativeTextAuthorization?.(handoffId) && !this.isNativeExecutionReady()) {
      this.store.releaseUnstartedExecutionClaim(handoffId, requestId, sessionId);
      throw new Error('native-text-host-controls-not-ready');
    }
    let createProof;
    let boundScopedRunner = null;
    let managedReuseAgent = null;
    const assertManagedReuseAgent = () => {
      if (managedReuse && executionChoice?.choiceSource === 'agent' && (!managedReuseAgent || this.agentRegistry.get(sessionId) !== managedReuseAgent
        || managedReuseAgent.session?.id !== sessionId)) throw new Error('managed-session-reuse-live-session-changed');
    };
    try {
      if (executionChoice?.mode === 'reuse' && !governedRecovery && !endedReuse && (!managedReuse || executionChoice.assignmentId !== managedReuse.assignmentId
        || !['starting', 'running'].includes(managedReuse.status))) throw new Error('managed-session-reuse-selection-invalid');
      createProof = this.store.assertExecutionIsolation({ handoffId, phase: 'create', requestId, sessionId });
      if (createProof.mode === 'native-text-proof') this.assertManualFileExecutionReady?.(handoffId);
      if (executionChoice?.nativeSessionSettingsInvalid) throw new Error('managed-session-native-settings-invalid');
      if (executionChoice?.nativeSessionSettings && (executionChoice.mode !== 'new' || executionChoice.choiceSource !== 'owner'
        || executionChoice.nativeSessionSettings.nativeAuthorizationId !== executionChoice.nativeAuthorizationId
        || executionChoice.nativeAuthorizationId !== createProof.authorizationId || createProof.mode !== 'native-text-proof')) {
        throw new Error('managed-session-native-settings-binding-changed');
      }
      if (executionChoice?.nativeSessionSettings && (typeof this.nativeSessionSettings?.create !== 'function'
        || typeof this.nativeSessionSettings?.verify !== 'function')) {
        throw new Error('dsh-native-session-settings-unavailable');
      }
      if (executionChoice?.nativeSessionSettings && this.precreatedSessions.has(sessionId)) {
        this.precreatedSessions.delete(sessionId);
        throw new Error('managed-session-native-settings-precreated-session-unsupported');
      }
      if (createProof.mode === 'native-text-proof' && (typeof this.authorizeNativeModelRoute !== 'function'
        || typeof this.loadTaskMemoryForPrompt !== 'function' || !this.contextGovernanceTools
        || !query && !this.additionalAgentTools.some((tools) => tools?.nativeTextAccess === true))) {
        throw new Error('native-text-host-controls-unavailable');
      }
      if (['trusted-scope-proof', 'os-prepared-proof'].includes(createProof.mode)) {
        const runner = this.scopedRunners
          ? (Object.hasOwn(this.scopedRunners, createProof.runnerId) ? this.scopedRunners[createProof.runnerId] : null)
          : this.scopedRunner;
        if (!runner || typeof runner.runnerId !== 'string'
          || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(runner.runnerId)
          || typeof runner.create !== 'function' || typeof runner.prompt !== 'function'
          || typeof runner.follow !== 'function' || typeof runner.page !== 'function') {
          throw new Error('scoped-runner-unavailable');
        }
        if (runner.runnerId !== createProof.runnerId) throw new Error('scoped-runner-proof-mismatch');
        this.store.bindExecutionSource(handoffId, requestId, sessionId, runner.runnerId);
        boundScopedRunner = runner;
      }
    } catch (error) { this.store.releaseUnstartedExecutionClaim(handoffId, requestId, sessionId); throw error; }

    const controller = new AbortController();
    this.startControllers.add(controller);
    let promptInvoked = false;
    let explicitPromptRejection = false;
    let modelSelection = null;
    let executionSessionAgent = null;
    let sessionTitle = null;
    try {
      if (createProof.mode === 'native-text-proof' && !managedSession) {
        try { sessionTitle = this.getSessionTitle(); } catch {}
        if (typeof sessionTitle?.get !== 'function' || typeof sessionTitle?.rename !== 'function') {
          throw new Error('native-session-title-controls-unavailable');
        }
      }
      modelSelection = boundScopedRunner ? null : await this.#resolveExecutionModel(
        handoff.snapshot.agent.id, handoff.execution.modelSelection ?? undefined);
      const creator = boundScopedRunner ?? this.sessionController;
      let created;
      if (managedSession) {
        const liveAgent = this.#liveAgentForSession(sessionId, true);
        if (managedReuse) {
          managedReuseAgent = liveAgent;
          assertManagedReuseAgent();
        }
        await liveAgent.whenIdle();
        if (this.agentRegistry.get(sessionId) !== liveAgent || liveAgent.session?.id !== sessionId) throw new Error('continuation-managed-session-changed');
        assertManagedReuseAgent();
        if (managedReuse && this.verifyManagedSessionReuse({ handoffId, sessionId, phase: 'create' }) !== true) {
          throw new Error('managed-session-reuse-history-authorization-changed');
        }
        created = { sessionId };
      } else {
        created = this.precreatedSessions.delete(sessionId)
          ? { sessionId }
          : executionChoice?.nativeSessionSettings
            ? await this.nativeSessionSettings.create({ selection: executionChoice.nativeSessionSettings, sessionId })
            : await creator.create({ cwd: this.cwd, sessionId, ...(['trusted-scope-proof', 'os-prepared-proof'].includes(createProof.mode) ? { scopeProof: structuredClone(createProof) } : {}) });
      }
      if (this.closed) throw new Error('execution-adapter-closed');
      if (created?.sessionId !== sessionId) throw new Error('DSH 返回的会话 ID 与请求不一致');
      if (createProof.mode === 'native-text-proof' && !managedSession) {
        const agent = this.#liveAgentForSession(sessionId, true);
        try {
          const currentTitle = await sessionTitle.get(agent.session);
          if (currentTitle?.source?.kind !== 'user' || !currentTitle?.title) {
            const title = currentTitle?.title?.trim() || handoff.snapshot.card?.title?.trim() || '工作台查询';
            await sessionTitle.rename(agent.session, title);
            const pinnedTitle = await sessionTitle.get(agent.session);
            if (pinnedTitle?.title !== title || pinnedTitle?.source?.kind !== 'user') {
              throw new Error('native-session-title-pin-unverified');
            }
          }
        } catch { throw new Error('native-session-title-pin-unverified'); }
      }
      let promptProof;
      try { promptProof = this.store.assertExecutionIsolation({ handoffId, phase: 'prompt', requestId, sessionId }); }
      catch { throw new Error('隔离条件在会话创建后变化；已创建空会话但未发送任务提示'); }
      if (createProof.mode === 'trusted-scope-proof'
        && (promptProof.mode !== 'trusted-scope-proof' || promptProof.permissionRequestId !== createProof.permissionRequestId
          || promptProof.scopeSignature !== createProof.scopeSignature || promptProof.authorizationRef !== createProof.authorizationRef
          || promptProof.assignmentDigest !== createProof.assignmentDigest || promptProof.expiresAt !== createProof.expiresAt
          || promptProof.runnerId !== createProof.runnerId || boundScopedRunner?.runnerId !== promptProof.runnerId)) {
        throw new Error('隔离范围在会话创建后变化；已创建空会话但未发送任务提示');
      }
      if (createProof.mode === 'os-prepared-proof'
        && (promptProof.mode !== 'os-prepared-proof' || promptProof.grantId !== createProof.grantId
          || promptProof.permissionRequestId !== createProof.permissionRequestId || promptProof.scopeSignature !== createProof.scopeSignature
          || promptProof.snapshotDigest !== createProof.snapshotDigest || promptProof.planDigest !== createProof.planDigest
          || promptProof.policySignature !== createProof.policySignature || promptProof.authorizationRef !== createProof.authorizationRef
          || promptProof.backendId !== createProof.backendId || promptProof.backendVersion !== createProof.backendVersion
          || promptProof.nativeBinarySha256 !== createProof.nativeBinarySha256 || promptProof.expiresAt !== createProof.expiresAt
          || boundScopedRunner?.runnerId !== promptProof.runnerId)) {
        throw new Error('隔离准备计划在启动前变化；未启动OS命令');
      }
      if (!boundScopedRunner) {
        this.store.setHandoffExecutionModelSelection(handoffId, requestId, sessionId, modelSelection);
        if ((this.sessionLifecycle || recoveredRunnerAdapters.has(this)) && !managedReuse) {
          if (typeof this.store.recordAgentSession !== 'function') throw new Error('agent-session-store-unavailable');
          this.store.recordAgentSession({ employeeId: handoff.agentId, taskId: handoffId, handoffId, sessionId,
            stage: 'active', scopeDigest: taskScopeDigest(handoff, modelSelection), modelSelection });
        }
        const agent = this.#liveAgentForSession(sessionId, modelSelection.source === 'agent' || Boolean(this.contextGovernance) || this.additionalAgentTools.length > 0);
        if (agent) {
          executionSessionAgent = agent;
          this.#acquireModelSelection(agent, handoffId, requestId, modelSelection,
            createProof.mode === 'native-text-proof' ? (route) => {
              if (this.authorizeNativeTaskRequest({ agent, handoffId, sessionId, requestId, turn: route.turn }) !== true) return { authorized: false };
              return this.authorizeNativeModelRoute({ handoffId, sessionId, requestId, provider: route.provider, model: route.model });
            } : null);
          if (this.contextGovernance || this.additionalAgentTools.length) this.#acquireGovernanceTools(agent, handoffId, requestId,
            createProof.mode === 'native-text-proof');
        }
        this.#recordRuntimeStatus(handoffId, sessionId, requestId, 'created', {
          progress: `DSH 原生会话已创建；模型意向为 ${modelSelection.source}${modelSelection.selection ? `（${modelSelection.selection.provider}/${modelSelection.selection.model}）` : ''}。`,
          blockers: [], nextStep: '向已创建的原会话发送本任务提示，并继续追读该会话。',
        });
      }
      const executionAgent = boundScopedRunner?.handlesAgentInstructions
        ? null
        : this.store.getEnabledAgentProfile(handoff.snapshot.agent.id);
      if (!boundScopedRunner?.handlesAgentInstructions && !executionAgent) throw new Error('任务 Agent 已不可用；未发送任务提示');
      const switchIntent = this.store.getAgentSessionSwitchRequests?.({ taskId: handoffId })
        ?.find((item) => item.status === 'draining' && item.targetSessionId === sessionId && item.targetRequestId === requestId);
      let promptText = switchIntent
        ? loadTaskResumeContext({ handoff, packet: switchIntent.resumePacket, fromSessionId: switchIntent.fromSessionId,
          toSessionId: sessionId, instructions: executionAgent?.instructions ?? '' })
        : resumePacket
          ? loadTaskResumeContext({ handoff, packet: resumePacket, fromSessionId: sourceSessionId ?? sessionId,
            toSessionId: sessionId, instructions: executionAgent?.instructions ?? '', sameSessionContinuation: managedSession })
          : buildExecutionPrompt(handoff.snapshot, executionAgent?.instructions ?? '');
      const workflowTaskContext = this.getGoalWorkflowTaskContext?.({ handoff, sessionId, requestId });
      if (workflowTaskContext !== null && workflowTaskContext !== undefined) {
        if (typeof workflowTaskContext !== 'string' || !workflowTaskContext.trim()) throw new Error('goal-workflow-task-context-invalid');
        promptText += `\n\n${workflowTaskContext}`;
      }
      const decisionContext = this.getGoalWorkflowDecisionContext?.({ handoff, sessionId, requestId });
      if (decisionContext !== null && decisionContext !== undefined) {
        if (typeof decisionContext !== 'string' || !decisionContext.trim()) throw new Error('goal-workflow-decision-context-invalid');
        promptText += `\n\n${decisionContext}`;
      }
      if (createProof.mode === 'native-text-proof' && createProof.allowArchiveExcerpts) {
        const memory = await this.loadTaskMemoryForPrompt({ handoff, sessionId, requestId });
        if (!memory || !['ready','no-matching-documents'].includes(memory.status)) throw new Error('native-text-memory-load-unavailable');
        if (memory.documents?.length) promptText += `\n\n获准的正式档案记忆片段（来源与读取回执随任务保存）：\n${memory.documents.map((item) => `来源：${item.relativePath}\n${item.text}`).join('\n\n')}`;
      }
      if (switchIntent) await this.sessionLifecycle.verifyResumePacketForPrompt(switchIntent.intentId);
      if (executionChoice?.nativeSessionSettings && this.nativeSessionSettings.verify({ selection: executionChoice.nativeSessionSettings, sessionId }) !== true) {
        throw new Error('managed-session-native-settings-changed');
      }
      const dshFileToolGrant = createProof.mode === 'native-text-proof'
        ? this.store.getNativeTextAuthorization(handoffId) : null;
      if (dshFileToolGrant?.allowDshFileTools === true) {
        const settings = executionChoice?.nativeSessionSettings;
        if (dshFileToolGrant.authorizationId !== createProof.authorizationId
          || !['active', 'exhausted'].includes(dshFileToolGrant.status) || dshFileToolGrant.revokedAt
          || Date.now() >= dshFileToolGrant.expiresAt || !executionChoice || executionChoice.mode !== 'new'
          || executionChoice.nativeAuthorizationId !== dshFileToolGrant.authorizationId
          || settings?.nativeAuthorizationId !== dshFileToolGrant.authorizationId
          || typeof settings.workspaceCanonicalPath !== 'string' || !settings.workspaceCanonicalPath
          || this.nativeSessionSettings?.verify?.({ selection: settings, sessionId }) !== true) {
          throw new Error('native-dsh-file-tools-workspace-binding-unavailable');
        }
        const readOnly = dshFileToolGrant.goalWorkflowStage?.role === 'reviewer' || settings.presetSpec?.sandbox === 'read-only';
        promptText += `\n\n本任务明确授权的本地文本工具：${readOnly ? '仅可读取（read），不可写入或编辑' : '读取、写入、编辑（read/write/edit）'}；范围仅限已绑定 DSH 工作区 ${settings.workspaceCanonicalPath}。读取内容和工具结果会发给本次所选模型。档案片段工具未授权；若绑定工作区包含档案目录，其中的文本文件仍在本次文件工具范围内。glob、grep、图片、工作区切换、终端、PTY、网络及其它工具未授权；不得尝试通过其它工具绕过。写入/升权沿用 DSH 当前权限预设和原生审批。此路径检查是范围拒绝，不是系统级隔离；文件可能在检查后并发变化。`;
      }
      assertManagedReuseAgent();
      if (managedReuse) {
        if (this.verifyManagedSessionReuse({ handoffId, sessionId, phase: 'prompt' }) !== true) {
          throw new Error('managed-session-reuse-history-authorization-changed');
        }
        const latestPromptProof = this.store.assertExecutionIsolation({ handoffId, phase: 'prompt', requestId, sessionId });
        if (latestPromptProof.managedSessionReuseDigest !== createProof.managedSessionReuseDigest
          || latestPromptProof.authorizationId !== createProof.authorizationId) throw new Error('managed-session-reuse-binding-changed');
      }
      if (managedReuse || switchIntent) this.store.assertExecutionIsolation({ handoffId, phase: 'prompt', requestId, sessionId });
      if (modelSelection?.source === 'agent') {
        // DSH fixes the session's model before the agent/request hook runs.
        if (this.#liveAgentForSession(sessionId, true) !== executionSessionAgent) throw new Error('dsh-agent-session-unavailable');
        const sessionModel = executionSessionAgent.model;
        if (createProof.mode === 'native-text-proof') {
          if (typeof sessionModel?.select !== 'function') throw new Error('dsh-agent-session-model-selection-unavailable');
          if (this.store.assertExecutionIsolation({ handoffId, phase: 'prompt', requestId, sessionId }).authorizationId !== createProof.authorizationId) {
            throw new Error('native-text-model-route-not-authorized');
          }
        }
        const selected = modelSelection.selection;
        const current = sessionModel?.current?.();
        if (typeof sessionModel?.select === 'function' && (selected.provider !== current?.provider || selected.model !== current?.model)) {
          sessionModel.select(selected);
          if (typeof sessionModel.current === 'function') {
            const applied = sessionModel.current();
            if (applied?.provider !== selected.provider || applied?.model !== selected.model) throw new Error('execution-model-selection-changed');
          }
        }
      }
      this.#trackSessionWatch({ handoffId, sessionId, requestId, snapshot: handoff.snapshot, controller });
      if (createProof.mode === 'native-text-proof') this.store.markHandoffPromptIntent(handoffId, requestId, sessionId, createProof.authorizationId);
      const osPromptIntent = createProof.mode === 'os-prepared-proof'
        ? this.store.markOsExecutionPromptIntent({ handoffId, requestId, sessionId, grantId: createProof.grantId, planDigest: createProof.planDigest })
        : null;
      promptInvoked = true;
      const prompter = boundScopedRunner ?? this.sessionController;
      const requestStartedAt = new Date().toISOString();
      try { this.store.recordHandoffTelemetry(handoffId, sessionId, requestId, { requestStartedAt }); } catch {}
      const admitted = await prompter.prompt({
        sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: promptText }],
        ...(['trusted-scope-proof', 'os-prepared-proof'].includes(createProof.mode) ? { scopeProof: structuredClone({ ...promptProof, ...(osPromptIntent ?? {}) }) } : {}),
      }, controller.signal);
      if (createProof.mode === 'os-prepared-proof') {
        const evidence = admitted?.appliedEvidence;
        if (admitted?.accepted !== true || evidence?.kind !== 'native_os_isolation'
          || evidence.enforcementLayer !== 'fixed_sdk_spawn_contract' || evidence.evidenceLevel !== 'request-bound-sdk-contract'
          || evidence.runnerId !== createProof.runnerId
          || evidence.grantId !== createProof.grantId || evidence.handoffId !== handoffId
          || evidence.requestId !== requestId || evidence.sessionId !== sessionId
          || evidence.permissionRequestId !== createProof.permissionRequestId
          || evidence.scopeSignature !== createProof.scopeSignature || evidence.planDigest !== createProof.planDigest
          || evidence.environmentEvidenceDigest !== createProof.environmentEvidenceDigest
          || evidence.promptIntentId !== osPromptIntent?.intentId || evidence.promptIntentAt !== osPromptIntent?.intentAt
          || evidence.policySignature !== createProof.policySignature || evidence.backendId !== createProof.backendId
          || evidence.backendVersion !== createProof.backendVersion || evidence.nativeBinarySha256 !== createProof.nativeBinarySha256
          || evidence.expiresAt !== createProof.expiresAt || typeof evidence.taskInstanceId !== 'string' || !evidence.taskInstanceId) {
          throw new Error('OS隔离进程未返回绑定当前任务的实例证据；结果保持未知');
        }
      }
      const afterAdmission = this.store.getHandoff(handoffId);
      if (afterAdmission?.execution.sessionId !== sessionId || afterAdmission.execution.requestId !== requestId) {
        controller.abort();
        this.#releaseExecutionLeases(handoffId, requestId);
        return afterAdmission;
      }
      if (this.closed || controller.signal.aborted) throw new Error('execution-adapter-closed');
      if (admitted?.accepted !== true) {
        explicitPromptRejection = true;
        throw new Error('DSH 未接纳任务提示词');
      }
      if (switchIntent) this.store.updateAgentSessionSwitchRequest(switchIntent.intentId, { status: 'completed',
        ...(governedRecovery ? { resumePacket: switchIntent.resumePacket } : {}) });
      const current = this.store.getHandoff(handoffId);
      if (!boundScopedRunner && current?.execution.status === 'starting') this.#recordRuntimeStatus(handoffId, sessionId, requestId, 'prompted', {
        progress: 'DSH 已接纳本任务提示，Host 正在追读同一会话的回合状态。',
        blockers: [], nextStep: '继续读取原会话结果；刷新时只追读，不重发提示。',
      });
      const marked = this.store.markHandoffRunning(handoffId);
      if (!boundScopedRunner && marked?.execution.status === 'running') this.#recordRuntimeStatus(handoffId, sessionId, requestId, 'running', {
        progress: '工作台已记录运行状态，正在追读 DSH 原会话。',
        blockers: [], nextStep: '等待原会话回合结束并校验结构化结果。',
      });
      return this.store.getHandoff(handoffId);
    } catch (error) {
      const currentAtCatch = this.store.getHandoff(handoffId);
      if (currentAtCatch?.execution.sessionId !== sessionId || currentAtCatch.execution.requestId !== requestId) {
        controller.abort();
        this.#releaseExecutionLeases(handoffId, requestId);
        return currentAtCatch;
      }
      if (managedReuse && !promptInvoked
        && this.store.getManagedSessionReuseForHandoff?.(handoffId)?.status === 'unknown') {
        controller.abort();
        this.#releaseExecutionLeases(handoffId, requestId);
        const released = this.store.releaseUnstartedExecutionClaim(handoffId, requestId, sessionId);
        if (released?.execution.status === 'pending' && released.execution.queue?.state === 'queued_paused') return released;
      }
      const active = this.watches.get(handoffId);
      const ownsActiveWatch = active?.requestId === requestId && active.controller === controller;
      const uncertainPrompt = promptInvoked && !explicitPromptRejection && !controller.signal.aborted && !this.closed;
      const rotationIntent = this.store.getAgentSessionSwitchRequests?.({ taskId: handoffId })
        ?.find((item) => item.status === 'draining' && item.targetSessionId === sessionId && item.targetRequestId === requestId);
      if (uncertainPrompt) {
        if (rotationIntent) this.store.updateAgentSessionSwitchRequest(rotationIntent.intentId, { status: 'blocked', blockedReason: 'resume-prompt-outcome-unknown' });
        const interrupted = this.store.failHandoffExecution(handoffId, 'DSH 提示词调用结果不确定；保留原会话追读，不会自动重发', 'interrupted', null,
          { sessionId, requestId });
        return interrupted;
      }
      controller.abort();
      if (ownsActiveWatch) await active.promise;
      else this.#releaseExecutionLeases(handoffId, requestId);
      const currentAfterCleanup = this.store.getHandoff(handoffId);
      if (currentAfterCleanup?.execution.sessionId !== sessionId || currentAfterCleanup.execution.requestId !== requestId) {
        this.#releaseExecutionLeases(handoffId, requestId);
        return currentAfterCleanup;
      }
      const executionError = createProof?.mode === 'os-prepared-proof' ? 'OS_ACTION_EXECUTION_FAILED' : error?.message ?? error;
      const failed = this.store.failHandoffExecution(handoffId, executionError, this.closed ? 'interrupted' : 'failed', null,
        { sessionId, requestId });
      if (rotationIntent) {
        try { this.store.updateAgentSessionSwitchRequest(rotationIntent.intentId, { status: 'blocked', blockedReason: createProof?.mode === 'os-prepared-proof'
          ? 'OS_ACTION_EXECUTION_FAILED' : error?.message ?? 'resume-prompt-not-accepted' }); } catch {}
      }
      if (!boundScopedRunner && failed?.execution.status === 'failed' && failed.execution.sessionId === sessionId
        && failed.execution.requestId === requestId && failed.execution.modelSelection) {
        this.#recordTerminalRuntimeStatus(handoffId, sessionId, requestId, 'DSH任务在提示未发送前失败；保留已创建的原Session。', [error?.message ?? '启动失败'], '复核失败原因；不会自动重发。');
      }
      if (ownsActiveWatch && this.watches.get(handoffId) === active) this.watches.delete(handoffId);
      if (failed?.execution.status === 'failed' && failed.execution.sessionId === sessionId && failed.execution.requestId === requestId) {
        void this.scheduler.terminal(handoffId);
      }
      return this.store.getHandoff(handoffId);
    } finally {
      this.startControllers.delete(controller);
    }
  }

  async #resolveExecutionModel(agentId, frozenSelection) {
    if (typeof this.resolveExecutionModel !== 'function') {
      if (frozenSelection !== undefined) return frozenSelection;
      return { source: 'dsh-default', selection: null };
    }
    const resolved = await this.resolveExecutionModel(agentId, frozenSelection);
    if (!resolved || !['agent', 'dsh-default'].includes(resolved.source)
      || (resolved.source === 'agent' && (!resolved.selection || typeof resolved.selection.provider !== 'string' || typeof resolved.selection.model !== 'string'))
      || (resolved.source === 'dsh-default' && resolved.selection !== null)) throw new Error('invalid-execution-model-selection');
    return resolved;
  }

  #restoreExecutionControls(handoff, validated) {
    const modelSelection = handoff.execution.modelSelection;
    if (!modelSelection) return;
    if (JSON.stringify(validated) !== JSON.stringify(modelSelection)) throw new Error('execution-model-selection-changed');
    const agent = this.#liveAgentForSession(handoff.execution.sessionId, validated.source === 'agent' || Boolean(this.contextGovernance) || this.additionalAgentTools.length > 0);
    const native = Boolean(this.store.getNativeTextAuthorization?.(handoff.id));
    if (agent && (validated.source === 'agent' || native)) this.#acquireModelSelection(agent, handoff.id, handoff.execution.requestId, validated,
      native ? (route) => {
        if (this.authorizeNativeTaskRequest({ agent, handoffId: handoff.id, sessionId: handoff.execution.sessionId,
          requestId: handoff.execution.requestId, turn: route.turn }) !== true) return { authorized: false };
        return this.authorizeNativeModelRoute({ handoffId: handoff.id, sessionId: handoff.execution.sessionId,
          requestId: handoff.execution.requestId, provider: route.provider, model: route.model });
      } : null);
    if (agent && (this.contextGovernance || this.additionalAgentTools.length) && this.store.getExecutionSourceId(handoff.id, handoff.execution.requestId, handoff.execution.sessionId) === null) {
      this.#acquireGovernanceTools(agent, handoff.id, handoff.execution.requestId, native);
    }
  }

  #liveAgentForSession(sessionId, required) {
    if (!this.agentRegistry) {
      if (required) throw new Error('dsh-agent-session-unavailable');
      return null;
    }
    let agent;
    try { agent = this.agentRegistry.get(sessionId); } catch {}
    if (!agent || agent.id !== sessionId || agent.session?.id !== sessionId || !agent.ctx || typeof agent.ctx.on !== 'function') {
      throw new Error('dsh-agent-session-unavailable');
    }
    return agent;
  }

  #acquireModelSelection(agent, handoffId, requestId, modelSelection, authorizeResolvedRoute = null) {
    const leaseId = `${handoffId}\u0000${requestId}`;
    const identity = JSON.stringify([modelSelection.source, modelSelection.selection?.provider ?? null, modelSelection.selection?.model ?? null]);
    const existing = this.modelSelectionLeases.get(leaseId);
    if (existing) {
      if (existing.identity !== identity) throw new Error('execution-model-selection-conflict');
      if (existing.agent === agent) return existing;
      this.#releaseModelSelection(handoffId, requestId);
    }
    const release = installHandoffModelSelection(agent, modelSelection, {
      createUserMessage: this.createUserMessage,
      boundContextSummary: this.boundContextSummary,
      authorizeResolvedRoute,
    });
    const lease = { identity, agent, sessionId: agent.session.id, requestId, release };
    this.modelSelectionLeases.set(leaseId, lease);
    return lease;
  }

  #releaseModelSelection(handoffId, requestId) {
    const leaseId = `${handoffId}\u0000${requestId}`;
    const lease = this.modelSelectionLeases.get(leaseId);
    if (!lease) return;
    this.modelSelectionLeases.delete(leaseId);
    lease.release();
  }

  #acquireGovernanceTools(agent, handoffId, requestId, nativeText = false) {
    if (!this.contextGovernanceTools && this.additionalAgentTools.length === 0) throw new Error('workbench-governance-tools-unavailable');
    const leaseId = `${handoffId}\u0000${requestId}`;
    const existing = this.governanceToolLeases.get(leaseId);
    if (existing?.agent === agent) return existing;
    if (existing) this.#releaseGovernanceTools(handoffId, requestId);
    const releases = [];
    try {
      const snapshot = this.store.getHandoff(handoffId)?.snapshot;
      const authorization = nativeText ? this.store.getNativeTextAuthorization(handoffId) : null;
      const planningQuery = snapshot?.purpose === 'query' && (snapshot.ceoPlanScope || snapshot.ceoStaffingScope)
        && authorization?.allowDshFileTools === false && authorization.allowArchiveExcerpts === false;
      const textRework = authorization?.goalWorkflowStage?.recoveredTextRework === true;
      const toolFree = authorization?.goalWorkflowStage?.finalTextReview === true
        || authorization?.goalWorkflowStage?.toolFreeExecutor === true || planningQuery || Boolean(nativeText && snapshot?.archiveRecovery);
      if ((toolFree || textRework) && typeof agent.ctx.tools?.restrict !== 'function') {
        throw new Error('native-text-tool-restriction-unavailable');
      }
      if (toolFree || textRework) releases.push(agent.ctx.tools.restrict({ allow: [] }));
      if (!toolFree) {
        if (this.contextGovernanceTools && !textRework) releases.push(this.contextGovernanceTools.install(agent, handoffId, requestId));
        const query = snapshot?.purpose === 'query';
        for (const tools of this.additionalAgentTools.filter((item) => !query && (!nativeText || item?.nativeTextAccess === true)
          && (!textRework || item?.recoveredTextReworkAccess === true))) {
          if (typeof tools?.install !== 'function' || typeof tools?.allows !== 'function') throw new Error('additional-agent-tools-invalid');
          releases.push(tools.install(agent, handoffId, requestId));
        }
      }
    } catch (error) {
      for (const release of releases.reverse()) release?.();
      throw error;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      for (const dispose of [...releases].reverse()) dispose?.();
    };
    const lease = { agent, release };
    this.governanceToolLeases.set(leaseId, lease);
    return lease;
  }

  #releaseGovernanceTools(handoffId, requestId) {
    const leaseId = `${handoffId}\u0000${requestId}`;
    const lease = this.governanceToolLeases.get(leaseId);
    if (!lease) return;
    this.governanceToolLeases.delete(leaseId);
    lease.release();
  }

  #releaseExecutionLeases(handoffId, requestId) {
    this.#releaseModelSelection(handoffId, requestId);
    this.#releaseGovernanceTools(handoffId, requestId);
  }

  allowsGovernanceToolExecution(exec) {
    const sessionId = exec?.agent?.session?.id;
    const binding = typeof sessionId === 'string' ? this.store.getNativeModelRequestBinding?.(sessionId) : null;
    const statuses = ['starting', 'running'];
    const activeUsage = typeof sessionId === 'string' ? this.store.listAgentSessionUsages(undefined, { sessionId, statuses })
      .find((usage) => usage.sessionId === sessionId && statuses.includes(usage.status)) : null;
    const currentHandoffId = binding?.handoffId ?? activeUsage?.taskId;
    if (currentHandoffId && this.store.getHandoff(currentHandoffId)?.snapshot?.purpose === 'query') {
      return this.contextGovernanceTools?.allows(exec) ?? false;
    }
    if (typeof sessionId === 'string' && this.store.hasRequiredSessionGovernanceEvent?.(sessionId)) {
      return this.contextGovernanceTools?.allows(exec) ?? false;
    }
    return (this.contextGovernanceTools?.allows(exec) ?? false)
      || this.additionalAgentTools.some((tools) => tools?.allows?.(exec) === true);
  }

  #recordRuntimeStatus(handoffId, sessionId, requestId, stage, { progress, blockers, nextStep }) {
    if (!this.contextGovernance) return null;
    if (typeof this.contextGovernance.recordRuntimeStatus !== 'function') throw new Error('context-governance-runtime-status-unavailable');
    return this.contextGovernance.recordRuntimeStatus(handoffId, {
      stage, sessionId, requestId, progress, blockers, nextStep, evidenceRefs: [handoffId, sessionId],
    });
  }

  #recordTerminalRuntimeStatus(handoffId, sessionId, requestId, progress, blockers, nextStep) {
    try { this.#recordRuntimeStatus(handoffId, sessionId, requestId, 'terminal', { progress, blockers, nextStep }); }
    catch (error) {
      const code = typeof error?.message === 'string' && /^[a-z0-9-]{1,96}$/i.test(error.message)
        ? error.message : 'context-governance-runtime-status-failed';
      try { this.logger?.warn?.(`dsh-workbench: ${code}`); } catch {}
    }
  }

  #readerForExecution(handoffId, requestId, sessionId) {
    const runnerId = this.store.getExecutionSourceId(handoffId, requestId, sessionId);
    if (runnerId === null) return {
      follow: (input, signal) => this.sessionController.follow(input, signal),
      page: (input, signal) => this.sessionController.page(input, signal),
    };
    if (typeof runnerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(runnerId)) {
      throw new Error('原隔离读取器标识无效；保留中断状态，未重发');
    }
    const runner = this.scopedRunners
      ? (Object.hasOwn(this.scopedRunners, runnerId) ? this.scopedRunners[runnerId] : null)
      : this.scopedRunner;
    if (!runner || runner.runnerId !== runnerId || typeof runner.follow !== 'function' || typeof runner.page !== 'function') {
      throw new Error('原隔离读取器标识不匹配或不可用；保留中断状态，未重发');
    }
    const follow = runner.follow;
    const page = runner.page;
    return {
      follow: (input, signal) => follow.call(runner, { ...input, requestId }, signal),
      page: (input, signal) => page.call(runner, { ...input, requestId }, signal),
    };
  }

  async reconcileColdWorkflowSlots() {
    const { activeCount, maxConcurrent } = this.store.getExecutionSettings();
    if (activeCount < maxConcurrent || this.closed || this.maintenance?.isActive()
      || typeof this.sessionController?.follow !== 'function') return [];
    const candidates = this.store.listColdInterruptedWorkflowExecutions();
    const terminals = await Promise.all(candidates.map(task => this.#readColdWorkflowTerminal(task)));
    return terminals.filter(Boolean);
  }

  async #readColdWorkflowTerminal(task) {
    const { sessionId, requestId } = task.execution;
    if (this.watches.has(task.id)) return;
    const close = new AbortController();
    const signal = AbortSignal.any([close.signal, AbortSignal.timeout(1500)]);
    let iterator;
    try {
      iterator = this.sessionController.follow({ address: { kind: 'session', sessionId } }, signal)[Symbol.asyncIterator]();
      const first = await iterator.next();
      const snapshot = first.value;
      if (first.done || snapshot?.type !== 'snapshot' || signal.aborted
        || !Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < 0) return;
      const tail = eventFromFrame(snapshot).at(-1);
      if (tail?.seq !== snapshot.cursor || tail?.type !== 'turn/end' || tail.data?.reason?.kind !== 'aborted') return;
      const events = await snapshotHistory(this.sessionController, sessionId, requestId, snapshot, signal);
      if (!events.length || events.some((event, index) => event.seq !== events[0].seq + index)) return;
      let diagnostic;
      const collect = createEventCollector({ requestId, snapshot: task.snapshot,
        fail: (_message, value) => { diagnostic = value; },
        complete: () => {} });
      for (const event of events) {
        if (await collect(event)) {
          if (event.seq !== snapshot.cursor || diagnostic?.reasonKind !== 'aborted') return;
          break;
        }
      }
      if (diagnostic?.reasonKind !== 'aborted' || this.closed || this.maintenance?.isActive() || signal.aborted) return;
      const latest = this.store.getHandoff(task.id);
      if (latest?.execution.status !== 'interrupted' || latest.execution.requestId !== requestId
        || latest.execution.sessionId !== sessionId || this.watches.has(task.id)) return;
      const terminal = this.store.failHandoffExecution(task.id, '原 DSH 回合在重开前已中止。已释放执行名额，原会话可查。', 'failed', diagnostic, { sessionId, requestId });
      if (terminal?.execution.status === 'failed' && terminal.execution.requestId === requestId) return { handoffId: task.id, diagnostic };
    } catch {
      // Unavailable or incomplete history is not proof that a slot can be released.
    } finally {
      close.abort();
      try { await iterator?.return?.(); } catch {}
    }
  }

  async refresh(handoffId) {
    const activeWatch = this.watches.get(handoffId);
    if (activeWatch && this.store.getExecutionSlotPark?.(handoffId)?.status === 'parked') await activeWatch.promise;
    const handoff = this.store.getHandoff(handoffId);
    if (!handoff) throw new Error('handoff-not-found');
    if (isHeldLiveRotation(handoff.execution.queue?.pauseReason)) return handoff;
    const { sessionId, requestId, status, modelSelection } = handoff.execution;
    // A live launch may have reserved its session ID before DSH has created it.
    if (!sessionId || !requestId || !['starting', 'running', 'interrupted'].includes(status) || this.closed
      || this.scheduler.isLaunching?.(handoffId) || this.watches.has(handoffId)) return handoff;
    if (!this.agentRegistry?.get?.(sessionId)) return this.reconcile(handoffId);

    const validated = modelSelection ? await this.#resolveExecutionModel(handoff.agentId, modelSelection) : null;
    // A concurrent refresh, continuation or shutdown can win while validation is in flight.
    if (this.closed) return handoff;
    const current = this.store.getHandoff(handoffId);
    if (this.watches.has(handoffId) || current?.execution.sessionId !== sessionId || current.execution.requestId !== requestId
      || isHeldLiveRotation(current.execution.queue?.pauseReason)
      || !['starting', 'running', 'interrupted'].includes(current.execution.status)) return current;
    this.#restoreExecutionControls(current, validated);
    this.#trackSessionWatch({ handoffId, sessionId, requestId, snapshot: current.snapshot });
    return current;
  }

  async reconcile(handoffId) {
    const handoff = this.store.getHandoff(handoffId);
    if (!handoff) throw new Error('handoff-not-found');
    if (isHeldLiveRotation(handoff.execution.queue?.pauseReason)
      || !handoff.execution.sessionId || !handoff.execution.requestId || handoff.execution.status === 'pending'
      || handoff.execution.status === 'completed' || handoff.execution.status === 'failed'
      || this.scheduler.isLaunching?.(handoffId)) return handoff;
    if (this.agentRegistry?.get?.(handoff.execution.sessionId)) return this.refresh(handoffId);
    let reader;
    try {
      reader = this.#readerForExecution(handoffId, handoff.execution.requestId, handoff.execution.sessionId);
    } catch (error) {
      return this.store.failHandoffExecution(handoffId, error?.message ?? '原隔离读取器不可用；保留中断状态，未重发', 'interrupted');
    }
    if (this.store.getExecutionSourceId(handoffId, handoff.execution.requestId, handoff.execution.sessionId) === null
      && typeof this.sessionController?.follow !== 'function') throw new Error('session-history-follow-unsupported');
    if (typeof reader.follow !== 'function') throw new Error('session-history-follow-unsupported');
    if (!this.watches.has(handoffId) && !this.closed) {
      const { sessionId, requestId } = handoff.execution;
      this.#trackSessionWatch({ handoffId, sessionId, requestId, snapshot: handoff.snapshot });
    }
    return this.store.getHandoff(handoffId);
  }

  #trackSessionWatch({ handoffId, sessionId, requestId, snapshot, controller = new AbortController() }) {
    const promise = Promise.resolve().then(() => this.watch(handoffId, sessionId, requestId, snapshot, controller.signal))
      .finally(() => {
        const current = this.watches.get(handoffId);
        // Controls are keyed by request and can belong to a newer watch for that request.
        if (current?.requestId === requestId && current.controller !== controller) return;
        try { this.#releaseExecutionLeases(handoffId, requestId); }
        finally {
          if (this.watches.get(handoffId)?.controller === controller) this.watches.delete(handoffId);
        }
      });
    this.watches.set(handoffId, { controller, promise, sessionId, requestId });
  }

  async watch(handoffId, sessionId, requestId, snapshot, signal) {
    if (signal.aborted) return;
    const isCurrentWatch = () => {
      const current = this.store.getHandoff(handoffId);
      return !signal.aborted && current?.execution.sessionId === sessionId && current.execution.requestId === requestId
        && ['starting', 'running', 'interrupted'].includes(current.execution.status);
    };
    const collect = createEventCollector({
      requestId,
      snapshot,
      readSummaryLimit: () => this.store.getNativeReviewResultSummaryLimit?.(handoffId, sessionId, requestId),
      complete: (result) => {
        if (!isCurrentWatch()) return this.store.getHandoff(handoffId);
        const completed = this.completeNativeExecutionResult(handoffId, sessionId, result, requestId);
        if (completed?.execution.status === 'completed') {
          const record = this.store.getAgentSessionState?.({ employeeId: completed.agentId, taskId: handoffId })
            .find((item) => item.sessionId === sessionId);
          const choice = this.store.getManagedSessionExecutionChoice?.(handoffId);
          const reuse = choice?.mode === 'reuse' && this.store.getManagedSessionReuseForHandoff?.(handoffId);
          const managedReuse = choice?.mode === 'reuse' && reuse?.assignmentId === choice.assignmentId
            && reuse.sourceSessionId === sessionId;
          if (record && !managedReuse) this.store.recordAgentSession({ employeeId: completed.agentId, taskId: handoffId, handoffId, sessionId,
            stage: 'terminal', scopeDigest: record.scopeDigest, modelSelection: record.modelSelection });
          this.#recordTerminalRuntimeStatus(handoffId, sessionId, requestId, 'DSH 回合已完成；结构化结果已由工作台校验并保存。', [], '等待岗位要求的审核与验收。');
          void this.notifyHandoffTerminal(handoffId, 'completed');
          void this.scheduler.terminal(handoffId);
        }
        return completed;
      },
      fail: (message, diagnostic) => {
        if (!isCurrentWatch()) return this.store.getHandoff(handoffId);
        const failed = this.store.failHandoffExecution(handoffId, message, 'failed', diagnostic, { sessionId, requestId });
        if (failed?.execution.status === 'failed') {
          this.#recordTerminalRuntimeStatus(handoffId, sessionId, requestId, 'DSH 回合失败；工作台保留原Session与错误诊断。', [message], '复核同一会话与失败原因；不会自动重发。');
          void this.notifyHandoffTerminal(handoffId, 'failed', diagnostic);
          void this.scheduler.terminal(handoffId);
        }
        return failed;
      },
      interrupt: (message) => {
        if (!isCurrentWatch()) return this.store.getHandoff(handoffId);
        const interrupted = this.store.failHandoffExecution(handoffId, message, 'interrupted', null, { sessionId, requestId });
        if (interrupted?.execution.status === 'interrupted') {
          this.#recordTerminalRuntimeStatus(handoffId, sessionId, requestId, 'DSH回合包含其他请求；结果归属不确定，保留原Session。', [message], '人工复核原Session；不会自动重发。');
          void this.notifyHandoffTerminal(handoffId, 'interrupted');
        }
        return interrupted;
      },
      park: async (evidence) => {
        const current = this.store.getHandoff(handoffId);
        let agent;
        try { agent = this.#liveAgentForSession(sessionId, true); } catch { return null; }
        if (typeof agent.whenIdle !== 'function' || current?.execution.status !== 'running'
          || current.execution.sessionId !== sessionId || current.execution.requestId !== requestId
          || this.store.getExecutionSourceId(handoffId, requestId, sessionId) !== null) return null;
        try { await agent.whenIdle(); } catch { return null; }
        const afterIdle = this.store.getHandoff(handoffId);
        const governanceWait = this.store.hasRequiredSessionGovernanceEvent?.(sessionId)
          || typeof evidence.switchIntentId === 'string';
        if (signal.aborted || afterIdle?.execution.status !== 'running'
          || afterIdle.execution.sessionId !== sessionId || afterIdle.execution.requestId !== requestId
          || this.store.getExecutionSourceId(handoffId, requestId, sessionId) !== null
          || !governanceWait) return null;
        let park;
        const { liveUpdateOperationId, ...boundary } = evidence;
        const input = { handoffId, sessionId, requestId, ...boundary,
          idleConfirmed: true, noOtherRequests: true, executionSourceId: null };
        try {
          if (liveUpdateOperationId && !this.maintenance?.isActive()) {
            const rotated = await this.#rotateAgentSessionIfRequested(handoffId, sessionId, requestId, {
              seq: boundary.terminalSeq, data: { turn: boundary.terminalTurn, reason: { kind: boundary.terminalReason } },
            });
            return rotated === true ? { status: 'rotated' } : rotated;
          }
          park = liveUpdateOperationId ? this.store.parkExecutionSlotForLiveUpdate(input, liveUpdateOperationId)
            : this.store.parkExecutionSlot(input);
        } catch (error) {
          return { status: 'blocked', reason: error?.message ?? 'execution-slot-park-failed' };
        }
        if (park?.status !== 'parked') return null;
        if (!liveUpdateOperationId) this.#recordTerminalRuntimeStatus(handoffId, sessionId, requestId,
          '原回合已终止且 Agent 已确认空闲；治理评估期间已让出任务槽。', ['等待档案岗位完成上下文评估'], '治理完成后刷新以按原切换意图恢复；不会重发旧提示。');
        void this.scheduler.terminal(handoffId);
        return park;
      },
      rotate: (event) => this.#rotateAgentSessionIfRequested(handoffId, sessionId, requestId, event),
      pressure: (event) => {
        if (recoveredRunnerAdapters.has(this)) throw new Error('rework-session-compaction-requires-owner');
        if (!Number.isSafeInteger(event.seq)) throw new Error('dsh-compaction-event-sequence-unavailable');
        if (!this.sessionLifecycle) {
          this.store.recordAgentSessionGovernanceEvent({ taskId: handoffId, sessionId, requestId,
            eventType: event.type, eventSeq: event.seq });
          throw new Error('session-lifecycle-unavailable-after-context-compaction');
        }
        this.sessionLifecycle.recordContextCompaction({ taskId: handoffId, sessionId, requestId, eventSeq: event.seq });
      },
      firstVisible: () => {
        try { this.store.recordHandoffTelemetry(handoffId, sessionId, requestId, { firstVisibleAt: new Date().toISOString() }); } catch {}
      },
    });
    try {
      const reader = this.#readerForExecution(handoffId, requestId, sessionId);
      const stream = reader.follow({ address: { kind: 'session', sessionId } }, signal);
      let lastSeq = -1;
      for await (const frame of stream) {
        if (!isCurrentWatch()) return;
        const events = frame?.type === 'snapshot'
          ? await snapshotHistory(reader, sessionId, requestId, frame, signal)
          : eventFromFrame(frame);
        if (!isCurrentWatch()) return;
        for (const event of events) {
          if (!isCurrentWatch()) return;
          if (typeof event.seq === 'number' && event.seq <= lastSeq) continue;
          if (typeof event.seq === 'number') lastSeq = event.seq;
          if (await collect(event)) return;
        }
      }
      if (isCurrentWatch()) {
        const interrupted = this.store.failHandoffExecution(handoffId, 'DSH 会话流提前结束；请刷新会话状态', 'interrupted', null, { sessionId, requestId });
        if (interrupted?.execution.status === 'interrupted') {
          this.#recordTerminalRuntimeStatus(handoffId, sessionId, requestId, 'DSH 会话流提前结束；Host保留原Session并等待复核。', ['DSH 会话流提前结束'], '刷新只追读原Session；不会重发提示。');
        }
      }
    } catch (error) {
      if (isCurrentWatch()) {
        const osRunner = this.store.getExecutionSourceId(handoffId, requestId, sessionId) === OS_RUNNER_ID;
        const safeError = osRunner ? 'OS_ACTION_RESULT_UNKNOWN' : error?.message ?? error;
        const interrupted = this.store.failHandoffExecution(handoffId, safeError, 'interrupted', null, { sessionId, requestId });
        if (interrupted?.execution.status === 'interrupted') {
          this.#recordTerminalRuntimeStatus(handoffId, sessionId, requestId,
            osRunner ? '追读原隔离任务时发生错误；任务结果未确认。' : '追读原Session时发生错误；任务结果未确认。',
            [osRunner ? safeError : error?.message ?? '追读失败'],
            osRunner ? '复核同一隔离任务；不会重发命令。' : '复核同一Session；不会重发提示。');
        }
      }
    }
  }

  async #confirmParkedRotationSource({ handoffId, sessionId, requestId, terminalSeq, terminalTurn }) {
    const agent = this.#liveAgentForSession(sessionId, true);
    await agent.whenIdle();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]);
    const iterator = this.sessionController.follow({ address: { kind: 'session', sessionId } }, signal)[Symbol.asyncIterator]();
    try {
      const { value, done } = await iterator.next();
      const terminal = value?.type === 'snapshot' && value.cursor === terminalSeq && eventFromFrame(value).at(-1);
      return !done && !signal.aborted && terminal?.type === 'turn/end' && terminal.seq === terminalSeq
        && String(terminal.data?.turn) === terminalTurn && terminal.data?.reason?.kind === 'completed'
        && this.agentRegistry.get(sessionId) === agent && agent.session?.id === sessionId
        && !this.store.listAgentSessionUsages(undefined, { sessionId, statuses: ['starting', 'running', 'interrupted'] })
          .some((usage) => usage.taskId !== handoffId || usage.requestId !== requestId);
    } finally {
      controller.abort();
      try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
    }
  }

  async #rotateAgentSessionIfRequested(handoffId, sessionId, requestId, terminalEvent, liveUpdateCheckpoint = null) {
    const liveUpdateOperationId = liveUpdateCheckpoint?.operationId ?? null;
    const handoff = this.store.getHandoff(handoffId);
    const parkedMarker = handoff?.execution?.queue?.pauseReason;
    if (isHeldLiveRotation(parkedMarker)
      && (!liveUpdateOperationId || parkedMarker !== liveRotationMarker(liveUpdateOperationId))) return true;
    const requests = this.store.getAgentSessionSwitchRequests?.({ taskId: handoffId })
      ?.filter((item) => ['requested', 'ready', 'blocked', 'draining'].includes(item.status)
        && (item.fromSessionId === sessionId || item.targetSessionId === sessionId)) ?? [];
    if (requests.length === 0) {
      if (this.store.hasRequiredSessionGovernanceEvent?.(sessionId)) return { status: 'blocked', reason: 'session-governance-assessment-pending', parkable: true };
      return false;
    }
    if (requests.length !== 1 || !['running', 'interrupted'].includes(handoff?.execution.status)
      || handoff.execution.sessionId !== sessionId || handoff.execution.requestId !== requestId) {
      return { status: 'blocked', reason: 'session-switch-binding-ambiguous' };
    }
    let intent = requests[0];
    if (intent.targetSessionId || intent.targetRequestId || intent.fromSessionId !== sessionId) {
      return { status: 'blocked', reason: 'resume-prompt-outcome-unknown' };
    }
    if (intent.status === 'blocked') {
      if (this.store.hasRequiredSessionGovernanceEvent?.(sessionId)) {
        return { status: 'blocked', reason: 'session-governance-assessment-pending', parkable: true, switchIntentId: intent.intentId };
      }
      intent = this.sessionLifecycle.retryBlockedSwitchAtSafeBoundary(intent.intentId, {
        actorSessionId: sessionId, expectedRequestId: requestId,
      });
      if (intent?.status !== 'requested') return { status: 'blocked', reason: intent?.blockedReason ?? 'session-switch-retry-binding-invalid' };
    }
    if (intent.status === 'requested') {
      intent = await this.sessionLifecycle.prepareSwitchAtSafeBoundary(intent.intentId, {
        actorSessionId: sessionId, expectedRequestId: requestId,
      });
      if (intent?.status !== 'ready') {
        const blockedIntentId = intent?.status === 'blocked' ? intent.intentId : null;
        const pressurePending = this.store.hasRequiredSessionGovernanceEvent?.(sessionId);
        return { status: 'blocked', reason: pressurePending ? 'session-governance-assessment-pending'
          : intent?.blockedReason ?? 'resume-packet-not-ready',
        parkable: Boolean(pressurePending || blockedIntentId), switchIntentId: blockedIntentId };
      }
    }
    const park = this.store.getExecutionSlotPark?.(handoffId);
    const parked = park?.status === 'parked';
    const pauseForUpdate = () => {
      if (parked || !this.maintenance?.isActive() || !Number.isSafeInteger(terminalEvent?.seq)) return null;
      const operationId = readLiveRotationHold(path.dirname(this.store.databasePath));
      if (!operationId || operationId !== this.maintenance.status().operationId
        || !liveRotationGrant(this.store, this.store.getHandoff(handoffId))) return null;
      return { status: 'blocked', parkable: true, switchIntentId: intent.intentId, liveUpdateOperationId: operationId };
    };
    const updating = pauseForUpdate();
    if (updating) return updating;
    const keepParked = (reason) => {
      this.store.failHandoffExecution(handoffId, `续作暂缓；请核对原会话与检查点（${reason}）`, 'interrupted', null, { sessionId, requestId });
      return true;
    };
    if (parked) {
      if (terminalEvent?.seq !== park.terminalSeq || String(terminalEvent?.data?.turn) !== park.terminalTurn) {
        return keepParked('parked-session-terminal-changed');
      }
      if (intent.resumePacket?.executionBinding?.status === 'running') {
        const parkedBoundary = await this.sessionLifecycle.revalidateSwitchAtSafeBoundary(intent.intentId, {
          actorSessionId: sessionId, expectedRequestId: requestId,
          confirmParkedBoundary: (record) => this.#confirmParkedRotationSource(record),
        });
        if (parkedBoundary.status !== 'ready') return keepParked(parkedBoundary.reason);
      }
    }
    const reuseChoice = this.store.getManagedSessionExecutionChoice?.(handoffId);
    const reuseAssignment = this.store.getManagedSessionReuseForHandoff?.(handoffId);
    const expectsReuseSwitch = reuseChoice?.choiceSource === 'agent' && reuseChoice.mode === 'reuse'
      && reuseChoice.assignmentId && reuseAssignment?.sourceSessionId !== sessionId;
    const ownReuseSource = reuseChoice?.choiceSource === 'agent' && reuseChoice.mode === 'reuse'
      && reuseChoice.assignmentId === reuseAssignment?.assignmentId && reuseAssignment.targetHandoffId === handoffId
      && reuseAssignment.sourceSessionId === sessionId;
    const invalidOwnReuseExit = ownReuseSource && (reuseAssignment.status !== 'running' || handoff.execution.status !== 'running');
    if (invalidOwnReuseExit) {
      this.store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'blocked', blockedReason: 'managed-session-reuse-running-binding-required' });
      return { status: 'blocked', reason: 'managed-session-reuse-running-binding-required', switchIntentId: intent.intentId };
    }
    const reuseSwitch = Boolean(expectsReuseSwitch && reuseAssignment?.assignmentId === reuseChoice.assignmentId
      && reuseAssignment.status === 'reserved');
    if (expectsReuseSwitch && !reuseSwitch) {
      this.store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'blocked', blockedReason: 'managed-session-reuse-selection-invalid' });
      return { status: 'blocked', reason: 'managed-session-reuse-selection-invalid', switchIntentId: intent.intentId };
    }
    let nextSessionId = `session-${randomUUID()}`;
    const nextRequestId = randomUUID();
    try {
      if (reuseSwitch) {
        nextSessionId = reuseAssignment.sourceSessionId;
        if (this.verifyManagedSessionReuse({ handoffId, sessionId: nextSessionId, phase: 'switch' }) !== true) {
          throw new Error('managed-session-reuse-history-authorization-changed');
        }
        const candidate = this.agentRegistry.get(nextSessionId);
        if (!candidate || candidate.id !== nextSessionId || candidate.session?.id !== nextSessionId
          || typeof candidate.whenIdle !== 'function') throw new Error('managed-session-reuse-live-session-unavailable');
        await candidate.whenIdle();
        if (this.agentRegistry.get(nextSessionId) !== candidate || candidate.session?.id !== nextSessionId
          || this.verifyManagedSessionReuse({ handoffId, sessionId: nextSessionId, phase: 'switch' }) !== true) {
          throw new Error('managed-session-reuse-history-authorization-changed');
        }
      } else {
        if (reuseChoice?.nativeSessionSettings) throw new Error('session-switch-native-settings-reselection-required');
        if (!parked) {
          const created = await this.sessionController.create({ cwd: this.cwd, sessionId: nextSessionId });
          if (created?.sessionId !== nextSessionId) throw new Error('dsh-session-create-identity-mismatch');
        }
      }
      const verified = await this.sessionLifecycle.revalidateSwitchAtSafeBoundary(intent.intentId, {
        actorSessionId: sessionId, expectedRequestId: requestId,
      });
      if (verified.status !== 'ready') {
        this.store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'blocked', blockedReason: verified.reason ?? 'resume-packet-changed' });
        return { status: 'blocked', reason: verified.reason ?? 'resume-packet-changed' };
      }
      if (reuseSwitch && this.verifyManagedSessionReuse({ handoffId, sessionId: nextSessionId, phase: 'switch' }) !== true) {
        throw new Error('managed-session-reuse-history-authorization-changed');
      }
      const updateStarted = pauseForUpdate();
      if (updateStarted) return updateStarted;
      const rotate = () => this.store.rotateAgentSessionExecution({ intentId: intent.intentId,
        expectedSessionId: sessionId, expectedRequestId: requestId, sessionId: nextSessionId, requestId: nextRequestId, liveUpdateOperationId });
      let rotated;
      if (parked) {
        if (!await this.#confirmParkedRotationSource(park)) return keepParked('parked-session-binding-changed');
        const claimed = this.store.transaction(() => {
          if (liveUpdateOperationId && (this.maintenance?.isActive()
            || inspectLiveRotation(this.store, handoffId, liveUpdateOperationId)?.digest !== liveUpdateCheckpoint.digest)) {
            return { reason: 'live-update-rotation-checkpoint-changed' };
          }
          const result = this.store.reclaimParkedExecutionSlot({ handoffId, sessionId, requestId, expectedVersion: park.version });
          return result.claimed ? { handoff: rotate() } : result;
        });
        if (!claimed.handoff) return keepParked(claimed.reason ?? 'execution-slot-reclaim-failed');
        rotated = claimed.handoff;
      } else {
        rotated = rotate();
        if (!reuseSwitch) this.precreatedSessions.add(nextSessionId);
      }
      const operation = Promise.resolve().then(() => this.#startClaimed(rotated));
      this.operations.add(operation);
      operation.finally(() => this.operations.delete(operation));
      return true;
    } catch (error) {
      this.precreatedSessions.delete(nextSessionId);
      try { this.store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'blocked', blockedReason: error?.message ?? 'session-rotation-failed' }); } catch {}
      return { status: 'blocked', reason: error?.message ?? 'session-rotation-failed' };
    }
  }

  async startOwnerApprovedContinuation(input) {
    if (this.maintenance?.isActive()) throw new Error(UPDATE_MAINTENANCE_ACTIVE);
    const operation = this.#startOwnerApprovedContinuation(input);
    this.operations.add(operation);
    try { return await operation; }
    finally { this.operations.delete(operation); }
  }

  async #startOwnerApprovedContinuation({ handoffId, receiptId, resumePacket } = {}) {
    if (this.closed) throw new Error('execution-adapter-closed');
    if (this.store.getNativeTextAuthorization?.(handoffId) && !this.isNativeExecutionReady()) throw new Error('native-text-host-controls-not-ready');
    const handoff = this.store.getHandoff(handoffId);
    const receipt = this.store.db.prepare('SELECT * FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(receiptId);
    let authorizationJson;
    try { authorizationJson = JSON.parse(receipt?.authorization_json ?? 'null'); } catch {}
    const workflowRecovery = authorizationJson?.goalWorkflowRecovery;
    const controlledWait = workflowRecovery?.controlledWait;
    const decision = controlledWait && this.store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(controlledWait.decisionId);
    let waitReceipt;
    try { waitReceipt = decision?.controlled_wait_json ? JSON.parse(decision.controlled_wait_json) : null; } catch {}
    const hostReceipt = waitReceipt?.hostReceipt ?? waitReceipt;
    const controlledWaitResume = Boolean(controlledWait && decision && waitReceipt && decision.status === 'answered'
      && JSON.parse(decision.answer_json ?? 'null')?.effect === 'continue' && decision.version === controlledWait.decisionVersion
      && createHash('sha256').update(JSON.stringify(waitReceipt), 'utf8').digest('hex') === controlledWait.receiptDigest
      && hostReceipt?.kind === 'native-finalizer-limit-v1' && hostReceipt.handoffId === handoffId
      && hostReceipt.sourceExecutionRequestId === handoff?.execution?.requestId && hostReceipt.sessionId === handoff?.execution?.sessionId
      && hostReceipt.authorizationId === decision.source_authorization_id && hostReceipt.decisionId === decision.decision_id
      && waitReceipt.terminalReason === 'error' && waitReceipt.sourceEvidenceDigest === workflowRecovery.sourceEvidenceDigest
      && workflowRecovery.taskRequestId === decision.task_request_id && workflowRecovery.sourceRequestId === handoff.execution.requestId
      && workflowRecovery.sessionId === handoff.execution.sessionId && workflowRecovery.handoffId === handoffId
      && handoff.execution.status === 'failed' && handoff.execution.result === null
      && this.store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(handoffId)?.state === 'claimed');
    if (!handoff || handoff.execution.status !== 'interrupted' && !controlledWaitResume || handoff.execution.result
      || !receipt || receipt.status !== 'launch_claimed' || receipt.handoff_id !== handoffId
      || receipt.from_session_id !== handoff.execution.sessionId || receipt.from_request_id !== handoff.execution.requestId
      || resumePacket?.status !== 'ready' || resumePacket.handoffId !== handoffId) throw new Error('continuation-execution-binding-invalid');
    const sourceSessionId = handoff.execution.sessionId;
    const sourceRequestId = handoff.execution.requestId;
    if (!authorizationJson) throw new Error('continuation-authorization-invalid');
    const governedNewSession = authorizationJson?.managedSessionRotation?.sessionMode === 'governed-new-session';
    const switchRequests = this.store.getAgentSessionSwitchRequests?.({ taskId: handoffId }) ?? [];
    const matching = switchRequests.filter((item) => item.fromSessionId === sourceSessionId
      && ['requested', 'ready', 'blocked', 'draining'].includes(item.status));
    const ready = matching.filter((item) => item.status === 'ready');
    const updateReview = isLiveRotationReview(handoff.execution.queue?.pauseReason);
    const reusableIntent = matching.length === 1 && !matching[0].targetSessionId && !matching[0].targetRequestId;
    if (updateReview ? matching.length > 0 && !reusableIntent : ready.length > 1 || (matching.length > 0 && ready.length !== 1)) {
      throw new Error('continuation-governance-rotation-not-ready');
    }
    const requestId = randomUUID();
    let sessionId = sourceSessionId;
    const rotationIntentId = (updateReview ? matching[0] : ready[0])?.intentId ?? null;
    let managedSession = true;
    const liveAgent = this.agentRegistry.get(sourceSessionId);
    const priorChoice = this.store.getManagedSessionExecutionChoice?.(handoffId);
    if (!liveAgent && !governedNewSession && priorChoice?.mode === 'reuse') {
      throw new Error('continuation-managed-session-unavailable');
    }
    const needsRotation = updateReview || governedNewSession || ready.length === 1 || !liveAgent || this.store.hasRequiredSessionGovernanceEvent?.(sourceSessionId) === true;
    const selection = authorizationJson.nativeReselection?.selection;
    if (selection && (!needsRotation || this.nativeSessionSettings?.matches?.(selection) !== true)) {
      throw new Error('continuation-native-session-settings-changed');
    }
    if (needsRotation && priorChoice?.nativeSessionSettings && !selection) throw new Error('continuation-native-session-settings-reselection-required');
    if (needsRotation) {
      const packet = updateReview ? resumePacket : ready[0]?.resumePacket ?? resumePacket;
      if (!updateReview && ready.length === 1 && (packet?.summaryDigest !== resumePacket.summaryDigest
        || packet?.executionBinding?.requestId !== sourceRequestId)) throw new Error('continuation-governance-packet-mismatch');
      const verified = await this.contextGovernance.verifyResumePacketForTransition(
        handoffId, packet.packetVersion, packet.checkpointVersion);
      if (verified?.status !== 'ready' || verified.transitionVerified !== true
        || verified.summaryDigest !== packet.summaryDigest) throw new Error(verified?.blockedReason ?? 'continuation-governance-packet-stale');
      if (!updateReview && ready.length === 1 && liveAgent) {
        const safeBoundary = await this.sessionLifecycle.revalidateSwitchAtSafeBoundary(rotationIntentId, {
          actorSessionId: sourceSessionId, expectedRequestId: sourceRequestId,
        });
        if (safeBoundary?.status !== 'ready') throw new Error(safeBoundary?.reason ?? 'continuation-governance-packet-stale');
      }
      sessionId = `session-${randomUUID()}`;
      if (!selection) {
        const created = await this.sessionController.create({ cwd: this.cwd, sessionId });
        if (created?.sessionId !== sessionId) throw new Error('dsh-session-create-identity-mismatch');
      }
      managedSession = false;
    } else {
      const agent = this.#liveAgentForSession(sourceSessionId, true);
      await agent.whenIdle();
      if (this.agentRegistry.get(sourceSessionId) !== agent || agent.session?.id !== sourceSessionId) {
        throw new Error('continuation-managed-session-changed');
      }
    }
    const priorWatch = this.watches.get(handoffId);
    if (priorWatch?.requestId === sourceRequestId) {
      priorWatch.controller.abort();
      if (this.watches.get(handoffId) === priorWatch) this.watches.delete(handoffId);
      this.#releaseExecutionLeases(handoffId, sourceRequestId);
    }
    const claim = this.store.startOwnerTaskContinuation({ receiptId, handoffId, fromSessionId: sourceSessionId,
      fromRequestId: sourceRequestId, targetSessionId: sessionId, targetRequestId: requestId, switchIntentId: rotationIntentId });
    const boundSwitchIntent = this.store.getAgentSessionSwitchRequests?.({ taskId: handoffId })
      ?.some((item) => item.status === 'draining' && item.targetSessionId === sessionId && item.targetRequestId === requestId);
    if (boundSwitchIntent && !selection) this.precreatedSessions.add(sessionId);
    const operation = Promise.resolve().then(() => this.#startClaimed(claim, { managedSession, resumePacket,
      sourceSessionId }));
    return operation;
  }

  async resumeParkedRotation({ handoffId, operationId, digest }) {
    if (this.closed || this.maintenance?.isActive() || !this.isNativeExecutionReady()) return false;
    const current = inspectLiveRotation(this.store, handoffId, operationId);
    if (current?.digest !== digest) return false;
    const { sessionId, requestId, terminalSeq, terminalTurn } = current.park;
    const operation = this.#rotateAgentSessionIfRequested(handoffId, sessionId, requestId,
      { seq: terminalSeq, data: { turn: terminalTurn, reason: { kind: 'completed' } } }, { operationId, digest });
    this.operations.add(operation);
    try {
      await operation;
      return this.store.getHandoff(handoffId)?.execution.requestId !== requestId;
    } finally {
      this.operations.delete(operation);
    }
  }

  getUpdateMaintenanceActivity() {
    const operationId = this.maintenance?.status().operationId;
    return { watches: this.watches.size, operations: this.operations.size, preparing: this.startControllers.size,
      launching: this.scheduler.launches?.size ?? 0, activeCount: this.store.getExecutionSettings().activeCount,
      hasQueuedHandoffs: this.store.hasQueuedHandoffs(),
      ...(operationId && { hasParkedRotations: parkedLiveRotationIds(this.store, operationId).length > 0 }) };
  }

  resumeAfterUpdateMaintenance() {
    return this.scheduler.terminal();
  }

  async dispose() {
    this.closed = true;
    this.scheduler.close();
    for (const controller of this.startControllers) controller.abort();
    const watches = [...this.watches.entries()];
    for (const [, watch] of watches) watch.controller.abort();
    await Promise.all([...watches.map(([, watch]) => watch.promise), ...this.operations, this.scheduler.idle()]);
    for (const [id, { sessionId, requestId }] of watches) {
      const interrupted = this.store.failHandoffExecution(id, 'Host 停止时任务尚未完成；可刷新会话状态', 'interrupted', null, { sessionId, requestId });
      if (interrupted?.execution.status === 'interrupted' && interrupted.execution.sessionId === sessionId && interrupted.execution.requestId === requestId) {
        this.#recordTerminalRuntimeStatus(id, sessionId, requestId, 'Host停止时任务尚未完成；保留原Session供后续只读追读。', ['Host停止前未观察到终态'], '恢复后只追读原Session；不会重发提示。');
      }
    }
    this.watches.clear();
    for (const lease of this.modelSelectionLeases.values()) lease.release();
    this.modelSelectionLeases.clear();
    for (const lease of this.governanceToolLeases.values()) lease.release();
    this.governanceToolLeases.clear();
    await Promise.allSettled([...new Set(Object.values(this.scopedRunners ?? {}))]
      .filter((runner) => typeof runner?.close === 'function').map((runner) => runner.close()));
  }
}

// Internal Host adapter: no Store/runtime factory escapes this closure. The caller supplies
// an already-claimed exact scope facade; ordinary scheduling and continuation stay disabled.
export function createRecoveredReworkExecutionRunner(deps) {
  const entries = new Map();
  let closed = false;
  function matching(input) {
    const id=input?.handoff?.id;
    return [...entries.values()].find(entry => entry.handoffs.has(id));
  }
  return Object.freeze({
    async runClaimed({handoff,store,activation}) {
      if(closed) throw new Error('rework-runner-closed');
      if(!activation?.activationId || !activation?.receiptId || !activation.tasks?.some(t=>t.handoffId===handoff?.id)
        || store?.db || store?.transaction) throw new Error('rework-runner-scope-invalid');
      const id=activation.activationId;
      let entry=entries.get(id);
      if(entry && (entry.store!==store || entry.receiptId!==activation.receiptId)) throw new Error('rework-runner-scope-changed');
      if(!entry) {
        const adapter=new HandoffExecutor({...deps,store,[recoveredRunnerMode]:true,
          scopedRunner:null,scopedRunners:null,sessionLifecycle:null,
          onHandoffTerminal:async()=>{}});
        entry={adapter,store,receiptId:activation.receiptId,handoffs:new Set(),requests:new Set()};
        entries.set(id,entry);
      }
      const key=handoff.id+'\0'+handoff.execution?.requestId;
      if(entry.requests.has(key)) throw new Error('rework-runner-request-already-started');
      entry.requests.add(key);entry.handoffs.add(handoff.id);
      const starting=recoveredRunnerInternals.get(entry.adapter)(handoff);
      entry.adapter.operations.add(starting);
      try { await starting; } finally { entry.adapter.operations.delete(starting); }
      const watch=entry.adapter.watches.get(handoff.id);
      if(watch && watch.requestId===handoff.execution.requestId) await watch.promise;
      return store.getHandoff(handoff.id);
    },
    async abortReceipt(receiptId) {
      for(const entry of entries.values()) if(entry.receiptId===receiptId) await entry.adapter.dispose();
    },
    allowsGovernanceToolExecution(exec) {
      const sessionId=exec?.agent?.session?.id;
      for(const entry of entries.values()) {
        if([...entry.adapter.watches.keys()].some(id=>entry.store.getHandoff(id)?.execution.sessionId===sessionId))
          return entry.adapter.allowsGovernanceToolExecution(exec);
      }
      return false;
    },
    resolveAgentContext(input) {return matching(input)?.adapter.resolveAgentContext(input) ?? null;},
    async close() {if(closed)return;closed=true;await Promise.all([...entries.values()].map(entry=>entry.adapter.dispose()));entries.clear();},
  });
}
