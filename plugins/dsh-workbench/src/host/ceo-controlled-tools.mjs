import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { isNativeToolScope } from './native-tool-scope.mjs';

const TOOL_NAME = 'workbench_ceo_controlled_patrol';
const OUTPUT = { schema: { type: 'object', properties: { result: { type: 'string', required: true } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: value.result }] };

export function createCeoControlledTools({ store, service, readProjectMetadata, getOccurrenceIdForHandoff, agentRegistry, defineTool, hasNativeToolScope = isNativeToolScope, resolveCurrentAgentContext,
  authorizeNativeToolOperation, authorizeParentAccess, runWithIdentity } = {}) {
  if (!store?.db || typeof store.getHandoff !== 'function' || !service || typeof agentRegistry?.get !== 'function'
    || typeof readProjectMetadata !== 'function' || typeof getOccurrenceIdForHandoff !== 'function'
    || typeof defineTool !== 'function' || typeof resolveCurrentAgentContext !== 'function'
    || typeof authorizeNativeToolOperation !== 'function' || typeof authorizeParentAccess !== 'function'
    || typeof runWithIdentity !== 'function') throw new Error('ceo-controlled-tools-dependencies-invalid');

  const records = new WeakMap();
  const currentTask = (record) => {
    if (!record.active || agentRegistry.get(record.sessionId) !== record.agent || record.agent.session?.id !== record.sessionId
      || record.agent.id !== record.sessionId || record.agent.ctx?.tools?.get(TOOL_NAME, record.agent) !== record.definition) {
      throw new Error('ceo-controlled-agent-stale');
    }
    const handoff = store.getHandoff(record.handoffId);
    if (!handoff || handoff.agentId !== DEFAULT_CEO_AGENT_ID || handoff.snapshot?.agent?.id !== DEFAULT_CEO_AGENT_ID
      || handoff.execution?.sessionId !== record.sessionId || handoff.execution?.requestId !== record.requestId
      || !['starting', 'running'].includes(handoff.execution?.status)) throw new Error('ceo-controlled-task-stale');
    const identity = resolveCurrentAgentContext({ action: 'ceo-controlled-tool' });
    if (!identity || identity.actorId !== DEFAULT_CEO_AGENT_ID || identity.taskId !== handoff.id || identity.handoffId !== handoff.id
      || identity.sessionId !== record.sessionId || identity.requestId !== record.requestId) throw new Error('ceo-controlled-task-identity-invalid');
    return handoff;
  };

  const allows = (exec) => {
    const record = exec?.agent && records.get(exec.agent);
    if (!record || exec?.name !== TOOL_NAME || exec.agent !== record.agent) return false;
    try { currentTask(record); return agentRegistry.currentInitiator?.() === record.agent; } catch { return false; }
  };

  const install = (agent, handoffId, requestId) => {
    if (!store.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(handoffId)) return () => {};
    if (!hasNativeToolScope(agent)) {
      throw new Error('ceo-controlled-native-tool-required');
    }
    if (records.has(agent)) throw new Error('ceo-controlled-tool-already-installed');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.agentId !== DEFAULT_CEO_AGENT_ID || handoff.execution.sessionId !== agent.session?.id
      || handoff.execution.requestId !== requestId || agentRegistry.get(agent.session.id) !== agent) {
      throw new Error('ceo-controlled-tool-task-unavailable');
    }
    const record = { agent, handoffId, requestId, sessionId: agent.session.id, active: false, definition: null };
    record.definition = defineTool({
      name: TOOL_NAME,
      description: 'Read metadata for the single Owner-authorized project or dispatch at most one required archive-maintenance handoff in that project. This tool cannot modify archive content, goals, metrics, or authorization.',
      parameters: { operation: { type: 'string', required: true, enum: ['read-project-state', 'dispatch-required-archive-maintenance'] } },
      output: OUTPUT,
      async execute(args, exec) {
        if (!allows(exec)) throw new Error('ceo-controlled-tool-not-authorized');
        if (!args || typeof args !== 'object' || Array.isArray(args)
          || Reflect.ownKeys(args).some((key) => key !== 'operation')
          || !['read-project-state', 'dispatch-required-archive-maintenance'].includes(args.operation)) {
          throw new Error('ceo-controlled-tool-arguments-invalid');
        }
        const current = currentTask(record);
        const operation = args.operation;
        const nativeAllowed = await authorizeNativeToolOperation({ toolName: TOOL_NAME, operation,
          handoffId: current.id, employeeId: DEFAULT_CEO_AGENT_ID, sessionId: record.sessionId, requestId: record.requestId });
        if (nativeAllowed !== true || !(await authorizeParentAccess({ handoff: current, sessionId: record.sessionId,
          requestId: record.requestId, operation }))) throw new Error('ceo-controlled-grant-no-longer-authorizes-this-read');
        return runWithIdentity({ employeeId: DEFAULT_CEO_AGENT_ID, taskId: current.id,
          projectName: current.snapshot?.card?.projectName ?? null }, async () => {
          const verified = resolveCurrentAgentContext({ action: 'ceo-controlled-tool' });
          if (!verified || verified.handoffId !== current.id || verified.sessionId !== record.sessionId
            || verified.requestId !== record.requestId || verified.actorId !== DEFAULT_CEO_AGENT_ID) {
            throw new Error('ceo-controlled-task-identity-invalid');
          }
          if (operation === 'read-project-state') return { result: JSON.stringify(await readProjectMetadata({
            handoff: current, sessionId: record.sessionId, requestId: record.requestId })) };
          const receipt = await service.dispatchRequiredArchiveMaintenance({ occurrenceId: getOccurrenceIdForHandoff(current.id),
            parentHandoffId: current.id, sessionId: record.sessionId, requestId: record.requestId });
          return { result: JSON.stringify(receipt) };
        });
      },
    });
    const tools = agent.ctx.tools;
    const dispose = tools.register(record.definition);
    if (typeof dispose !== 'function' || tools.get(TOOL_NAME, agent) !== record.definition) {
      dispose?.(); throw new Error('ceo-controlled-tool-registration-invalid');
    }
    record.active = true;
    records.set(agent, record);
    let disposed = false;
    return () => { if (disposed) return; disposed = true; record.active = false; records.delete(agent); dispose(); };
  };

  return Object.freeze({ install, allows, nativeTextAccess: true });
}
