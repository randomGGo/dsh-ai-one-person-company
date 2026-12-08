export class SessionLifecycle {
  constructor({ store, sessionController, agentRegistry, contextGovernance, authorizeHistoryRead = null,
    verifyResumePacketForTransition = null } = {}) {
    if (!store?.getHandoff || !store?.getAgentSessionState || !store?.requestAgentSessionSwitch
      || !sessionController?.create || !agentRegistry?.get
      || !contextGovernance?.get || !contextGovernance?.prepareRotationAsAgent || !contextGovernance?.readResumePacket) {
      throw new Error('session-lifecycle-dependencies-invalid');
    }
    this.store = store;
    this.sessionController = sessionController;
    this.agentRegistry = agentRegistry;
    this.contextGovernance = contextGovernance;
    this.authorizeHistoryRead = authorizeHistoryRead;
    this.verifyResumePacketForTransition = verifyResumePacketForTransition;
  }

  getState({ employeeId, taskId } = {}) {
    return this.store.getAgentSessionState({ employeeId, taskId });
  }

  getSwitchRequest(intentId) {
    return this.store.getAgentSessionSwitchRequest(intentId);
  }

  recordContextCompaction({ taskId, sessionId, requestId, eventSeq } = {}) {
    const event = this.store.recordAgentSessionGovernanceEvent({
      taskId, sessionId, requestId, eventType: 'compaction/start', eventSeq,
    });
    if (event.status !== 'required' || event.created !== true) return event;
    try {
      this.contextGovernance.recordRuntimeStatus(taskId, {
        stage: 'running', sessionId, requestId, progress: 'DSH reported context compaction; governed continuation is required.',
        blockers: ['context governance required before further business tools'],
        nextStep: `save a fresh checkpoint citing ${event.evidenceRef}, obtain archive assessment, then rotate the session`,
        evidenceRefs: [event.evidenceRef],
      });
    } catch {}
    const existing = this.store.getAgentSessionSwitchRequests({ taskId })
      .find((item) => item.fromSessionId === sessionId && ['requested', 'ready'].includes(item.status));
    if (existing) return event;
    const binding = this.store.getAgentSessionState({ taskId })
      .find((item) => item.employeeId === event.employeeId && item.isCurrent);
    if (!binding) throw new Error('agent-session-compaction-binding-missing');
    this.store.requestAgentSessionSwitch({ employeeId: event.employeeId, taskId,
      expectedBindingVersion: binding.bindingVersion, reason: `DSH context compaction event ${event.eventSeq}` });
    return event;
  }

  async requestSwitch({ employeeId, taskId, expectedBindingVersion, reason, actorSessionId } = {}) {
    const binding = this.store.getAgentSessionState({ employeeId, taskId })
      .find((item) => item.isCurrent);
    if (!binding || binding.bindingVersion !== expectedBindingVersion) throw new Error('agent-session-binding-conflict');
    if (binding.sessionId !== actorSessionId) throw new Error('agent-session-actor-session-mismatch');
    const agent = this.agentRegistry.get(actorSessionId);
    const handoff = this.store.getHandoff(taskId);
    if (!agent || agent.id !== actorSessionId || agent.session?.id !== actorSessionId
      || !handoff || handoff.agentId !== employeeId || handoff.execution.sessionId !== actorSessionId
      || !['starting', 'running'].includes(handoff.execution.status)) throw new Error('agent-session-task-binding-invalid');
    const pending = this.store.getAgentSessionSwitchRequests({ employeeId, taskId })
      .find((item) => item.fromSessionId === actorSessionId && ['requested', 'ready', 'blocked', 'draining'].includes(item.status));
    if (pending) return pending;
    return this.store.requestAgentSessionSwitch({ employeeId, taskId, expectedBindingVersion, reason });
  }

  retryBlockedSwitchAtSafeBoundary(intentId, { actorSessionId, expectedRequestId } = {}) {
    const intent = this.store.getAgentSessionSwitchRequest(intentId);
    const handoff = intent && this.store.getHandoff(intent.taskId);
    const agent = actorSessionId && this.agentRegistry.get(actorSessionId);
    const binding = intent && this.store.getAgentSessionState({ employeeId: intent.employeeId, taskId: intent.taskId })
      .find((item) => item.isCurrent);
    if (!intent || intent.status !== 'blocked' || intent.fromSessionId !== actorSessionId
      || intent.targetSessionId || intent.targetRequestId || !binding || binding.sessionId !== actorSessionId
      || binding.bindingVersion !== intent.expectedBindingVersion
      || !handoff || !['running', 'interrupted'].includes(handoff.execution.status)
      || handoff.execution.sessionId !== actorSessionId || handoff.execution.requestId !== expectedRequestId
      || !agent || agent.session?.id !== actorSessionId || this.agentRegistry.get(actorSessionId) !== agent) {
      return { ...intent, status: 'blocked', blockedReason: 'session-switch-retry-binding-invalid' };
    }
    return this.store.updateAgentSessionSwitchRequest(intentId, { status: 'requested', blockedReason: '' });
  }

  async prepareSwitchAtSafeBoundary(intentId, { actorSessionId, expectedRequestId } = {}) {
    const intent = this.store.getAgentSessionSwitchRequest(intentId);
    const handoff = intent && this.store.getHandoff(intent.taskId);
    const agent = actorSessionId && this.agentRegistry.get(actorSessionId);
    let blockedReason = null;
    if (!intent || intent.status !== 'requested') blockedReason = 'safe-boundary-intent-invalid';
    else if (intent.fromSessionId !== actorSessionId) blockedReason = 'safe-boundary-session-mismatch';
    else if (!handoff || !['running', 'interrupted'].includes(handoff.execution.status)) blockedReason = 'safe-boundary-task-not-terminal';
    else if (handoff.execution.sessionId !== actorSessionId || handoff.execution.requestId !== expectedRequestId) blockedReason = 'safe-boundary-request-mismatch';
    else if (!agent || agent.session?.id !== actorSessionId || this.agentRegistry.get(actorSessionId) !== agent) blockedReason = 'safe-boundary-agent-unavailable';
    else if (typeof this.agentRegistry.withInitiator !== 'function') blockedReason = 'safe-boundary-initiator-unavailable';
    if (blockedReason) return intent ? this.store.updateAgentSessionSwitchRequest(intentId, { status: 'blocked', blockedReason }) : null;
    const pressureEvents = this.store.getAgentSessionGovernanceEvents?.({ employeeId: intent.employeeId, taskId: intent.taskId, status: 'all' })
      ?.filter((event) => event.sessionId === actorSessionId) ?? [];
    if (pressureEvents.some((event) => event.status !== 'resolved')) {
      return this.store.updateAgentSessionSwitchRequest(intentId, { status: 'blocked', blockedReason: 'session-governance-assessment-pending' });
    }
    let packet;
    try {
      packet = await this.agentRegistry.withInitiator(agent, async () => {
        const checkpoint = this.contextGovernance.get(intent.taskId);
        if (!checkpoint) throw new Error('checkpoint-missing');
        const prepared = await this.contextGovernance.prepareRotationAsAgent(intent.taskId, checkpoint.version);
        if (prepared.status !== 'ready') throw new Error(prepared.blockedReason ?? 'resume-packet-not-ready');
        const readback = await this.contextGovernance.readResumePacket(intent.taskId, prepared.packetVersion, prepared.checkpointVersion);
        if (readback.status !== 'ready' || readback.executionBinding?.sessionId !== actorSessionId
          || readback.executionBinding?.requestId !== expectedRequestId
          || readback.executionBinding?.status !== handoff.execution.status) throw new Error(readback.blockedReason ?? 'resume-packet-binding-invalid');
        return readback;
      });
    } catch (error) {
      return this.store.updateAgentSessionSwitchRequest(intentId, { status: 'blocked', blockedReason: error?.message ?? 'resume-packet-not-ready' });
    }
    return this.store.updateAgentSessionSwitchRequest(intentId, { status: 'ready', resumePacket: packet });
  }

  async revalidateSwitchAtSafeBoundary(intentId, { actorSessionId, expectedRequestId, confirmParkedBoundary } = {}) {
    const intent = this.store.getAgentSessionSwitchRequest(intentId);
    const handoff = intent && this.store.getHandoff(intent.taskId);
    const agent = actorSessionId && this.agentRegistry.get(actorSessionId);
    const saved = intent?.resumePacket;
    if (!intent || intent.status !== 'ready' || intent.fromSessionId !== actorSessionId || !saved
      || !handoff || !['running', 'interrupted'].includes(handoff.execution.status) || handoff.execution.sessionId !== actorSessionId
      || handoff.execution.requestId !== expectedRequestId || !agent || agent.session?.id !== actorSessionId
      || typeof this.agentRegistry.withInitiator !== 'function') {
      return { status: 'blocked', reason: 'safe-boundary-binding-invalid' };
    }
    const park = this.store.getExecutionSlotPark?.(intent.taskId);
    const rebind = park?.status === 'parked' && saved.executionBinding?.status === 'running'
      && park.sessionId === actorSessionId && park.requestId === expectedRequestId
      && typeof this.contextGovernance.rebindParkedResumePacket === 'function';
    try {
      const current = await this.agentRegistry.withInitiator(agent, () => rebind
        ? this.contextGovernance.rebindParkedResumePacket(intent.taskId, saved.packetVersion, saved.checkpointVersion, saved.summaryDigest, park.version)
        : this.contextGovernance.readResumePacket(intent.taskId, saved.packetVersion, saved.checkpointVersion));
      if (current.status !== 'ready' || !rebind && current.summaryDigest !== saved.summaryDigest
        || !['running', 'interrupted'].includes(current.executionBinding?.status)
        || current.executionBinding?.sessionId !== actorSessionId
        || current.executionBinding?.requestId !== expectedRequestId) {
        throw new Error(current.blockedReason ?? 'resume-packet-changed');
      }
      if (rebind) {
        if (typeof confirmParkedBoundary !== 'function' || !await confirmParkedBoundary(park)
          || this.agentRegistry.get(actorSessionId) !== agent) return { status: 'blocked', reason: 'parked-session-binding-changed' };
        try {
          this.store.updateAgentSessionSwitchRequest(intentId, { status: 'ready', resumePacket: current, expectedResumeDigest: saved.summaryDigest });
        } catch {
          return { status: 'blocked', reason: 'session-switch-binding-changed' };
        }
      }
      return { status: 'ready', packet: current };
    } catch (error) {
      const reason = error?.message === 'context-governance-version-conflict' ? 'checkpoint-changed'
        : error?.message ?? 'resume-packet-revalidation-failed';
      if (!rebind) this.store.updateAgentSessionSwitchRequest(intentId, { status: 'blocked', blockedReason: reason });
      return { status: 'blocked', reason };
    }
  }

  async verifyResumePacketForPrompt(intentId) {
    const intent = this.store.getAgentSessionSwitchRequest(intentId);
    if (!intent || intent.status !== 'draining' || !intent.resumePacket) throw new Error('resume-transition-receipt-unavailable');
    const packet = intent.resumePacket;
    const verify = this.contextGovernance.verifyResumePacketForTransition ?? this.verifyResumePacketForTransition;
    if (typeof verify !== 'function') throw new Error('resume-transition-verification-unsupported');
    const verified = await verify.call(this.contextGovernance, intent.taskId, packet.packetVersion, packet.checkpointVersion);
    if (verified?.status !== 'ready' || verified.transitionVerified !== true
      || verified.summaryDigest !== packet.summaryDigest) throw new Error(verified?.blockedReason ?? 'resume-transition-receipt-invalid');
    return true;
  }

  async readGovernanceHistoryPage({ eventId, beforeSeq, limit = 30 } = {}) {
    if (typeof this.authorizeHistoryRead !== 'function' || typeof this.sessionController.page !== 'function') {
      throw new Error('session-governance-history-read-unsupported');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('session-governance-history-page-limit-invalid');
    const event = this.store.getAgentSessionGovernanceEvent(eventId);
    if (!event) throw new Error('session-governance-event-not-found');
    const before = beforeSeq ?? event.eventSeq + 1;
    if (!Number.isSafeInteger(before) || before < 1 || before > event.eventSeq + 1) throw new Error('session-governance-history-cursor-invalid');
    const managed = this.store.getAgentSessionState({ employeeId: event.employeeId, taskId: event.taskId })
      .some((item) => item.sessionId === event.sessionId);
    if (!managed) throw new Error('session-governance-history-session-unmanaged');
    const actor = this.agentRegistry.currentInitiator?.();
    const actorSessionId = actor?.session?.id;
    if (!actor || typeof actorSessionId !== 'string' || actor.id !== actorSessionId
      || this.agentRegistry.get(actorSessionId) !== actor) throw new Error('session-governance-history-actor-untrusted');
    const statuses = ['starting', 'running', 'interrupted'];
    const usages = this.store.listAgentSessionUsages(undefined, { sessionId: actorSessionId, statuses })
      .filter((usage) => usage.sessionId === actorSessionId && statuses.includes(usage.status));
    if (usages.length !== 1) throw new Error('session-governance-history-archive-assignment-invalid');
    const actorHandoff = this.store.getHandoff(usages[0].taskId);
    if (!actorHandoff || actorHandoff.agentId !== usages[0].employeeId
      || actorHandoff.execution.sessionId !== actorSessionId || actorHandoff.execution.requestId !== usages[0].requestId) {
      throw new Error('session-governance-history-archive-assignment-invalid');
    }
    const authorization = await this.authorizeHistoryRead({ event, actor, actorSessionId, actorHandoff });
    if (authorization?.role !== 'archive_governance' || typeof authorization.grantId !== 'string' || !authorization.grantId
      || authorization.contentReadAuthorized !== true
      || authorization.targetHandoffId !== event.handoffId || authorization.targetSessionId !== event.sessionId) {
      throw new Error('session-governance-history-content-read-not-authorized');
    }
    const pageInput = { address: { kind: 'session', sessionId: event.sessionId }, throughSeq: event.eventSeq, beforeSeq: before, maxMessages: limit };
    const page = await this.sessionController.page(pageInput);
    if (!page || !Array.isArray(page.records)) throw new Error('session-governance-history-page-invalid');
    const pageEvents = page.records.map((record) => record?.event).filter((item) => Number.isSafeInteger(item?.seq)
      && item.seq < before && item.seq <= event.eventSeq).sort((a, b) => a.seq - b.seq);
    if (pageEvents.length === 0) throw new Error('session-governance-history-page-empty');
    const events = new Map(pageEvents.map((item) => [item.seq, item]));
    let scanBeforeSeq = Math.min(...pageEvents.map((item) => item.seq));
    let hasMore = page.hasMore === true;
    const findTargetTurn = () => {
      let currentTurn = null;
      for (const item of [...events.values()].sort((a, b) => a.seq - b.seq)) {
        if (item.type === 'turn/start') currentTurn = item.data?.turn ?? null;
        else if (item.type === 'user/message' && item.data?.source?.kind === 'user'
          && item.data.source.rpcId === event.requestId && currentTurn !== null) return currentTurn;
        else if (item.type === 'turn/end' && item.data?.turn === currentTurn) currentTurn = null;
      }
      return null;
    };
    let taskTurn = findTargetTurn();
    while (taskTurn === null && hasMore) {
      const previous = await this.sessionController.page({ ...pageInput, beforeSeq: scanBeforeSeq });
      if (!previous || !Array.isArray(previous.records)) throw new Error('session-governance-history-page-invalid');
      const older = previous.records.map((record) => record?.event).filter((item) => Number.isSafeInteger(item?.seq)
        && item.seq < scanBeforeSeq && item.seq <= event.eventSeq);
      if (older.length === 0) throw new Error('session-governance-history-cursor-stalled');
      for (const item of older) events.set(item.seq, item);
      const next = Math.min(...older.map((item) => item.seq));
      if (next >= scanBeforeSeq) throw new Error('session-governance-history-cursor-stalled');
      scanBeforeSeq = next;
      hasMore = previous.hasMore === true;
      taskTurn = findTargetTurn();
    }
    if (taskTurn === null) throw new Error('session-governance-history-turn-start-unavailable');
    const records = pageEvents.filter((item) =>
      (item.type === 'turn/start' && item.data?.turn === taskTurn)
      || (item.type === 'user/message' && item.data?.source?.rpcId === event.requestId)
      || item.data?.turn === taskTurn);
    const nextBeforeSeq = page.hasMore === true ? Math.min(...pageEvents.map((item) => item.seq)) : null;
    const currentActor = this.agentRegistry.currentInitiator?.();
    const currentEvent = this.store.getAgentSessionGovernanceEvent(eventId);
    const currentUsages = this.store.listAgentSessionUsages(undefined, { sessionId: actorSessionId, statuses })
      .filter((usage) => usage.sessionId === actorSessionId && statuses.includes(usage.status));
    const currentHandoff = currentUsages.length === 1 ? this.store.getHandoff(currentUsages[0].taskId) : null;
    const assignmentUnchanged = currentUsages.length === 1 && currentUsages[0].taskId === actorHandoff.id
      && currentUsages[0].requestId === actorHandoff.execution.requestId
      && currentHandoff?.execution.sessionId === actorSessionId
      && currentHandoff.execution.requestId === currentUsages[0].requestId;
    const finalAuthorization = currentActor === actor && currentActor?.session?.id === actorSessionId
      && this.agentRegistry.get(actorSessionId) === actor && assignmentUnchanged && currentEvent?.handoffId === event.handoffId
      && currentEvent?.sessionId === event.sessionId && currentEvent?.requestId === event.requestId
      ? await this.authorizeHistoryRead({ event: currentEvent, actor, actorSessionId, actorHandoff: currentHandoff }) : null;
    if (finalAuthorization?.role !== 'archive_governance' || finalAuthorization.grantId !== authorization.grantId
      || finalAuthorization.contentReadAuthorized !== true || finalAuthorization.targetHandoffId !== event.handoffId
      || finalAuthorization.targetSessionId !== event.sessionId) throw new Error('session-governance-history-authorization-changed');
    return { eventId, handoffId: event.handoffId, sessionId: event.sessionId, requestId: event.requestId, grantId: authorization.grantId,
      throughSeq: event.eventSeq, records, hasMore: page.hasMore === true, nextBeforeSeq,
      turnStartIncluded: records.some((item) => item.type === 'turn/start' && item.data?.turn === taskTurn) };
  }
}
