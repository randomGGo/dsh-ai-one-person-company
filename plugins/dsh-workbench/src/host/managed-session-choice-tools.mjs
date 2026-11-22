import { isNativeToolScope } from './native-tool-scope.mjs';

const TOOL_NAME = 'workbench_choose_managed_session';

const output = {
  schema: { type: 'object', properties: { result: { type: 'string', required: true } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: value.result }],
};

export function createManagedSessionChoiceTools({ store, goalWorkflow, managedSessionChoice, agentRegistry, defineTool, hasNativeToolScope = isNativeToolScope,
  resolveAgentContext, authorizeToolOperation = async () => false } = {}) {
  if (!store?.getHandoff || typeof goalWorkflow?.get !== 'function' || typeof managedSessionChoice?.listAgentChoices !== 'function'
    || typeof managedSessionChoice?.chooseForAgent !== 'function' || typeof agentRegistry?.get !== 'function'
    || typeof defineTool !== 'function' || typeof resolveAgentContext !== 'function') {
    throw new Error('managed-session-choice-tools-dependencies-invalid');
  }
  const records = new WeakMap();

  function currentHandoff(record) {
    if (!record.active || agentRegistry.get(record.sessionId) !== record.agent || record.agent.session?.id !== record.sessionId) {
      throw new Error('managed-session-choice-tool-agent-stale');
    }
    const handoff = store.getHandoff(record.handoffId);
    if (!handoff || !['starting', 'running'].includes(handoff.execution.status)
      || handoff.execution.sessionId !== record.sessionId || handoff.execution.requestId !== record.requestId
      || handoff.agentId !== record.employeeId || handoff.snapshot.agent?.id !== record.employeeId) {
      throw new Error('managed-session-choice-tool-task-stale');
    }
    const statuses = ['starting', 'running'];
    const usages = store.listAgentSessionUsages(undefined, { sessionId: record.sessionId, statuses })
      .filter((item) => item.sessionId === record.sessionId && statuses.includes(item.status));
    if (usages.length !== 1 || usages[0].taskId !== handoff.id || usages[0].requestId !== record.requestId
      || usages[0].employeeId !== record.employeeId) throw new Error('managed-session-choice-tool-task-ambiguous');
    const context = resolveAgentContext({ action: 'goal-workflow-managed-session-choice', handoff });
    if (!context || context.taskId !== handoff.id || context.handoffId !== handoff.id || context.actorId !== record.employeeId
      || context.sessionId !== record.sessionId || context.requestId !== record.requestId || context.role !== 'executor') {
      throw new Error('managed-session-choice-tool-actor-invalid');
    }
    return handoff;
  }

  const allows = (exec) => {
    const record = exec?.agent && records.get(exec.agent);
    if (!record || !record.active || exec.name !== TOOL_NAME) return false;
    try { currentHandoff(record); return record.tools.get(exec.name, exec.agent) === record.definition; }
    catch { return false; }
  };

  const definitionFor = (record) => defineTool({
    name: TOOL_NAME,
    description: 'For your current owned task, inspect existing Owner-authorized reuse sessions; for a directly assigned GoalWorkflow child, inspect and select new or an authorized reuse. Selection records a choice only; it does not switch sessions, start tasks, or grant access.',
    parameters: {
      operation: { type: 'string', required: true, enum: ['list', 'choose-new', 'choose-reuse'] },
      targetHandoffId: { type: 'string', required: true },
      sessionId: { type: 'string' },
      historyGrantId: { type: 'string' },
    },
    output,
    async execute(args, exec) {
      if (!allows(exec)) throw new Error('managed-session-choice-tool-not-authorized');
      const parent = currentHandoff(record);
      const operation = args.operation;
      if (await authorizeToolOperation({ toolName: TOOL_NAME, operation, handoffId: parent.id,
        employeeId: record.employeeId, sessionId: record.sessionId, requestId: record.requestId }) !== true) {
        throw new Error('managed-session-choice-operation-not-authorized');
      }
      currentHandoff(record);
      if (operation === 'list') {
        if (typeof args.targetHandoffId !== 'string' || args.sessionId !== undefined || args.historyGrantId !== undefined) throw new Error('managed-session-choice-tool-input-invalid');
        if (args.targetHandoffId === parent.id) {
          return { result: JSON.stringify(await managedSessionChoice.listOwnTaskChoices({ handoffId: parent.id,
            employeeId: record.employeeId, parentSessionId: record.sessionId, parentRequestId: record.requestId,
            parentAuthorizationId: record.parentAuthorizationId, parentRoute: record.parentRoute,
            assertCurrentActor: () => currentHandoff(record) })) };
        }
        const workflow = goalWorkflow.get(parent.id);
        if (!workflow || workflow.status !== 'active' || !Array.isArray(workflow.steps)) throw new Error('managed-session-choice-workflow-unavailable');
        const children = workflow.steps.filter((step) => step.status === 'dispatched' && step.childHandoffId === args.targetHandoffId);
        if (children.length !== 1) throw new Error('managed-session-choice-direct-child-required');
        return { result: JSON.stringify(await managedSessionChoice.listAgentChoices({ parentHandoffId: parent.id,
          targetHandoffId: args.targetHandoffId, employeeId: record.employeeId, parentSessionId: record.sessionId,
          parentRequestId: record.requestId, parentAuthorizationId: record.parentAuthorizationId, parentRoute: record.parentRoute })) };
      }
      if (operation === 'choose-new') {
        if (typeof args.targetHandoffId !== 'string' || args.sessionId !== undefined || args.historyGrantId !== undefined) throw new Error('managed-session-choice-tool-input-invalid');
        return { result: JSON.stringify(await managedSessionChoice.chooseForAgent({ parentHandoffId: parent.id,
          targetHandoffId: args.targetHandoffId, employeeId: record.employeeId, parentSessionId: record.sessionId,
          parentRequestId: record.requestId, parentAuthorizationId: record.parentAuthorizationId,
          parentRoute: record.parentRoute, mode: 'new' })) };
      }
      if (operation === 'choose-reuse') {
        if (typeof args.targetHandoffId !== 'string' || typeof args.sessionId !== 'string' || typeof args.historyGrantId !== 'string') {
          throw new Error('managed-session-choice-tool-input-invalid');
        }
        if (args.targetHandoffId === parent.id) {
          return { result: JSON.stringify(await managedSessionChoice.chooseReuseForOwnTask({ handoffId: parent.id,
            employeeId: record.employeeId, parentSessionId: record.sessionId, parentRequestId: record.requestId,
            parentAuthorizationId: record.parentAuthorizationId, parentRoute: record.parentRoute,
            sessionId: args.sessionId, grantId: args.historyGrantId,
            assertCurrentActor: () => currentHandoff(record) })) };
        }
        return { result: JSON.stringify(await managedSessionChoice.chooseForAgent({ parentHandoffId: parent.id,
          targetHandoffId: args.targetHandoffId, employeeId: record.employeeId, parentSessionId: record.sessionId,
          parentRequestId: record.requestId, parentAuthorizationId: record.parentAuthorizationId,
          parentRoute: record.parentRoute, mode: 'reuse', sessionId: args.sessionId, grantId: args.historyGrantId })) };
      }
      throw new Error('managed-session-choice-tool-input-invalid');
    },
  });

  const install = (agent, handoffId, requestId) => {
    if (!hasNativeToolScope(agent)) {
      throw new Error('managed-session-choice-native-tool-mode-required');
    }
    if (records.has(agent)) throw new Error('managed-session-choice-tools-already-installed');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.execution.requestId !== requestId || handoff.execution.sessionId !== agent.session?.id
      || agentRegistry.get(agent.session.id) !== agent || handoff.agentId !== handoff.snapshot.agent?.id) {
      throw new Error('managed-session-choice-tool-task-unavailable');
    }
    const native = store.getNativeTextAuthorization(handoffId);
    if (!native || !['active','exhausted'].includes(native.status) || native.revokedAt || native.expiresAt <= Date.now()) {
      throw new Error('managed-session-choice-tool-native-authorization-invalid');
    }
    const record = { agent, tools: agent.ctx.tools, handoffId, requestId, sessionId: agent.session.id,
      employeeId: handoff.agentId, parentAuthorizationId: native.authorizationId,
      parentRoute: { provider: native.provider, model: native.model, modelSelection: native.modelSelection }, active: false, definition: null };
    record.definition = definitionFor(record);
    const dispose = record.tools.register(record.definition);
    if (typeof dispose !== 'function' || record.tools.get(TOOL_NAME, agent) !== record.definition) {
      dispose?.();
      throw new Error('managed-session-choice-tool-registration-mismatch');
    }
    record.active = true;
    records.set(agent, record);
    return () => {
      if (!record.active) return;
      record.active = false;
      records.delete(agent);
      dispose();
    };
  };

  return Object.freeze({ install, allows, nativeTextAccess: true });
}
