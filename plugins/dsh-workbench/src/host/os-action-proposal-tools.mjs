import { z } from 'zod';
import { resolveOsActionExecutable } from './os-isolation-runner.mjs';
import { isNativeToolScope } from './native-tool-scope.mjs';

const TOOL_NAME = 'workbench_propose_os_action';
const inputSchema = z.object({
  intent: z.string().trim().min(1).max(500),
  command: z.array(z.string().max(1024)).min(1).max(32),
  tools: z.array(z.enum(['browser','terminal','project_files','public_network','other'])).min(1).max(5),
  directories: z.array(z.string().max(180)).max(12),
  domains: z.array(z.string().max(253)).max(12),
  sideEffects: z.array(z.enum(['read_only','write_project_files','contact_external_service','publish_or_send','purchase_or_payment'])).min(1).max(5),
}).strict();

const output = { schema: { type: 'object', properties: { result: { type: 'string', required: true } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: value.result }] };

export function createOsActionProposalTools({ store, agentRegistry, defineTool, hasNativeToolScope = isNativeToolScope, authorizeToolOperation } = {}) {
  if (typeof store?.createOsActionProposal !== 'function' || typeof store?.getHandoff !== 'function'
    || typeof store?.getNativeTextAuthorization !== 'function' || typeof agentRegistry?.get !== 'function'
    || typeof defineTool !== 'function' || typeof authorizeToolOperation !== 'function') {
    throw new Error('os-action-proposal-tools-dependencies-invalid');
  }
  const records = new WeakMap();
  const allows = (exec) => {
    const record = exec?.agent && records.get(exec.agent);
    if (!record || !record.active || exec.name !== TOOL_NAME || record.tools.get(exec.name, exec.agent) !== record.definition) return false;
    try {
      const initiator = agentRegistry.currentInitiator?.();
      const handoff = store.getHandoff(record.handoffId);
      const promptToolWindow = handoff?.execution.status === 'starting' && handoff.execution.promptIntentAt
        && handoff.execution.promptIntentAuthorizationId === record.authorizationId
        && handoff.execution.promptIntentSessionId === record.sessionId
        && handoff.execution.promptIntentRequestId === record.requestId;
      return initiator === record.agent && agentRegistry.get(record.sessionId) === record.agent
        && record.agent.session?.id === record.sessionId && (handoff?.execution.status === 'running' || promptToolWindow)
        && handoff.agentId === record.employeeId && handoff.execution.sessionId === record.sessionId
        && handoff.execution.requestId === record.requestId;
    } catch { return false; }
  };

  const definitionFor = (record) => defineTool({
    name: TOOL_NAME,
    description: 'Propose one concrete local command action for Owner review. This records an unapproved proposal only; it does not authorize or start execution. Never include secrets in command arguments.',
    parameters: {
      intent: { type: 'string', required: true },
      command: { type: 'array', required: true, items: { type: 'string' } },
      tools: { type: 'array', required: true, items: { type: 'string', enum: ['browser','terminal','project_files','public_network','other'] } },
      directories: { type: 'array', required: true, items: { type: 'string' } },
      domains: { type: 'array', required: true, items: { type: 'string' } },
      sideEffects: { type: 'array', required: true, items: { type: 'string', enum: ['read_only','write_project_files','contact_external_service','publish_or_send','purchase_or_payment'] } },
    },
    output,
    async execute(untrustedArgs, exec) {
      const args = inputSchema.parse(untrustedArgs);
      if (!allows(exec)) throw new Error('os-action-proposal-tool-not-authorized');
      const handoff = store.getHandoff(record.handoffId);
      const grant = store.getNativeTextAuthorization(record.handoffId);
      if (!grant || grant.authorizationId !== record.authorizationId || !['active','exhausted'].includes(grant.status)
        || grant.revokedAt || grant.expiresAt <= Date.now()) throw new Error('os-action-source-native-authorization-stale');
      if (await authorizeToolOperation({ toolName: TOOL_NAME, operation: 'propose', handoffId: handoff.id,
        employeeId: record.employeeId, sessionId: record.sessionId, requestId: record.requestId }) !== true) {
        throw new Error('os-action-proposal-operation-not-authorized');
      }
      if (!allows(exec)) throw new Error('os-action-proposal-task-changed-during-authorization');
      const currentGrant = store.getNativeTextAuthorization(record.handoffId);
      if (!currentGrant || currentGrant.authorizationId !== record.authorizationId || !['active','exhausted'].includes(currentGrant.status)
        || currentGrant.revokedAt || currentGrant.expiresAt <= Date.now()) throw new Error('os-action-source-native-authorization-stale');
      const command = resolveOsActionExecutable(args.command);
      const proposal = store.createOsActionProposal({ sourceHandoffId: handoff.id, sourceAgentId: record.employeeId,
        sourceSessionId: record.sessionId, sourceRequestId: record.requestId, sourceAuthorizationId: record.authorizationId,
        intent: args.intent,
        scope: { tools: args.tools, terminalCommands: [command], directories: args.directories,
          domains: args.domains, sideEffects: args.sideEffects } });
      return { result: JSON.stringify({ proposalId: proposal.proposalId, status: proposal.status }) };
    },
  });

  const install = (agent, handoffId, requestId) => {
    if (!hasNativeToolScope(agent)) {
      throw new Error('os-action-proposal-native-tool-mode-required');
    }
    if (records.has(agent)) throw new Error('os-action-proposal-tools-already-installed');
    const handoff = store.getHandoff(handoffId);
    const grant = store.getNativeTextAuthorization(handoffId);
    if (!handoff || handoff.execution.status !== 'starting' || handoff.execution.requestId !== requestId
      || handoff.execution.sessionId !== agent.session?.id || agentRegistry.get(agent.session.id) !== agent
      || handoff.agentId !== handoff.snapshot.agent?.id || !grant || !['active','exhausted'].includes(grant.status)
      || grant.revokedAt || grant.expiresAt <= Date.now()) throw new Error('os-action-proposal-source-unavailable');
    const record = { agent, tools: agent.ctx.tools, handoffId, requestId, sessionId: agent.session.id,
      employeeId: handoff.agentId, authorizationId: grant.authorizationId, active: false, definition: null };
    record.definition = definitionFor(record);
    const dispose = record.tools.register(record.definition);
    if (typeof dispose !== 'function' || record.tools.get(TOOL_NAME, agent) !== record.definition) {
      dispose?.();
      throw new Error('os-action-proposal-tool-registration-mismatch');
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

  return Object.freeze({ install, allows, nativeTextAccess: true, toolName: TOOL_NAME });
}
