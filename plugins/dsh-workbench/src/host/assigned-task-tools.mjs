import { isNativeToolScope } from './native-tool-scope.mjs';

const TOOL_NAME = 'workbench_control_assigned_goal_task';

const output = {
  schema: { type: 'object', properties: { result: { type: 'string', required: true } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: value.result }],
};

export function createAssignedTaskTools({ store, assignedTaskControl, agentRegistry, defineTool, hasNativeToolScope = isNativeToolScope,
  resolveAgentContext, authorizeToolOperation = async () => false } = {}) {
  if (!store?.getHandoff || typeof store?.listAgentSessionUsages !== 'function'
    || typeof assignedTaskControl?.listForAgent !== 'function' || typeof assignedTaskControl?.startForAgent !== 'function'
    || typeof assignedTaskControl?.readControl !== 'function' || typeof assignedTaskControl?.captureCompletedHandoff !== 'function'
    || typeof agentRegistry?.get !== 'function'
    || typeof defineTool !== 'function' || typeof resolveAgentContext !== 'function'
    || typeof authorizeToolOperation !== 'function') throw new Error('assigned-task-tools-dependencies-invalid');

  const records = new WeakMap();

  function currentHandoff(record) {
    if (agentRegistry.get(record.sessionId) !== record.agent || record.agent.session?.id !== record.sessionId) {
      throw new Error('assigned-task-tool-agent-stale');
    }
    const handoff = store.getHandoff(record.handoffId);
    const promptWindow = handoff?.execution.status === 'starting' && handoff.execution.promptIntentAt
      && handoff.execution.promptIntentAuthorizationId === record.authorizationId
      && handoff.execution.promptIntentSessionId === record.sessionId
      && handoff.execution.promptIntentRequestId === record.requestId;
    if (!handoff || !(handoff.execution.status === 'running' || promptWindow)
      || handoff.execution.sessionId !== record.sessionId || handoff.execution.requestId !== record.requestId
      || handoff.agentId !== record.employeeId || handoff.snapshot?.agent?.id !== record.employeeId) {
      throw new Error('assigned-task-tool-task-stale');
    }
    const statuses = ['starting', 'running'];
    const usages = store.listAgentSessionUsages(undefined, { sessionId: record.sessionId, statuses })
      .filter((item) => item.sessionId === record.sessionId && statuses.includes(item.status));
    if (usages.length !== 1 || usages[0].taskId !== handoff.id || usages[0].requestId !== record.requestId
      || usages[0].employeeId !== record.employeeId) throw new Error('assigned-task-tool-task-ambiguous');
    const context = resolveAgentContext({ action: 'assigned-goal-task-control', handoff });
    if (!context || context.taskId !== handoff.id || context.handoffId !== handoff.id
      || context.actorId !== record.employeeId || context.sessionId !== record.sessionId
      || context.requestId !== record.requestId || context.role !== 'executor') {
      throw new Error('assigned-task-tool-actor-invalid');
    }
    return handoff;
  }

  function allows(exec) {
    const record = exec?.agent && records.get(exec.agent);
    if (!record || !record.active || exec.name !== TOOL_NAME) return false;
    try { currentHandoff(record); return record.tools.get(exec.name, exec.agent) === record.definition; }
    catch { return false; }
  }

  function definitionFor(record) {
    return defineTool({
      name: TOOL_NAME,
      description: 'List Owner-authorized direct GoalWorkflow child starts, explicitly enqueue one selected child, or read its verified completed result. Queueing returns immediately; the child runs through the shared scheduler under its own existing Native authorization.',
      parameters: {
        operation: { type: 'string', required: true, enum: ['list', 'start', 'read-result'] },
        controlId: { type: 'string' },
      },
      output,
      async execute(args, exec) {
        if (!allows(exec)) throw new Error('assigned-task-tool-not-authorized');
        const parent = currentHandoff(record);
        if (!['list','start','read-result'].includes(args.operation)
          || (args.operation === 'list' ? args.controlId !== undefined : typeof args.controlId !== 'string')) {
          throw new Error('assigned-task-tool-input-invalid');
        }
        if (await authorizeToolOperation({ toolName: TOOL_NAME, operation: args.operation,
          handoffId: parent.id, employeeId: record.employeeId, sessionId: record.sessionId,
          requestId: record.requestId }) !== true) throw new Error('assigned-task-operation-not-authorized');
        if (args.operation === 'list') {
          return { result: JSON.stringify(assignedTaskControl.listForAgent({ parentHandoffId: parent.id,
            employeeId: record.employeeId })) };
        }
        const control = assignedTaskControl.readControl(args.controlId);
        if (!control || control.parentHandoffId !== parent.id || control.scope.parentEmployeeId !== record.employeeId) {
          throw new Error('assigned-task-control-not-found');
        }
        if (args.operation === 'start') {
          const started = await assignedTaskControl.startForAgent({ controlId: control.controlId,
            parentHandoffId: parent.id, employeeId: record.employeeId,
            parentSessionId: record.sessionId, parentRequestId: record.requestId });
          return { result: JSON.stringify(started) };
        }
        return { result: JSON.stringify(await assignedTaskControl.captureCompletedHandoff(control.childHandoffId)) };
      },
    });
  }

  function install(agent, handoffId, requestId) {
    if (!hasNativeToolScope(agent)) throw new Error('assigned-task-tool-native-mode-required');
    if (records.has(agent)) throw new Error('assigned-task-tools-already-installed');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.execution.requestId !== requestId || handoff.execution.sessionId !== agent.session?.id
      || agentRegistry.get(agent.session.id) !== agent || handoff.agentId !== handoff.snapshot?.agent?.id) {
      throw new Error('assigned-task-tool-task-unavailable');
    }
    const native = store.getNativeTextAuthorization(handoffId);
    if (!native || !['active','exhausted'].includes(native.status) || native.revokedAt || native.expiresAt <= Date.now()) {
      throw new Error('assigned-task-tool-native-authorization-invalid');
    }
    const record = { agent, tools: agent.ctx.tools, handoffId, requestId, sessionId: agent.session.id,
      employeeId: handoff.agentId, authorizationId: native.authorizationId, active: false, definition: null };
    record.definition = definitionFor(record);
    const dispose = record.tools.register(record.definition);
    if (typeof dispose !== 'function' || record.tools.get(TOOL_NAME, agent) !== record.definition) {
      dispose?.();
      throw new Error('assigned-task-tool-registration-mismatch');
    }
    record.active = true;
    records.set(agent, record);
    return () => {
      if (!record.active) return;
      record.active = false;
      records.delete(agent);
      dispose();
    };
  }

  return Object.freeze({ install, allows, nativeTextAccess: true });
}
