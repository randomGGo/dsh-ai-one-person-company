import { DEFAULT_ARCHIVE_AGENT_ID } from '../shared/default-organization.mjs';
import { createHash } from 'node:crypto';
import { isNativeToolScope } from './native-tool-scope.mjs';

const TOOL_NAME = 'workbench_archive_governance';
const output = { schema: { type: 'object', properties: { result: { type: 'string', required: true } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: value.result }] };
const stable = (value) => Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
const inboxDigest = (payload) => createHash('sha256').update(JSON.stringify(stable({ taskId: payload.taskId,
  targetTaskId: payload.targetTaskId, projectName: payload.projectName, summary: payload.summary, evidenceRefs: payload.evidenceRefs })), 'utf8').digest('hex');

export function createArchiveGovernanceTools({ store, agentRegistry, defineTool, hasNativeToolScope = isNativeToolScope, archiveMaintenance, archiveInbox, contextGovernance,
  archiveMaintenanceDispatch = null, resolveCurrentAgentContext, runWithIdentity, authorizeToolOperation = null,
  isExecutionWatched = () => false } = {}) {
  if (!store?.getHandoff || !store?.listAgentSessionUsages || typeof agentRegistry?.get !== 'function'
    || typeof defineTool !== 'function' || typeof resolveCurrentAgentContext !== 'function'
    || typeof runWithIdentity !== 'function' || typeof archiveMaintenance?.createProposal !== 'function'
    || typeof archiveInbox?.receive !== 'function' || typeof contextGovernance?.scanSessionGovernanceQueue !== 'function') {
    throw new Error('archive-governance-tools-dependencies-invalid');
  }
  const records = new WeakMap();
  const currentHandoff = (record) => {
    if (agentRegistry.get(record.sessionId) !== record.agent || record.agent.session?.id !== record.sessionId) throw new Error('archive-governance-agent-stale');
    const handoff = store.getHandoff(record.handoffId);
    const watched = isExecutionWatched(record.handoffId, record.requestId) === true;
    if (!handoff || (!['starting', 'running'].includes(handoff.execution?.status) && !(handoff.execution?.status === 'interrupted' && watched))
      || handoff.execution.sessionId !== record.sessionId || handoff.execution.requestId !== record.requestId || handoff.agentId !== record.employeeId) {
      throw new Error('archive-governance-task-stale');
    }
    const statuses = watched ? ['starting', 'running', 'interrupted'] : ['starting', 'running'];
    const usages = store.listAgentSessionUsages(undefined, { sessionId: record.sessionId, statuses })
      .filter((usage) => usage.sessionId === record.sessionId && statuses.includes(usage.status));
    if (usages.length !== 1 || usages[0].taskId !== handoff.id || usages[0].requestId !== record.requestId || usages[0].employeeId !== record.employeeId) {
      throw new Error('archive-governance-task-binding-ambiguous');
    }
    return handoff;
  };
  const allows = (exec) => {
    const record = exec?.agent && records.get(exec.agent);
    if (!record || !record.active || exec.name !== TOOL_NAME) return false;
    try { currentHandoff(record); return exec.agent === record.agent && record.tools.get(exec.name, exec.agent) === record.definition; }
    catch { return false; }
  };
  const withTrustedAgent = (record, exec, action, operationName, operation) => {
    if (!allows(exec)) throw new Error('archive-governance-tool-not-authorized');
    const run = async () => {
      const handoff = currentHandoff(record);
      const context = resolveCurrentAgentContext({ action });
      if (!context || context.handoffId !== record.handoffId || context.taskId !== record.handoffId
        || context.sessionId !== record.sessionId || context.requestId !== record.requestId || context.actorId !== record.employeeId) {
        throw new Error('archive-governance-tool-context-invalid');
      }
      if (typeof authorizeToolOperation !== 'function' || await authorizeToolOperation({ toolName: TOOL_NAME, operation: operationName, action,
        handoffId: record.handoffId, taskId: record.handoffId, employeeId: record.employeeId,
        sessionId: record.sessionId, requestId: record.requestId, nativeTextAccess: true }) !== true) {
        throw new Error('archive-governance-tool-operation-not-authorized');
      }
      return runWithIdentity({ employeeId: record.employeeId, taskId: record.handoffId,
        projectName: handoff.snapshot?.card?.projectName ?? null,
        toolOperation: { toolName: TOOL_NAME, operation: operationName, handoffId: record.handoffId, nativeAuthorized: true } }, () => operation(handoff));
    };
    let initiator;
    try { initiator = agentRegistry.currentInitiator?.(); } catch {}
    if (initiator === record.agent) return run();
    if (typeof agentRegistry.withInitiator !== 'function') throw new Error('archive-governance-initiator-unavailable');
    return agentRegistry.withInitiator(record.agent, run);
  };
  const definitionFor = (record) => defineTool({
    name: TOOL_NAME,
    description: 'Use this task-bound tool to route archive evidence, inspect assigned session governance events, page authorized history, and record a guarded archive proposal. When drafting from an authorized workbench_task_memory read of the target, supply its receiptId as baselineReceiptId. It does not grant archive-content access by itself.',
    parameters: {
      operation: { type: 'string', required: true, enum: ['inbox-receive', 'inbox-list', 'inbox-get', 'inbox-claim', 'inbox-acknowledge', 'inbox-reconcile', 'scan-session-events', 'scan-maintenance-queue', 'list-maintenance-dispatch', 'acknowledge-maintenance-dispatch', 'list-routine-policies', 'read-assigned-source', 'read-session-history', 'assess-session-event', 'assess-maintenance-outcome', 'create-maintenance-proposal', 'read-review-packet', 'apply-routine-proposal'] },
      deliveryId: { type: 'string' }, dedupKey: { type: 'string' }, recipientAgentId: { type: 'string' }, recipientTaskId: { type: 'string' },
      payload: { type: 'object', properties: {
        kind: { type: 'string' }, taskId: { type: 'string' }, targetTaskId: { type: 'string' }, projectName: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        summary: { type: 'string' }, summaryDigest: { type: 'string' }, evidenceRefs: { type: 'array', items: { type: 'string' } },
      }, additionalProperties: false },
      claimId: { type: 'string' }, receipt: { type: 'object', properties: { deliveryId: { type: 'string' }, payloadDigest: { type: 'string' } }, additionalProperties: false },
      inboxStatus: { type: 'string', enum: ['pending', 'claimed', 'acknowledged', 'outcome_unknown', 'blocked'] },
      governanceStatus: { type: 'string', enum: ['required', 'resolved', 'blocked'] }, eventId: { type: 'string' }, cursor: { type: 'string' }, limit: { type: 'integer' },
      targetHandoffId: { type: 'string' }, expectedVersion: { type: 'integer' }, sourceDigest: { type: 'string' },
      disposition: { type: 'string', enum: ['no-content-change', 'maintenance-required'] }, note: { type: 'string' }, evidenceRefs: { type: 'array', items: { type: 'string' } },
      outcomeSourceKind: { type: 'string', enum: ['handoff', 'goal_workflow', 'handoff_runtime'] },
      assignedSourceKind: { type: 'string', enum: ['checkpoint', 'handoff', 'goal_workflow', 'handoff_runtime'] },
      sourceId: { type: 'string' }, sourceKind: { type: 'string', enum: ['handoff', 'goal_workflow', 'checkpoint'] }, checkpointVersion: { type: 'integer' },
      relativePath: { type: 'string' }, proposalText: { type: 'string' }, proposalId: { type: 'string' }, baselineReceiptId: { type: 'string' },
      assignmentId: { type: 'string' }, proposalDigest: { type: 'string' }, policyId: { type: 'string' }, attemptId: { type: 'string' },
    },
    output,
    async execute(args, exec) {
      const operation = args.operation;
      const action = operation === 'read-assigned-source' || operation === 'read-session-history' || operation === 'assess-session-event' || operation === 'assess-maintenance-outcome'
        ? 'context-governance-archive-assess' : 'context-governance-archive-tool';
      return withTrustedAgent(record, exec, action, operation, async (handoff) => {
        if (operation === 'inbox-receive') {
          const payload = { ...args.payload, taskId: handoff.id };
          payload.summaryDigest = inboxDigest(payload);
          return { result: JSON.stringify(archiveInbox.receive({
          deliveryId: args.deliveryId, dedupKey: args.dedupKey, recipientAgentId: args.recipientAgentId,
          recipientTaskId: args.recipientTaskId, payload,
        })) };
        }
        if (operation === 'inbox-list') return { result: JSON.stringify(archiveInbox.list({ status: args.inboxStatus ?? null })) };
        if (operation === 'inbox-get') return { result: JSON.stringify(archiveInbox.get(args.deliveryId)) };
        if (operation === 'inbox-claim') return { result: JSON.stringify(archiveInbox.claim(args.deliveryId)) };
        if (operation === 'inbox-acknowledge') return { result: JSON.stringify(archiveInbox.acknowledge({ deliveryId: args.deliveryId, claimId: args.claimId, ...(args.receipt ? { receipt: args.receipt } : {}) })) };
        if (operation === 'inbox-reconcile') return { result: JSON.stringify(archiveInbox.reconcile({ deliveryId: args.deliveryId, claimId: args.claimId, receipt: args.receipt })) };
        if (operation === 'scan-session-events') {
          if (record.employeeId !== DEFAULT_ARCHIVE_AGENT_ID) throw new Error('archive-governance-agent-required');
          const projectName = handoff.snapshot?.card?.projectName;
          if (store.getNativeTextAuthorization(handoff.id) && (typeof projectName !== 'string' || !projectName.trim())) {
            throw new Error('archive-governance-tool-operation-not-authorized');
          }
          return { result: JSON.stringify(contextGovernance.scanSessionGovernanceQueue({ status: args.governanceStatus ?? 'required',
            limit: args.limit ?? 100, ...(typeof projectName === 'string' && projectName.trim() ? { projectName } : {}) })) };
        }
        if (operation === 'scan-maintenance-queue') {
          if (record.employeeId !== DEFAULT_ARCHIVE_AGENT_ID) throw new Error('archive-governance-agent-required');
          const projectName = handoff.snapshot?.card?.projectName;
          if (store.getNativeTextAuthorization(handoff.id) && (typeof projectName !== 'string' || !projectName.trim())) {
            throw new Error('archive-governance-tool-operation-not-authorized');
          }
          return { result: JSON.stringify(contextGovernance.scanRequiredMaintenanceQueue({ limit: args.limit ?? 100,
            projectName: projectName ?? null })) };
        }
        if (operation === 'list-maintenance-dispatch') {
          if (record.employeeId !== DEFAULT_ARCHIVE_AGENT_ID || typeof archiveMaintenanceDispatch?.listForCurrentArchiveTask !== 'function') {
            throw new Error('archive-maintenance-dispatch-unavailable');
          }
          return { result: JSON.stringify(archiveMaintenanceDispatch.listForCurrentArchiveTask()) };
        }
        if (operation === 'acknowledge-maintenance-dispatch') {
          if (record.employeeId !== DEFAULT_ARCHIVE_AGENT_ID || typeof archiveMaintenanceDispatch?.acknowledgeForCurrentArchiveTask !== 'function') {
            throw new Error('archive-maintenance-dispatch-unavailable');
          }
          return { result: JSON.stringify(archiveMaintenanceDispatch.acknowledgeForCurrentArchiveTask({ assignmentId: args.assignmentId })) };
        }
        if (operation === 'read-assigned-source') {
          if (typeof contextGovernance.readAssignedMaintenanceSource !== 'function') throw new Error('archive-maintenance-source-reader-unavailable');
          return { result: JSON.stringify(await contextGovernance.readAssignedMaintenanceSource({ sourceKind: args.assignedSourceKind, sourceId: args.sourceId,
            sourceDigest: args.sourceDigest, ...(args.checkpointVersion === undefined ? {} : { checkpointVersion: args.checkpointVersion }) })) };
        }
        if (operation === 'read-session-history') return { result: JSON.stringify(await contextGovernance.readSessionGovernanceHistoryPage({ eventId: args.eventId, ...(args.cursor === undefined ? {} : { cursor: args.cursor }), ...(args.limit === undefined ? {} : { limit: args.limit }) })) };
        if (operation === 'assess-session-event') return { result: JSON.stringify(await contextGovernance.assessSessionGovernanceEventAsArchive({
          eventId: args.eventId, targetHandoffId: args.targetHandoffId, expectedVersion: args.expectedVersion, sourceDigest: args.sourceDigest,
          disposition: args.disposition, ...(args.note === undefined ? {} : { note: args.note }), evidenceRefs: args.evidenceRefs ?? [],
        })) };
        if (operation === 'assess-maintenance-outcome') return { result: JSON.stringify(await contextGovernance.assessMaintenanceOutcomeAsArchive({
          sourceKind: args.outcomeSourceKind, sourceId: args.sourceId, sourceDigest: args.sourceDigest,
          disposition: args.disposition, note: args.note, evidenceRefs: args.evidenceRefs ?? [],
        })) };
        if (operation === 'create-maintenance-proposal') {
          if (record.employeeId !== DEFAULT_ARCHIVE_AGENT_ID) throw new Error('archive-maintenance-agent-required');
          const assignmentList = archiveMaintenanceDispatch?.listForCurrentArchiveTask?.();
          if (archiveMaintenanceDispatch && (assignmentList?.ready !== true || !Array.isArray(assignmentList.items))) {
            throw new Error('archive-maintenance-dispatch-unavailable');
          }
          const assignment = assignmentList?.items?.find((item) => item.sourceId === args.sourceId);
          const checkpointVersion = args.checkpointVersion ?? assignment?.checkpointVersion ?? null;
          const sourceKind = args.sourceKind ?? (Number.isSafeInteger(checkpointVersion) ? 'checkpoint' : assignment?.sourceKind ?? null);
          if (assignment && (assignment.status !== 'acknowledged' || sourceKind !== assignment.sourceKind
            || (args.sourceDigest && assignment.sourceDigest !== args.sourceDigest)
            || checkpointVersion !== (assignment.checkpointVersion ?? null))) {
            throw new Error('archive-maintenance-dispatch-acknowledgement-required');
          }
          return { result: JSON.stringify(await archiveMaintenance.createProposal({
            sourceId: args.sourceId, ...(sourceKind ? { sourceKind } : {}),
            ...(checkpointVersion === null ? {} : { checkpointVersion }),
            ...(args.sourceDigest ? { sourceDigest: args.sourceDigest } : assignment ? { sourceDigest: assignment.sourceDigest } : {}), maintenanceHandoffId: handoff.id,
            relativePath: args.relativePath, proposalText: args.proposalText,
            ...(args.baselineReceiptId === undefined ? {} : { baselineReceiptId: args.baselineReceiptId }),
          })) };
        }
        if (operation === 'read-review-packet') {
          if (typeof archiveMaintenance.readIndependentReviewPacket !== 'function') throw new Error('archive-maintenance-review-packet-unavailable');
          return { result: JSON.stringify(await archiveMaintenance.readIndependentReviewPacket({ proposalId: args.proposalId })) };
        }
        if (operation === 'list-routine-policies') {
          if (record.employeeId !== DEFAULT_ARCHIVE_AGENT_ID || typeof archiveMaintenance.getSummary !== 'function'
            || typeof archiveMaintenance.listRoutineWriterPoliciesForProposal !== 'function') throw new Error('archive-routine-policy-unavailable');
          const proposal = archiveMaintenance.getSummary(args.proposalId);
          const assignment = archiveMaintenanceDispatch?.resolveAssignment?.({ archiveTaskId: handoff.id, targetHandoffId: proposal.sourceId });
          if (!assignment || assignment.queueStatus !== 'acknowledged' || assignment.sourceKind !== proposal.sourceKind
            || assignment.sourceDigest !== proposal.sourceDigest || (assignment.checkpointVersion ?? null) !== (proposal.checkpointVersion ?? null)) {
            throw new Error('archive-maintenance-dispatch-acknowledgement-required');
          }
          return { result: JSON.stringify(await archiveMaintenance.listRoutineWriterPoliciesForProposal({ proposalId: args.proposalId })) };
        }
        if (operation === 'apply-routine-proposal') {
          if (record.employeeId !== DEFAULT_ARCHIVE_AGENT_ID || typeof archiveMaintenance.getSummary !== 'function'
            || typeof archiveMaintenance.listRoutineWriterPoliciesForProposal !== 'function'
            || typeof archiveMaintenance.applyRoutineProposal !== 'function') throw new Error('archive-routine-apply-unavailable');
          const proposal = archiveMaintenance.getSummary(args.proposalId);
          const assignment = archiveMaintenanceDispatch?.resolveAssignment?.({ archiveTaskId: handoff.id, targetHandoffId: proposal.sourceId });
          if (!assignment || assignment.queueStatus !== 'acknowledged' || assignment.sourceKind !== proposal.sourceKind
            || assignment.sourceDigest !== proposal.sourceDigest || (assignment.checkpointVersion ?? null) !== (proposal.checkpointVersion ?? null)) {
            throw new Error('archive-maintenance-dispatch-acknowledgement-required');
          }
          const policies = await archiveMaintenance.listRoutineWriterPoliciesForProposal({ proposalId: args.proposalId });
          if (!policies.some((policy) => policy.policyId === args.policyId)) throw new Error('archive-routine-policy-unavailable');
          return { result: JSON.stringify(await archiveMaintenance.applyRoutineProposal({ id: args.proposalId,
            proposalDigest: args.proposalDigest, policyId: args.policyId, attemptId: args.attemptId })) };
        }
        throw new Error('archive-governance-operation-invalid');
      });
    },
  });
  const install = (agent, handoffId, requestId) => {
    if (!hasNativeToolScope(agent)) throw new Error('archive-governance-native-mode-required');
    if (records.has(agent)) throw new Error('archive-governance-tool-already-installed');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.execution.requestId !== requestId || handoff.execution.sessionId !== agent.session?.id || agentRegistry.get(agent.session.id) !== agent) {
      throw new Error('archive-governance-task-unavailable');
    }
    const record = { agent, handoffId, requestId, sessionId: agent.session.id, employeeId: handoff.agentId,
      tools: agent.ctx.tools, active: false, definition: null };
    record.definition = definitionFor(record);
    const dispose = record.tools.register(record.definition);
    if (typeof dispose !== 'function' || record.tools.get(record.definition.name, agent) !== record.definition) {
      dispose?.(); throw new Error('archive-governance-tool-registration-mismatch');
    }
    record.active = true; records.set(agent, record);
    let disposed = false;
    return () => { if (disposed) return; disposed = true; record.active = false; records.delete(agent); dispose(); };
  };
  return Object.freeze({ install, allows, nativeTextAccess: true });
}
