import { isNativeToolScope } from './native-tool-scope.mjs';

const TOOL_NAME = 'workbench_task_memory';
const OUTPUT = { schema: { type: 'object', properties: { result: { type: 'string', required: true } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: value.result }] };

export function createTaskMemoryTools({ store, service, agentRegistry, defineTool, hasNativeToolScope = isNativeToolScope, resolveCurrentAgentContext, runWithIdentity }) {
  if (typeof store?.getHandoff !== 'function' || typeof service?.listAllowedDocuments !== 'function'
    || typeof service?.readDocument !== 'function' || typeof service?.loadForToolSearch !== 'function' || typeof agentRegistry?.get !== 'function'
    || typeof defineTool !== 'function' || typeof resolveCurrentAgentContext !== 'function' || typeof runWithIdentity !== 'function') {
    throw new Error('task-memory-tools-dependencies-invalid');
  }
  const records = new WeakMap();

  function currentHandoff(record) {
    if (agentRegistry.get(record.sessionId) !== record.agent || record.agent.session?.id !== record.sessionId) throw new Error('task-memory-agent-stale');
    const handoff = store.getHandoff(record.handoffId);
    const promptIntentActive = typeof handoff?.execution?.promptIntentAt === 'string' && handoff.execution.promptIntentAt.length > 0;
    const callable = handoff?.execution?.status === 'running' || (handoff?.execution?.status === 'starting' && promptIntentActive);
    if (!handoff || handoff.id !== record.handoffId || handoff.agentId !== record.employeeId
      || !callable || handoff.execution.sessionId !== record.sessionId
      || handoff.execution.requestId !== record.requestId) throw new Error('task-memory-task-stale');
    return handoff;
  }

  function allows(exec) {
    const record = exec?.agent && records.get(exec.agent);
    if (!record || !record.active || exec.name !== TOOL_NAME || exec.agent !== record.agent) return false;
    try { currentHandoff(record); return record.tools.get(exec.name, exec.agent) === record.definition; }
    catch { return false; }
  }

  function withTrustedAgent(record, exec, operation) {
    if (!allows(exec)) throw new Error('task-memory-tool-not-authorized');
    const run = () => {
      const handoff = currentHandoff(record);
      const context = resolveCurrentAgentContext({ action: 'task-memory-read' });
      if (!context || context.handoffId !== record.handoffId || context.taskId !== record.handoffId
        || context.sessionId !== record.sessionId || context.requestId !== record.requestId || context.actorId !== record.employeeId) {
        throw new Error('task-memory-tool-context-invalid');
      }
      return runWithIdentity({ employeeId: record.employeeId, taskId: handoff.id,
        projectName: handoff.snapshot?.card?.projectName ?? null }, operation);
    };
    let initiator;
    try { initiator = agentRegistry.currentInitiator?.(); } catch {}
    if (initiator === record.agent) return run();
    if (typeof agentRegistry.withInitiator !== 'function') throw new Error('task-memory-initiator-unavailable');
    return agentRegistry.withInitiator(record.agent, run);
  }

  function definitionFor(record) {
    return defineTool({
      name: TOOL_NAME,
      description: 'Read only Markdown sources linked to this task card and explicitly authorized for this task. It cannot browse the archive or write files.',
      parameters: {
        operation: { type: 'string', required: true, enum: ['list', 'read', 'search'] },
        relativePath: { type: 'string' },
        query: { type: 'string' },
        mode: { type: 'string', enum: ['keyword', 'semantic'] },
      },
      output: OUTPUT,
      async execute(args, exec) {
        return withTrustedAgent(record, exec, async () => {
          if (!args || typeof args !== 'object' || Array.isArray(args)
            || Object.keys(args).some((key) => !['operation', 'relativePath', 'query', 'mode'].includes(key))) throw new Error('task-memory-tool-arguments-invalid');
          if (args.operation === 'list') return { result: JSON.stringify(await service.listAllowedDocuments({ phase: 'tool' })) };
          if (args.operation === 'read') return { result: JSON.stringify(await service.readDocument({ relativePath: args.relativePath, phase: 'tool' })) };
          if (args.operation === 'search') {
            if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200) throw new Error('task-memory-search-invalid');
            return { result: JSON.stringify(await service.loadForToolSearch({ query: args.query, ...(args.mode === undefined ? {} : { mode: args.mode }) })) };
          }
          throw new Error('task-memory-operation-invalid');
        });
      },
    });
  }

  function install(agent, handoffId, requestId) {
    if (!hasNativeToolScope(agent)) throw new Error('task-memory-native-mode-required');
    if (records.has(agent)) throw new Error('task-memory-tool-already-installed');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.execution?.requestId !== requestId || handoff.execution?.sessionId !== agent.session?.id
      || !['starting', 'running'].includes(handoff.execution.status) || handoff.agentId === null || agentRegistry.get(agent.session.id) !== agent) {
      throw new Error('task-memory-task-unavailable');
    }
    const record = { agent, handoffId, requestId, sessionId: agent.session.id, employeeId: handoff.agentId,
      tools: agent.ctx.tools, active: false, definition: null };
    record.definition = definitionFor(record);
    const dispose = record.tools.register(record.definition);
    if (typeof dispose !== 'function' || record.tools.get(record.definition.name, agent) !== record.definition) {
      dispose?.(); throw new Error('task-memory-tool-registration-mismatch');
    }
    record.active = true;
    records.set(agent, record);
    let disposed = false;
    return () => { if (disposed) return; disposed = true; record.active = false; records.delete(agent); dispose(); };
  }

  return Object.freeze({ install, allows, nativeTextAccess: true });
}
