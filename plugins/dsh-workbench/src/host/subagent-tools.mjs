import { createHash, randomUUID } from 'node:crypto';

const TOOL = 'workbench_delegate_temporary_subagent';

const objectSchema = (properties) => ({ type: 'object', properties, additionalProperties: false });
const output = (properties) => ({
  schema: objectSchema(properties),
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
});

function eventsFromFrame(frame) {
  if (frame?.type === 'event' && frame.event) return [frame.event];
  if (frame?.type === 'snapshot') return (frame.records ?? []).map((record) => record?.event ?? record).filter(Boolean);
  return [];
}

function messageText(event) {
  const parts = event.data?.message?.content;
  return Array.isArray(parts) ? parts.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('') : '';
}

function childTurnFromEvents(events, requestId) {
  let currentTurn = null;
  let targetTurn = null;
  let answer = '';
  let compaction = false;
  for (const event of events) {
    if (event.type === 'compaction/start') compaction = true;
    if (event.type === 'turn/start') currentTurn = event.data?.turn ?? null;
    else if (event.type === 'user/message' && event.data?.source?.kind === 'user'
      && event.data.source.rpcId === requestId && currentTurn !== null) targetTurn = currentTurn;
    else if (event.type === 'assistant/message' && event.data?.turn === targetTurn) answer = messageText(event);
    else if (event.type === 'turn/end' && event.data?.turn === targetTurn) {
      return { reason: event.data?.reason?.kind ?? 'unknown', answer, compaction };
    } else if (event.type === 'turn/end' && event.data?.turn === currentTurn) currentTurn = null;
  }
  return null;
}

async function readChildTurn(sessionController, sessionId, requestId, signal) {
  const events = [];
  for await (const frame of sessionController.follow({ address: { kind: 'session', sessionId } }, signal)) {
    events.push(...eventsFromFrame(frame));
    const terminal = childTurnFromEvents(events, requestId);
    if (terminal) return terminal;
  }
  return null;
}

async function readChildTurnAtIdle(sessionController, sessionId, requestId) {
  const address = { kind: 'session', sessionId };
  const controller = new AbortController();
  const iterator = sessionController.follow({ address }, controller.signal)[Symbol.asyncIterator]();
  try {
    const opening = await iterator.next();
    if (opening.done || opening.value?.type !== 'snapshot' || !Number.isSafeInteger(opening.value.cursor)) return null;
    const page = await sessionController.page({ address, throughSeq: opening.value.cursor, maxMessages: 50 });
    if (!Array.isArray(page?.records)) return null;
    return childTurnFromEvents(page.records.map((record) => record?.event).filter(Boolean), requestId);
  } finally {
    controller.abort();
    try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
  }
}

async function stopMonitor(controller, result) {
  if (!controller) return;
  let onAbort;
  const stopped = new Promise((resolve) => {
    if (controller.signal.aborted) resolve(null);
    else {
      onAbort = () => resolve(null);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  controller.abort();
  await Promise.race([result, stopped]);
  if (onAbort) controller.signal.removeEventListener('abort', onAbort);
}

function summaryFromAnswer(answer) {
  let value;
  try { value = JSON.parse(answer.trim()); } catch { throw new Error('subagent-result-invalid-json'); }
  if (!value || Array.isArray(value) || Object.keys(value).some((key) => !['version', 'summary', 'metrics'].includes(key))
    || value.version !== 1 || typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 2000
    || !Array.isArray(value.metrics) || value.metrics.length !== 0) throw new Error('subagent-result-contract-invalid');
  return value.summary.trim();
}

function matchesEffectiveRoute(config, route) {
  return config?.provider === route.provider && config?.model === route.model
    && (config?.reasoningEffort ?? undefined) === (route.reasoningEffort ?? undefined)
    && (config?.maxTokens ?? undefined) === (route.maxTokens ?? undefined);
}

export function createWorkbenchSubagentTools({ store, agentRegistry, sessionController, defineTool,
  resolveCurrentAgentContext, authorizeDelegation = null, createUserMessage = null } = {}) {
  if (typeof store?.getHandoff !== 'function' || typeof store?.getAgentSessionState !== 'function'
    || typeof store?.startAgentSubagentRun !== 'function' || typeof store?.updateAgentSubagentRun !== 'function'
    || typeof store?.getAgentSubagentRuns !== 'function' || typeof store?.getAgentSubagentRun !== 'function'
    || typeof store?.isWorkbenchSession !== 'function' || typeof agentRegistry?.get !== 'function'
    || typeof agentRegistry?.create !== 'function' || typeof agentRegistry?.isOwnedBy !== 'function'
    || typeof sessionController?.follow !== 'function' || typeof sessionController?.page !== 'function' || typeof defineTool !== 'function'
    || typeof resolveCurrentAgentContext !== 'function') throw new Error('workbench-subagent-tool-dependencies-invalid');

  const records = new WeakMap();

  const contextFor = (record, exec) => {
    if (!record || exec?.name !== TOOL || exec?.agent !== record.agent
      || record.tools.get(TOOL, record.agent) !== record.definition || agentRegistry.get(record.sessionId) !== record.agent
      || agentRegistry.currentInitiator?.() !== record.agent || record.agent.id !== record.sessionId
      || record.agent.session?.id !== record.sessionId) throw new Error('workbench-subagent-parent-agent-invalid');
    const context = resolveCurrentAgentContext({ action: 'employee-subagent' });
    if (!context || context.handoffId !== record.handoffId || context.taskId !== record.handoffId
      || context.sessionId !== record.sessionId || context.requestId !== record.requestId
      || context.actorId !== record.employeeId) throw new Error('workbench-subagent-parent-task-invalid');
    if (store.hasRequiredSessionGovernanceEvent(record.sessionId)) throw new Error('workbench-subagent-governance-pending');
    return context;
  };

  const allows = (exec) => {
    try { contextFor(records.get(exec?.agent), exec); return true; } catch { return false; }
  };

  const definition = defineTool({
    name: TOOL,
    description: 'Delegate one bounded subtask to a temporary child Agent under this task and frozen model. A prior host-authorized delegation-call grant is required; without one this returns blocked without creating a child. The child receives no DSH tools and cannot replace independent review.',
    parameters: {
      goal: { type: 'string', required: true },
      neededContext: { type: 'string' },
    },
    output: output({
      status: { type: 'string', required: true, enum: ['completed', 'blocked', 'failed'] },
      delegationId: { type: 'string', required: true },
      childSessionId: { type: 'string', required: true },
      resultSummary: { type: 'string' },
      blockedReason: { type: 'string' },
    }),
    async execute(args, exec) {
      const record = records.get(exec?.agent);
      const context = contextFor(record, exec);
      if (typeof args?.goal !== 'string' || !args.goal.trim() || args.goal.length > 1200
        || (args.neededContext !== undefined && (typeof args.neededContext !== 'string' || args.neededContext.length > 2400))) {
        throw new Error('workbench-subagent-input-invalid');
      }
      const handoff = store.getHandoff(context.handoffId);
      const currentSession = store.getAgentSessionState({ employeeId: context.actorId, taskId: context.taskId })
        .find((item) => item.isCurrent && item.sessionId === context.sessionId);
      if (!handoff || !currentSession || handoff.execution.status !== 'running'
        || handoff.execution.sessionId !== context.sessionId || handoff.execution.requestId !== context.requestId) {
        throw new Error('workbench-subagent-task-binding-stale');
      }
      const route = currentSession.modelSelection.source === 'agent'
        ? currentSession.modelSelection.selection : record.agent.session.requestHeader?.()?.config;
      if (typeof route?.provider !== 'string' || typeof route?.model !== 'string') throw new Error('workbench-subagent-frozen-model-unavailable');
      const agentOptions = { provider: route.provider, model: route.model,
        ...(typeof route.reasoningEffort === 'string' ? { reasoningEffort: route.reasoningEffort } : {}),
        ...(Number.isSafeInteger(route.maxTokens) && route.maxTokens > 0 ? { maxTokens: route.maxTokens } : {}) };
      const subagentModelSelection = { ...currentSession.modelSelection, effectiveRoute: agentOptions };
      const delegationId = randomUUID();
      const childSessionId = `session-${randomUUID()}`;
      const goal = args.goal.trim();
      const goalDigest = createHash('sha256').update(goal, 'utf8').digest('hex');
      const unresolvedRun = store.getAgentSubagentRuns({ employeeId: context.actorId, taskId: context.taskId }).find((run) =>
        run.parentSessionId === context.sessionId && run.parentRequestId === context.requestId
          && run.goalDigest === goalDigest && ['creating', 'running', 'unknown'].includes(run.status));
      if (unresolvedRun) return { status: 'blocked', delegationId: unresolvedRun.delegationId,
        childSessionId: unresolvedRun.childSessionId, blockedReason: 'matching-subagent-outcome-unresolved' };
      if (typeof authorizeDelegation !== 'function') {
        return { status: 'blocked', delegationId, childSessionId: '', blockedReason: 'delegation-authorization-unavailable' };
      }
      const authorization = await authorizeDelegation({ phase: 'reserve', delegationId, context, handoff,
        parentSessionId: context.sessionId, parentRequestId: context.requestId, goalDigest,
        modelSelection: subagentModelSelection });
      if (!authorization || authorization.authorized !== true || typeof authorization.authorizationId !== 'string'
        || !authorization.authorizationId.trim() || authorization.authorizationId.length > 160) {
        return { status: 'blocked', delegationId, childSessionId: '', blockedReason: 'delegation-budget-not-authorized' };
      }
      const authorizedContext = contextFor(record, exec);
      const authorizedHandoff = store.getHandoff(authorizedContext.handoffId);
      const authorizedBinding = store.getAgentSessionState({ employeeId: authorizedContext.actorId, taskId: authorizedContext.taskId })
        .find((item) => item.isCurrent && item.sessionId === authorizedContext.sessionId);
      if (!authorizedHandoff || !authorizedBinding || authorizedHandoff.execution.status !== 'running'
        || authorizedHandoff.execution.requestId !== authorizedContext.requestId
        || JSON.stringify(authorizedBinding.modelSelection) !== JSON.stringify(currentSession.modelSelection)) {
        throw new Error('workbench-subagent-parent-binding-stale');
      }
      const scopeDigest = createHash('sha256').update(JSON.stringify({ taskId: context.taskId, employeeId: context.actorId,
        parentSessionId: context.sessionId, parentRequestId: context.requestId, snapshot: handoff.snapshot, goalDigest,
        modelSelection: subagentModelSelection, authorizationId: authorization.authorizationId }), 'utf8').digest('hex');
      try {
        store.startAgentSubagentRun({ delegationId, employeeId: context.actorId, taskId: context.taskId,
          parentSessionId: context.sessionId, parentRequestId: context.requestId, childSessionId, goalDigest, scopeDigest,
          authorizationId: authorization.authorizationId, modelSelection: subagentModelSelection });
      } catch (error) {
        if (error?.existingRun) return { status: 'blocked', delegationId: error.existingRun.delegationId,
          childSessionId: error.existingRun.childSessionId, blockedReason: 'matching-subagent-outcome-unresolved' };
        throw error;
      }
      const neededContext = typeof args.neededContext === 'string' ? args.neededContext.trim() : '';
      const metrics = handoff.snapshot.card.metrics.map(({ id, name, value, unit, period }) => ({ id, name, value, unit, period }));
      const prompt = [
        '这是当前员工在同一任务内发起的一次性子代理。仅完成委派子目标，不调用工具、不改变业务数据、不创建更多代理，也不代替独立审核。',
        `父任务目标：${handoff.snapshot.goal}`,
        `员工职责：${handoff.snapshot.agent.description || '未填写'}`,
        `当前项目：${handoff.snapshot.card.projectName || '未归属项目'}`,
        `当前卡片：${handoff.snapshot.card.title}`,
        `任务资料与口径：${handoff.snapshot.card.description || '未填写'}`,
        `已有指标：${JSON.stringify(metrics)}`,
        `委派子目标：${goal}`,
        ...(neededContext ? [`当前任务所需补充证据：\n${neededContext}`] : []),
        '只根据上列当前任务资料和明确证据回答；不访问无关会话历史。',
        '只返回一个 JSON 对象，不要 Markdown 代码围栏或其它文字。格式：{"version":1,"summary":"子任务结果","metrics":[]}。',
      ].join('\n');
      let handle;
      let monitorController;
      let monitorResult = Promise.resolve(null);
      let abortListener;
      let followupStarted = false;
      let failureReason = 'child-create-or-run-failed';
      try {
        if (exec?.signal?.aborted) throw new Error('workbench-subagent-parent-canceled');
        handle = await agentRegistry.create({ sessionId: childSessionId, parentAgent: record.agent, agentOptions });
        if (!handle?.agent || handle.agent.id !== childSessionId || handle.agent.session?.id !== childSessionId
          || agentRegistry.get(childSessionId) !== handle.agent || !agentRegistry.isOwnedBy(childSessionId, record.agent)
          || handle.agent.session.header?.parentSession !== context.sessionId || typeof handle.dispose !== 'function'
          || typeof handle.agent.followup !== 'function' || typeof handle.agent.whenIdle !== 'function') {
          throw new Error('workbench-subagent-child-ownership-invalid');
        }
        const currentContext = contextFor(record, exec);
        const currentHandoff = store.getHandoff(currentContext.handoffId);
        const currentBinding = store.getAgentSessionState({ employeeId: currentContext.actorId, taskId: currentContext.taskId })
          .find((item) => item.isCurrent && item.sessionId === currentContext.sessionId);
        if (!currentHandoff || !currentBinding || currentHandoff.execution.status !== 'running'
          || currentHandoff.execution.requestId !== currentContext.requestId
          || JSON.stringify(currentHandoff.snapshot) !== JSON.stringify(handoff.snapshot) || exec?.signal?.aborted) {
          throw new Error('workbench-subagent-parent-binding-stale');
        }
        const currentAuthorization = await authorizeDelegation({ phase: 'validate', delegationId, context: currentContext, handoff: currentHandoff,
          parentSessionId: currentContext.sessionId, parentRequestId: currentContext.requestId,
          goalDigest, modelSelection: subagentModelSelection });
        if (currentAuthorization?.authorized !== true || currentAuthorization.authorizationId !== authorization.authorizationId) {
          throw new Error('workbench-subagent-authorization-changed');
        }
        if (JSON.stringify(currentBinding.modelSelection) !== JSON.stringify(currentSession.modelSelection)
          || !matchesEffectiveRoute(record.agent.session.requestHeader?.()?.config, subagentModelSelection.effectiveRoute)) {
          throw new Error('workbench-subagent-model-selection-changed');
        }
        contextFor(record, exec);
        if (exec?.signal?.aborted) throw new Error('workbench-subagent-parent-canceled');
        store.updateAgentSubagentRun({ delegationId, status: 'running' });
        monitorController = new AbortController();
        const monitor = readChildTurn(sessionController, childSessionId, delegationId, monitorController.signal);
        monitorResult = monitor.then((value) => value, () => null);
        abortListener = () => {
          try { Promise.resolve(handle.agent.cancel?.({ kind: 'disposed' })).catch(() => {}); } catch {}
        };
        exec?.signal?.addEventListener('abort', abortListener, { once: true });
        const message = createUserMessage
          ? createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user', rpcId: delegationId } })
          : { content: [{ type: 'text', text: prompt }], source: { kind: 'user', rpcId: delegationId } };
        followupStarted = true;
        failureReason = 'child-followup-call-outcome-unknown';
        handle.agent.followup(message);
        failureReason = 'child-idle-outcome-unknown';
        await handle.agent.whenIdle();
        if (exec?.signal?.aborted) {
          store.updateAgentSubagentRun({ delegationId, status: 'canceled', terminalReason: 'parent-canceled' });
          return { status: 'blocked', delegationId, childSessionId, blockedReason: 'parent-canceled' };
        }
        failureReason = 'child-result-verification-outcome-unknown';
        await stopMonitor(monitorController, monitorResult);
        const terminal = await readChildTurnAtIdle(sessionController, childSessionId, delegationId).catch(() => null);
        if (!terminal || terminal.reason !== 'completed' || terminal.compaction) {
          const blockedReason = terminal?.compaction ? 'child-context-compacted' : 'child-turn-terminal-unverified';
          store.updateAgentSubagentRun({ delegationId, status: 'unknown', terminalReason: blockedReason });
          return { status: 'blocked', delegationId, childSessionId, blockedReason };
        }
        let resultSummary;
        try { resultSummary = summaryFromAnswer(terminal.answer); } catch (error) {
          store.updateAgentSubagentRun({ delegationId, status: 'failed', terminalReason: error.message });
          return { status: 'failed', delegationId, childSessionId, blockedReason: error.message };
        }
        const resultDigest = createHash('sha256').update(resultSummary, 'utf8').digest('hex');
        store.updateAgentSubagentRun({ delegationId, status: 'completed', resultSummary, resultDigest, terminalReason: 'completed' });
        return { status: 'completed', delegationId, childSessionId, resultSummary };
      } catch (error) {
        const existing = store.getAgentSubagentRun(delegationId);
        if (existing && ['creating', 'running'].includes(existing.status)) {
          const canceled = exec?.signal?.aborted;
          const uncertain = followupStarted && !canceled;
          const terminalReason = canceled ? 'parent-canceled' : uncertain ? failureReason : 'child-create-or-run-failed';
          try { store.updateAgentSubagentRun({ delegationId, status: canceled ? 'canceled' : uncertain ? 'unknown' : 'failed', terminalReason }); } catch {}
        }
        const current = store.getAgentSubagentRun(delegationId);
        if (current?.status === 'unknown') return { status: 'blocked', delegationId, childSessionId,
          blockedReason: current.terminalReason };
        if (followupStarted && !exec?.signal?.aborted && current && ['creating', 'running'].includes(current.status)) return { status: 'blocked', delegationId, childSessionId,
          blockedReason: failureReason };
        if (exec?.signal?.aborted || current?.status === 'canceled') return { status: 'blocked', delegationId, childSessionId,
          blockedReason: 'parent-canceled' };
        return { status: 'failed', delegationId, childSessionId,
          blockedReason: current?.terminalReason ?? 'child-create-or-run-failed' };
      } finally {
        exec?.signal?.removeEventListener('abort', abortListener);
        await stopMonitor(monitorController, monitorResult);
        try { await handle?.dispose?.(); } catch {}
      }
    },
  });

  return {
    install(agent, handoffId, requestId) {
      const sessionId = agent?.session?.id;
      if (!agent || agent.id !== sessionId || agentRegistry.get(sessionId) !== agent) throw new Error('workbench-subagent-parent-agent-invalid');
      const handoff = store.getHandoff(handoffId);
      const binding = handoff && store.getAgentSessionState({ employeeId: handoff.agentId, taskId: handoffId })
        .find((item) => item.isCurrent);
      if (!handoff || handoff.execution.sessionId !== sessionId || handoff.execution.requestId !== requestId
        || !binding || binding.sessionId !== sessionId) throw new Error('workbench-subagent-parent-task-invalid');
      const record = { agent, tools: agent.ctx.tools, definition, sessionId, handoffId, requestId, employeeId: handoff.agentId };
      records.set(agent, record);
      const unregister = agent.ctx.tools.register(definition);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        records.delete(agent);
        unregister?.();
      };
    },
    allows,
  };
}
