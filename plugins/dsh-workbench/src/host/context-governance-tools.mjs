import { runtimeCheckpointForRequest } from '../shared/runtime-checkpoint.mjs';
import { isNativeToolScope } from './native-tool-scope.mjs';

const SAVE_TOOL = 'workbench_save_task_checkpoint';
const HANDOFF_TOOL = 'workbench_task_handoff';
const SESSION_STATE_TOOL = 'workbench_session_state';
const SESSION_SWITCH_TOOL = 'workbench_request_session_switch';
const SESSION_SWITCH_STATUS_TOOL = 'workbench_session_switch_status';

const checkpointFields = {
  stage: { type: 'string', required: true },
  progress: { type: 'string', required: true },
  blockers: { type: 'array', items: { type: 'string' }, required: true },
  nextStep: { type: 'string', required: true },
  evidenceRefs: { type: 'array', items: { type: 'string' } },
};

const objectSchema = (properties) => ({
  type: 'object', properties, additionalProperties: false,
});

const checkpointOutput = objectSchema({
  stage: { type: 'string', required: true },
  progress: { type: 'string', required: true },
  blockers: { type: 'array', items: { type: 'string' }, required: true },
  nextStep: { type: 'string', required: true },
  evidenceRefs: { type: 'array', items: { type: 'string' }, required: true },
});

const sessionOutput = objectSchema({
  sessionId: { type: 'string', required: true },
  executionStatus: { type: 'string', required: true },
  runtimeStage: { type: 'string', required: true },
  progress: { type: 'string', required: true },
  blockers: { type: 'array', items: { type: 'string' }, required: true },
  nextStep: { type: 'string', required: true },
  evidenceRefs: { type: 'array', items: { type: 'string' }, required: true },
});

const output = (properties) => ({
  schema: objectSchema(properties),
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
});

export function createWorkbenchContextGovernanceTools({
  store, agentRegistry, contextGovernance, defineTool, hasNativeToolScope = isNativeToolScope, resolveAgentContext,
  sessionLifecycle = null,
  authorizeToolOperation = async () => true,
  isExecutionWatched = () => false,
} = {}) {
  if (!store?.getHandoff || !store?.listAgentSessionUsages || !store?.getEnabledAgentProfile
    || typeof agentRegistry?.get !== 'function' || typeof contextGovernance?.get !== 'function'
    || typeof contextGovernance?.saveCheckpointAsAgent !== 'function'
    || typeof contextGovernance?.prepareRotationAsAgent !== 'function'
    || typeof contextGovernance?.readResumePacket !== 'function'
    || typeof defineTool !== 'function' || typeof resolveAgentContext !== 'function'
    || (sessionLifecycle && (typeof sessionLifecycle.getState !== 'function' || typeof sessionLifecycle.requestSwitch !== 'function'))) {
    throw new Error('workbench-governance-tools-dependencies-invalid');
  }

  const records = new WeakMap();

  const currentHandoff = (record) => {
    if (agentRegistry.get(record.sessionId) !== record.agent
      || record.agent.id !== record.sessionId || record.agent.session?.id !== record.sessionId) {
      throw new Error('workbench-governance-tool-agent-stale');
    }
    const handoff = store.getHandoff(record.handoffId);
    const watched = isExecutionWatched(record.handoffId, record.requestId) === true;
    if (!handoff || (!['starting', 'running'].includes(handoff.execution.status)
      && !(handoff.execution.status === 'interrupted' && watched))
      || handoff.execution.sessionId !== record.sessionId || handoff.execution.requestId !== record.requestId
      || handoff.agentId !== record.employeeId || handoff.snapshot.agent?.id !== record.employeeId
      || !store.getEnabledAgentProfile(record.employeeId)) throw new Error('workbench-governance-tool-task-stale');
    const statuses = watched ? ['starting', 'running', 'interrupted'] : ['starting', 'running'];
    const usages = store.listAgentSessionUsages(undefined, { sessionId: record.sessionId, statuses })
      .filter((usage) => usage.sessionId === record.sessionId && statuses.includes(usage.status));
    if (usages.length !== 1 || usages[0].taskId !== record.handoffId || usages[0].requestId !== record.requestId
      || usages[0].employeeId !== record.employeeId) throw new Error('workbench-governance-tool-task-ambiguous');
    return handoff;
  };

  const allows = (exec) => {
    const record = exec?.agent && records.get(exec.agent);
    if (!record || !record.active || !Object.hasOwn(record.definitions, exec.name)) return false;
    try {
      currentHandoff(record);
      return exec.agent === record.agent
        && record.tools.get(exec.name, exec.agent) === record.definitions[exec.name];
    } catch { return false; }
  };

  const withTrustedAgent = (record, exec, action, operation) => {
    if (!allows(exec)) throw new Error('workbench-governance-tool-not-authorized');
    const run = async () => {
      const handoff = currentHandoff(record);
      const context = resolveAgentContext({ action, handoff });
      if (!context || context.handoffId !== record.handoffId || context.taskId !== record.handoffId
        || context.sessionId !== record.sessionId || context.actorId !== record.employeeId) {
        throw new Error('workbench-governance-tool-context-invalid');
      }
      if (await authorizeToolOperation({ toolName: exec.name, action, handoffId: handoff.id,
        employeeId: record.employeeId, sessionId: record.sessionId, requestId: record.requestId }) !== true) {
        throw new Error('workbench-governance-tool-operation-not-authorized');
      }
      return operation(handoff);
    };
    let initiator;
    try { initiator = agentRegistry.currentInitiator?.(); } catch {}
    if (initiator === record.agent) return run();
    if (typeof agentRegistry.withInitiator !== 'function') throw new Error('workbench-governance-tool-initiator-unavailable');
    return agentRegistry.withInitiator(record.agent, run);
  };

  const projectCheckpoint = (checkpoint) => ({
    stage: checkpoint?.stage ?? '',
    progress: checkpoint?.progress ?? '',
    blockers: checkpoint?.blockers ?? [],
    nextStep: checkpoint?.nextStep ?? '',
    evidenceRefs: checkpoint?.evidenceRefs ?? [],
  });

  const projectSession = (handoff, checkpoint) => {
    const runtime = runtimeCheckpointForRequest(checkpoint, handoff.execution);
    return {
      sessionId: handoff.execution.sessionId,
      executionStatus: handoff.execution.status,
      runtimeStage: runtime?.stage ?? '',
      progress: runtime?.progress ?? '',
      blockers: runtime?.blockers ?? [],
      nextStep: runtime?.nextStep ?? '',
      evidenceRefs: runtime?.evidenceRefs ?? [],
    };
  };

  const definitionsFor = (record) => ({
    [SAVE_TOOL]: defineTool({
      name: SAVE_TOOL,
      description: 'Save a version-checked checkpoint for the task currently assigned to this Agent.',
      parameters: {
        expectedVersion: { type: 'integer', required: true },
        ...checkpointFields,
      },
      output: output({
        saved: { type: 'boolean', required: true },
        version: { type: 'integer', required: true },
        archiveStatus: { type: 'string', required: true },
      }),
      async execute(args, exec) {
        return withTrustedAgent(record, exec, 'context-governance-checkpoint', (handoff) => {
          const saved = contextGovernance.saveCheckpointAsAgent({
            handoffId: handoff.id,
            expectedVersion: args.expectedVersion,
            stage: args.stage,
            progress: args.progress,
            blockers: args.blockers,
            nextStep: args.nextStep,
            ...(args.evidenceRefs === undefined ? {} : { evidenceRefs: args.evidenceRefs }),
            archiveDisposition: 'required',
          });
          return { saved: true, version: saved.version, archiveStatus: saved.archiveStatus };
        });
      },
    }),
    [HANDOFF_TOOL]: defineTool({
      name: HANDOFF_TOOL,
      description: 'Read, prepare, or read back a validated handoff packet for the task currently assigned to this Agent.',
      parameters: {
        operation: { type: 'string', required: true, enum: ['read', 'prepare', 'read-resume'] },
        expectedVersion: { type: 'integer' },
        packetVersion: { type: 'integer' },
        expectedStateVersion: { type: 'integer' },
      },
      output: output({
        operation: { type: 'string' },
        status: { type: 'string' },
        blockedReason: { type: 'string' },
        version: { type: 'integer' },
        packetVersion: { type: 'integer' },
        checkpointVersion: { type: 'integer' },
        summaryDigest: { type: 'string' },
        archiveReady: { type: 'boolean' },
        archiveStatus: { type: 'string' },
        checkpoint: checkpointOutput,
        sessionStatus: sessionOutput,
      }),
      async execute(args, exec) {
        const operation = args.operation;
        if (!['read', 'prepare', 'read-resume'].includes(operation)) throw new Error('workbench-handoff-operation-invalid');
        if (operation === 'read' && (args.expectedVersion !== undefined || args.packetVersion !== undefined || args.expectedStateVersion !== undefined)) throw new Error('workbench-handoff-read-arguments-invalid');
        if (operation === 'prepare' && (!Number.isInteger(args.expectedVersion) || args.packetVersion !== undefined || args.expectedStateVersion !== undefined)) throw new Error('workbench-handoff-prepare-arguments-invalid');
        if (operation === 'read-resume' && (!Number.isInteger(args.packetVersion) || !Number.isInteger(args.expectedStateVersion) || args.expectedVersion !== undefined)) throw new Error('workbench-handoff-resume-arguments-invalid');
        const action = operation === 'prepare' ? 'context-governance-rotation' : 'context-governance-checkpoint';
        return withTrustedAgent(record, exec, action, async (handoff) => {
          if (operation === 'read') {
            const checkpoint = contextGovernance.get(handoff.id);
            return {
              operation, status: 'read', blockedReason: '', version: checkpoint?.version ?? 0,
              checkpoint: projectCheckpoint(checkpoint), sessionStatus: projectSession(handoff, checkpoint),
              archiveStatus: checkpoint?.archiveStatus ?? 'pending',
            };
          }
          if (operation === 'prepare') {
            const packet = await contextGovernance.prepareRotationAsAgent(handoff.id, args.expectedVersion);
            currentHandoff(record);
            return {
              operation, status: packet.status, blockedReason: packet.blockedReason ?? '',
              packetVersion: packet.packetVersion, checkpointVersion: packet.checkpointVersion,
              summaryDigest: packet.summaryDigest,
            };
          }
          const packet = await contextGovernance.readResumePacket(handoff.id, args.packetVersion, args.expectedStateVersion);
          const after = currentHandoff(record);
          const ready = packet.status === 'ready';
          return {
            operation, status: packet.status, blockedReason: packet.blockedReason ?? '',
            packetVersion: packet.packetVersion, checkpointVersion: packet.checkpointVersion,
            summaryDigest: packet.summaryDigest,
            ...(ready ? {
              checkpoint: projectCheckpoint(packet.checkpoint),
              sessionStatus: projectSession(after, { runtimeSessions: packet.checkpoint.runtimeSessions }),
            } : {}),
          };
        });
      },
    }),
    ...(sessionLifecycle ? {
      [SESSION_STATE_TOOL]: defineTool({
        name: SESSION_STATE_TOOL,
        description: 'Read this assigned task’s durable DSH session history and current binding.',
        parameters: {},
        output: output({
          taskId: { type: 'string', required: true },
          sessions: { type: 'array', required: true, items: objectSchema({
            sessionId: { type: 'string', required: true }, stage: { type: 'string', required: true },
            isCurrent: { type: 'boolean', required: true }, bindingVersion: { type: 'integer' },
            lastUsedAt: { type: 'string', required: true }, terminalAt: { type: 'string' },
          }) },
          governanceEvents: { type: 'array', required: true, items: objectSchema({
            eventId: { type: 'string', required: true }, eventType: { type: 'string', required: true },
            eventSeq: { type: 'integer', required: true }, evidenceRef: { type: 'string', required: true },
            status: { type: 'string', required: true }, checkpointVersion: { type: 'integer' },
          }) },
        }),
        async execute(_args, exec) {
          return withTrustedAgent(record, exec, 'context-governance-checkpoint', (handoff) => ({
            taskId: handoff.id,
            sessions: sessionLifecycle.getState({ employeeId: record.employeeId, taskId: handoff.id }).map((item) => ({
              sessionId: item.sessionId, stage: item.stage, isCurrent: item.isCurrent,
              ...(item.bindingVersion === null ? {} : { bindingVersion: item.bindingVersion }),
              lastUsedAt: item.lastUsedAt, ...(item.terminalAt ? { terminalAt: item.terminalAt } : {}),
            })),
            governanceEvents: store.getAgentSessionGovernanceEvents({ employeeId: record.employeeId, taskId: handoff.id, status: 'all' })
              .filter((item) => item.sessionId === record.sessionId).map((item) => ({ eventId: item.eventId,
                eventType: item.eventType, eventSeq: item.eventSeq, evidenceRef: item.evidenceRef, status: item.status,
                ...(item.checkpointVersion === null ? {} : { checkpointVersion: item.checkpointVersion }) })),
          }));
        },
      }),
      [SESSION_SWITCH_TOOL]: defineTool({
        name: SESSION_SWITCH_TOOL,
        description: 'Request a governed DSH session rotation after this turn reaches a safe boundary.',
        parameters: {
          expectedBindingVersion: { type: 'integer', required: true },
          reason: { type: 'string', required: true },
        },
        output: output({
          intentId: { type: 'string', required: true }, status: { type: 'string', required: true },
          blockedReason: { type: 'string', required: true }, expectedBindingVersion: { type: 'integer', required: true },
        }),
        async execute(args, exec) {
          return withTrustedAgent(record, exec, 'context-governance-rotation', async (handoff) => {
            const intent = await sessionLifecycle.requestSwitch({
              employeeId: record.employeeId, taskId: handoff.id,
              expectedBindingVersion: args.expectedBindingVersion, reason: args.reason,
              actorSessionId: record.sessionId,
            });
            return { intentId: intent.intentId, status: intent.status,
              blockedReason: intent.blockedReason ?? '', expectedBindingVersion: intent.expectedBindingVersion };
          });
        },
      }),
      [SESSION_SWITCH_STATUS_TOOL]: defineTool({
        name: SESSION_SWITCH_STATUS_TOOL,
        description: 'Read the durable status of a session switch request for this assigned task.',
        parameters: { intentId: { type: 'string', required: true } },
        output: output({
          intentId: { type: 'string', required: true }, status: { type: 'string', required: true },
          blockedReason: { type: 'string', required: true }, expectedBindingVersion: { type: 'integer', required: true },
          targetSessionId: { type: 'string' },
        }),
        async execute(args, exec) {
          return withTrustedAgent(record, exec, 'context-governance-checkpoint', (handoff) => {
            const intent = sessionLifecycle.getSwitchRequest(args.intentId);
            if (!intent || intent.taskId !== handoff.id || intent.employeeId !== record.employeeId) {
              throw new Error('agent-session-switch-request-not-found');
            }
            return { intentId: intent.intentId, status: intent.status, blockedReason: intent.blockedReason ?? '',
              expectedBindingVersion: intent.expectedBindingVersion,
              ...(intent.targetSessionId ? { targetSessionId: intent.targetSessionId } : {}) };
          });
        },
      }),
    } : {}),
  });

  const install = (agent, handoffId, requestId) => {
    if (!hasNativeToolScope(agent)) throw new Error('workbench-governance-tools-native-mode-required');
    if (records.has(agent)) throw new Error('workbench-governance-tools-already-installed');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.execution.requestId !== requestId || handoff.execution.sessionId !== agent.session?.id
      || agentRegistry.get(agent.session.id) !== agent) throw new Error('workbench-governance-tool-task-unavailable');
    const record = {
      agent, tools: agent.ctx.tools, handoffId, requestId, sessionId: agent.session.id,
      employeeId: handoff.agentId, definitions: {}, active: false, disposers: [],
    };
    record.definitions = definitionsFor(record);
    try {
      for (const definition of Object.values(record.definitions)) {
        const dispose = record.tools.register(definition);
        if (typeof dispose !== 'function') throw new Error('workbench-governance-tool-disposer-unavailable');
        record.disposers.push(dispose);
        if (record.tools.get(definition.name, agent) !== definition) throw new Error('workbench-governance-tool-registration-mismatch');
      }
      record.active = true;
      records.set(agent, record);
    } catch (error) {
      for (const dispose of record.disposers.reverse()) dispose();
      throw error;
    }
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      record.active = false;
      records.delete(agent);
      for (const dispose of record.disposers.reverse()) dispose();
    };
  };

  return Object.freeze({ install, allows });
}
