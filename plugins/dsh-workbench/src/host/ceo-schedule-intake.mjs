import { randomUUID } from 'node:crypto';
import { isNativeToolScope } from './native-tool-scope.mjs';

const TOOL_NAME = 'workbench_receive_ceo_tick';
const output = { schema: { type: 'object', properties: { result: { type: 'string', required: true } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: value.result }] };

export function createCeoScheduleIntake({ store, sessionController, agentRegistry, defineTool, hasNativeToolScope = isNativeToolScope, cwd, ceoScheduleAdapter } = {}) {
  if (!store?.db || typeof sessionController?.create !== 'function' || typeof agentRegistry?.get !== 'function'
    || typeof defineTool !== 'function' || typeof cwd !== 'string' || !ceoScheduleAdapter) {
    throw new Error('ceo-schedule-intake-dependencies-invalid');
  }
  let active = null;

  const boundSessionId = () => store.db.prepare('SELECT intake_session_id AS sessionId FROM workbench_ceo_schedule_binding WHERE slot=1').get()?.sessionId ?? null;

  const register = (sessionId) => {
    const agent = agentRegistry.get(sessionId);
    if (!agent || agent.id !== sessionId || agent.session?.id !== sessionId || !hasNativeToolScope(agent)) return { status: 'blocked', reason: 'schedule-intake-native-agent-unavailable' };
    if (active?.sessionId === sessionId && active.agent === agent && active.active) return { status: 'ready', sessionId };
    if (active) active.dispose();
    const record = { sessionId, agent, active: false, definition: null, pendingWaits: new Set(), dispose: () => {} };
    record.definition = defineTool({
      name: TOOL_NAME,
      description: 'Receive the latest verified DSH schedule delivery for this dedicated intake session and persist one pending CEO patrol task. It does not perform the patrol or start that task.',
      parameters: {}, output,
      async execute(_args, exec) {
        if (!allows(exec)) throw new Error('ceo-schedule-intake-tool-not-authorized');
        return { result: JSON.stringify(await ceoScheduleAdapter.acceptLatestScheduledDelivery(sessionId)) };
      },
    });
    const disposeTool = agent.ctx.tools.register(record.definition);
    if (typeof disposeTool !== 'function' || agent.ctx.tools.get(TOOL_NAME, agent) !== record.definition) {
      disposeTool?.(); return { status: 'blocked', reason: 'schedule-intake-tool-registration-invalid' };
    }
    const disposePreStep = agent.ctx.on?.('agent/pre-step', async ({ agent: currentAgent, messages, signal }, next) => {
      if (currentAgent !== agent || !Array.isArray(messages) || messages.length !== 1
        || messages[0]?.source?.kind !== 'schedule') return next();
      const messageId = messages[0]?.id;
      if (typeof messageId !== 'string' || !messageId.trim()) {
        ceoScheduleAdapter.recordIntakeDenied?.({ sessionId, reason: 'schedule-message-id-invalid' });
        return { kind: 'reject' };
      }
      const scheduleChanges = observeScheduleChanges(agent.ctx, signal);
      record.pendingWaits.add(scheduleChanges.cancel);
      try {
        while (true) {
          if (!scheduleChanges.active || signal?.aborted || !record.active || active !== record || agentRegistry.get(sessionId) !== agent) {
            ceoScheduleAdapter.recordIntakeDenied?.({ sessionId, messageId,
              reason: signal?.aborted ? 'schedule-intake-turn-aborted' : 'schedule-intake-unloaded' });
            return { kind: 'reject' };
          }
          const revision = scheduleChanges.revision;
          const operation = Promise.resolve().then(() => ceoScheduleAdapter.acceptScheduledMessage(sessionId, messageId, { signal,
            isActive: () => scheduleChanges.active && record.active && active === record && agentRegistry.get(sessionId) === agent }))
            .then((value) => ({ kind: 'result', value }), (error) => ({ kind: 'error', error }));
          const outcome = await Promise.race([operation, scheduleChanges.closed.then((reason) => ({ kind: 'closed', reason }))]);
          if (outcome.kind === 'closed') {
            ceoScheduleAdapter.recordIntakeDenied?.({ sessionId, messageId, reason: outcome.reason });
            return { kind: 'reject' };
          }
          if (outcome.kind === 'error') throw outcome.error;
          const accepted = outcome.value;
          if (signal?.aborted || !record.active || active !== record || agentRegistry.get(sessionId) !== agent) {
            ceoScheduleAdapter.recordIntakeDenied?.({ sessionId, messageId,
              reason: signal?.aborted ? 'schedule-intake-turn-aborted' : 'schedule-intake-unloaded' });
            return { kind: 'reject' };
          }
          if (accepted.status !== 'uncommitted') break;
          const waitResult = await scheduleChanges.waitForChange(revision);
          if (waitResult !== 'committed') {
            ceoScheduleAdapter.recordIntakeDenied?.({ sessionId, messageId, reason: waitResult });
            return { kind: 'reject' };
          }
        }
        return { kind: 'reject' };
      } finally { record.pendingWaits.delete(scheduleChanges.cancel); scheduleChanges.cancel(); }
    }, { prepend: true });
    if (typeof disposePreStep !== 'function') {
      disposeTool(); return { status: 'blocked', reason: 'schedule-intake-pre-step-hook-invalid' };
    }
    record.dispose = () => {
      for (const cancel of [...record.pendingWaits]) cancel();
      record.pendingWaits.clear();
      disposePreStep(); disposeTool();
    };
    record.active = true;
    active = record;
    return { status: 'ready', sessionId };
  };

  function allows(exec) {
    const sessionId = exec?.agent?.session?.id;
    if (typeof sessionId === 'string' && exec.agent.id === sessionId && agentRegistry.get(sessionId) === exec.agent
      && boundSessionId() === sessionId && (!active?.active || active.agent !== exec.agent)) register(sessionId);
    const record = active;
    if (!record?.active || exec?.agent !== record.agent || exec?.name !== TOOL_NAME
      || record.agent.id !== record.sessionId || record.agent.session?.id !== record.sessionId
      || agentRegistry.get(record.sessionId) !== record.agent
      || record.agent.ctx?.tools?.get(TOOL_NAME, record.agent) !== record.definition) return false;
    try { return agentRegistry.currentInitiator?.() === record.agent; } catch { return false; }
  }

  async function prepare() {
    const current = store.db.prepare('SELECT intake_session_id AS sessionId FROM workbench_ceo_schedule_binding WHERE slot=1').get()?.sessionId;
    if (current) return register(current);
    const sessionId = `ceo-intake-${randomUUID()}`;
    const created = await sessionController.create({ cwd, sessionId });
    if (created?.sessionId !== sessionId) return { status: 'blocked', reason: 'schedule-intake-session-create-mismatch' };
    const result = register(sessionId);
    if (result.status !== 'ready') return result;
    store.db.prepare('UPDATE workbench_ceo_schedule_binding SET intake_session_id=?,updated_at=? WHERE slot=1')
      .run(sessionId, new Date().toISOString());
    return result;
  }

  function restore() {
    const sessionId = boundSessionId();
    return sessionId ? register(sessionId) : { status: 'inactive', reason: 'schedule-intake-session-not-prepared' };
  }

  function isManagedAgent(agent, sessionId) {
    if (typeof sessionId !== 'string' || boundSessionId() !== sessionId
      || agent?.id !== sessionId || agent?.session?.id !== sessionId || agentRegistry.get(sessionId) !== agent) return false;
    if (!active?.active || active.agent !== agent || active.sessionId !== sessionId) register(sessionId);
    return true;
  }

  function getState() {
    const sessionId = boundSessionId();
    if (sessionId && agentRegistry.get(sessionId)) register(sessionId);
    return { prepared: Boolean(sessionId), registered: Boolean(active?.active && active.sessionId === sessionId
      && agentRegistry.get(sessionId) === active.agent), sessionId };
  }

  function dispose() {
    if (!active) return;
    active.active = false;
    active.dispose();
    active = null;
  }

  return Object.freeze({ prepare, restore, getState, allows, isManagedAgent, dispose });
}

function observeScheduleChanges(ctx, signal) {
  let active = true;
  let revision = 0;
  let dispose = () => {};
  let timeout = null;
  let closedReason = null;
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const waiters = new Set();
  const finish = (reason) => {
    if (!active) return;
    active = false;
    closedReason = reason;
    resolveClosed(reason);
    dispose();
    if (timeout !== null) clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
    for (const resolve of waiters) resolve(reason);
    waiters.clear();
  };
  const onAbort = () => finish('schedule-intake-turn-aborted');
  if (signal?.aborted) finish('schedule-intake-turn-aborted');
  else if (typeof ctx?.on !== 'function') finish('schedule-change-hook-unavailable');
  else {
    dispose = ctx.on('schedule/changed', () => {
      revision += 1;
      for (const resolve of waiters) resolve('committed');
      waiters.clear();
    });
    if (typeof dispose !== 'function') finish('schedule-change-hook-unavailable');
    else {
      signal?.addEventListener('abort', onAbort, { once: true });
      timeout = setTimeout(() => finish('schedule-change-timeout'), 5000);
      if (signal?.aborted) finish('schedule-intake-turn-aborted');
    }
  }
  return { get active() { return active; }, get revision() { return revision; },
    closed,
    waitForChange(after) {
      if (revision > after) return Promise.resolve('committed');
      if (!active) return Promise.resolve(closedReason ?? 'schedule-intake-unloaded');
      return new Promise((resolve) => waiters.add(resolve));
    },
    cancel() { finish('cancelled'); } };
}
