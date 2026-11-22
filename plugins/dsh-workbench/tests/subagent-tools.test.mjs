import { afterEach, expect, it } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchSubagentTools } from '../src/host/subagent-tools.mjs';
import { createWorkbenchSessionToolGuard } from '../src/host/session-tool-gate.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';

const stateDirs = [];
const stores = [];
const eventRecord = (event) => ({ type: 'event', event: { time: event.seq, ...event } });
afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const directory of stateDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function parentAgent(sessionId) {
  const definitions = new Map();
  const agent = { id: sessionId, session: { id: sessionId,
    requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'frozen-model', reasoningEffort: 'medium' } }) },
  ctx: { tools: {
    modeFor: () => 'native',
    register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
    get(name) { return definitions.get(name); },
  } } };
  return { agent, definitions };
}

async function createParentTask() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-subagent-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic task', projectName: 'Synthetic project', description: 'Bounded current task context' });
  const employee = await store.createAgent({ name: 'Synthetic employee', description: 'Complete the assigned work.' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Analyze the synthetic task', cardId: card.id, agentId: employee.id });
  store.queueHandoffExecution(handoff.id);
  store.claimNextQueuedExecution(randomUUID(), 'session-parent', handoff.id);
  const started = store.markHandoffRunning(handoff.id);
  store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, sessionId: 'session-parent',
    scopeDigest: 'a'.repeat(64), modelSelection: { source: 'dsh-default', selection: null } });
  return { stateDir, store, employee, handoff, requestId: started.execution.requestId };
}

async function createChildHarness({ idle = async () => {}, turnEvents = null, followup = null, authorizeDelegation = async ({ phase }) => ({
  authorized: true, authorizationId: 'synthetic-delegation-grant', phase,
}), duringCreate = async () => {}, monitorRejectOnAbort = false } = {}) {
  const { store, employee, handoff, requestId } = await createParentTask();
  const initiators = new AsyncLocalStorage();
  const { agent: parent, definitions } = parentAgent('session-parent');
  const agents = new Map([[parent.id, parent]]);
  let childOptions;
  let child;
  let disposed = false;
  let history = [];
  let followCalls = 0;
  const authorizationPhases = [];
  const authorizationInputs = [];
  const authorize = typeof authorizeDelegation === 'function' ? async (input) => {
    authorizationPhases.push(input.phase);
    authorizationInputs.push(input);
    return authorizeDelegation(input);
  } : null;
  const registry = {
    get: (id) => agents.get(id), currentInitiator: () => initiators.getStore(),
    isOwnedBy: (id, owner) => id !== owner.id && agents.has(id),
    async create(options) {
      childOptions = options;
      expect(store.isWorkbenchSession(options.sessionId)).toBe(true);
      expect(options.parentAgent).toBe(parent);
      const handleAgent = { id: options.sessionId, session: { id: options.sessionId,
        header: { id: options.sessionId, parentSession: parent.session.id } }, followup(message) {
          followup?.(message);
          this.pending = message;
          const rpcId = message.source.rpcId;
          history = turnEvents ?? [
            { type: 'turn/start', seq: 1, data: { turn: 1 } },
            { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId } } },
            { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({
              version: 1, summary: 'Synthetic findings from bounded analysis.', metrics: [],
            }) }] } } },
            { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
          ];
        },
      async whenIdle() { return idle(); }, async cancel() {} };
      handleAgent.ctx = { tools: { register() { throw new Error('child native tools must not be installed'); } } };
      child = handleAgent;
      agents.set(options.sessionId, handleAgent);
      await duringCreate({ store, employee, handoff, requestId, parent, child: handleAgent });
      return { agent: handleAgent, async dispose() { disposed = true; agents.delete(options.sessionId); } };
    },
  };
  const controller = {
    follow({ address }, signal) {
      followCalls += 1;
      if (followCalls === 1) return (async function* () {
        if (monitorRejectOnAbort) await new Promise((resolve, reject) => {
          if (signal?.aborted) reject(new Error('synthetic-monitor-abort'));
          else signal?.addEventListener('abort', () => reject(new Error('synthetic-monitor-abort')), { once: true });
        });
        await new Promise((resolve) => setImmediate(resolve));
        if (signal?.aborted) return;
        for (const event of history) yield eventRecord(event);
      })();
      return (async function* () {
        const cursor = history.at(-1)?.seq ?? -1;
        yield { type: 'snapshot', header: { version: 1, id: address.sessionId, createdAt: 0,
          parentSession: 'session-parent', isSeeded: false, origin: 'subagent', delegationDepth: 1 },
          cursor, records: history.map(eventRecord), hasMore: false, projections: { asOfSeq: cursor, values: {} } };
      })();
    },
    async page({ throughSeq }) {
      return { records: history.filter((event) => event.seq <= throughSeq).map(eventRecord), hasMore: false };
    },
  };
  const factory = createWorkbenchSubagentTools({ store, agentRegistry: registry, sessionController: controller,
    authorizeDelegation: authorize, defineTool: (definition) => definition,
    resolveCurrentAgentContext: () => ({ actorId: employee.id, role: 'executor', taskId: handoff.id,
      handoffId: handoff.id, sessionId: parent.session.id, requestId }),
  });
  const disposeTools = factory.install(parent, handoff.id, requestId);
  return { store, employee, handoff, requestId, parent, definitions, agents, factory, controller,
    disposeTools, initiators, get childOptions() { return childOptions; }, get child() { return child; },
    get disposed() { return disposed; }, get followCalls() { return followCalls; }, authorizationPhases, authorizationInputs };
}

it('creates a child under the exact parent with frozen model, task scope, shared-session classification and no tools', async () => {
  const harness = await createChildHarness();
  const { store, employee, handoff, requestId, parent, definitions, factory, disposeTools, initiators } = harness;
  const tool = definitions.get('workbench_delegate_temporary_subagent');
  expect(tool.parameters.goal).toMatchObject({ required: true, type: 'string' });
  expect(tool.output.schema.additionalProperties).toBe(false);
  let result;
  await initiators.run(parent, async () => {
    expect(factory.allows({ agent: parent, name: tool.name })).toBe(true);
    expect(factory.allows({ agent: parent, name: 'workbench_other_tool' })).toBe(false);
    result = await tool.execute({ goal: 'Check this bounded task', neededContext: 'Only synthetic evidence', employeeId: 'attacker', taskId: 'other-task' },
      { agent: parent, name: tool.name });
  });
  expect(result).toMatchObject({ status: 'completed', childSessionId: harness.childOptions.sessionId, resultSummary: 'Synthetic findings from bounded analysis.' });
  expect(harness.authorizationPhases).toEqual(['reserve', 'validate']);
  expect(harness.authorizationInputs.map((input) => input.modelSelection.effectiveRoute)).toEqual([
    { provider: 'synthetic-provider', model: 'frozen-model', reasoningEffort: 'medium' },
    { provider: 'synthetic-provider', model: 'frozen-model', reasoningEffort: 'medium' },
  ]);
  expect(harness.childOptions.agentOptions).toEqual({ provider: 'synthetic-provider', model: 'frozen-model', reasoningEffort: 'medium' });
  expect(store.isWorkbenchSession(harness.childOptions.sessionId)).toBe(true);
  expect(createWorkbenchSessionToolGuard(store)({ agent: harness.child }))
    .toBe('workbench-session-tool-execution-disabled');
  expect(store.getAgentSubagentRuns({ taskId: handoff.id })).toMatchObject([{
    employeeId: employee.id, taskId: handoff.id, parentSessionId: parent.session.id, parentRequestId: requestId,
    childSessionId: harness.childOptions.sessionId, status: 'completed', resultSummary: result.resultSummary,
    authorizationId: 'synthetic-delegation-grant',
  }]);
  expect(harness.disposed).toBe(true);
  expect(harness.agents.has(harness.childOptions.sessionId)).toBe(false);
  disposeTools();
});

it('blocks delegation while parent governance is required and leaves foreign caller task ids unused', async () => {
  const { store, employee, handoff, requestId } = await createParentTask();
  createContextGovernanceService({ store });
  store.recordAgentSessionGovernanceEvent({ taskId: handoff.id, sessionId: 'session-parent', requestId,
    eventType: 'compaction/start', eventSeq: 20 });
  const initiators = new AsyncLocalStorage();
  const { agent: parent, definitions } = parentAgent('session-parent');
  const agents = new Map([[parent.id, parent]]);
  const registry = { get: (id) => agents.get(id), currentInitiator: () => initiators.getStore(),
    isOwnedBy: () => false, async create() { throw new Error('must not create child'); } };
  const factory = createWorkbenchSubagentTools({ store, agentRegistry: registry,
    sessionController: { async *follow() {}, async page() { return { records: [], hasMore: false }; } }, defineTool: (definition) => definition,
    resolveCurrentAgentContext: () => ({ actorId: employee.id, role: 'executor', taskId: handoff.id,
      handoffId: handoff.id, sessionId: parent.session.id, requestId }) });
  const disposeTools = factory.install(parent, handoff.id, requestId);
  const tool = definitions.get('workbench_delegate_temporary_subagent');
  await initiators.run(parent, async () => {
    await expect(tool.execute({ goal: 'attempt during governance', employeeId: 'foreign-employee', taskId: 'foreign-task' },
      { agent: parent, name: tool.name })).rejects.toThrow('workbench-subagent-governance-pending');
  });
  expect(store.getAgentSubagentRuns({ taskId: handoff.id })).toEqual([]);
  disposeTools();
});

it('does not create or call a child without a trusted delegation grant', async () => {
  const harness = await createChildHarness({ authorizeDelegation: null });
  const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
  let result;
  await harness.initiators.run(harness.parent, async () => {
    result = await tool.execute({ goal: 'unfunded child call' }, { agent: harness.parent, name: tool.name });
  });
  expect(result).toMatchObject({ status: 'blocked', blockedReason: 'delegation-authorization-unavailable', childSessionId: '' });
  expect(harness.authorizationPhases).toEqual([]);
  expect(harness.childOptions).toBeUndefined();
  expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })).toEqual([]);
  harness.disposeTools();
});

it('rechecks task binding and grant after child creation before sending a prompt', async () => {
  const harness = await createChildHarness({ duringCreate: ({ store, handoff, requestId }) => {
    createContextGovernanceService({ store });
    store.recordAgentSessionGovernanceEvent({ taskId: handoff.id, sessionId: 'session-parent', requestId,
      eventType: 'compaction/start', eventSeq: 21 });
  } });
  const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
  let result;
  await harness.initiators.run(harness.parent, async () => {
    result = await tool.execute({ goal: 'do not send stale child prompt' }, { agent: harness.parent, name: tool.name });
  });
  expect(result.status).toBe('failed');
  expect(harness.child.pending).toBeUndefined();
  expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0]).toMatchObject({ status: 'failed' });
  expect(harness.disposed).toBe(true);
  harness.disposeTools();
});

it('records authorization failure before followup as failed without sending', async () => {
  let followupCalls = 0;
  const harness = await createChildHarness({ authorizeDelegation: async ({ phase }) => {
    if (phase === 'validate') throw new Error('synthetic-authorization-failure');
    return { authorized: true, authorizationId: 'synthetic-delegation-grant' };
  }, followup: () => { followupCalls += 1; } });
  const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
  let result;
  await harness.initiators.run(harness.parent, async () => {
    result = await tool.execute({ goal: 'do not send without final authorization' }, { agent: harness.parent, name: tool.name });
  });
  expect(result.status).toBe('failed');
  expect(followupCalls).toBe(0);
  expect(harness.child.pending).toBeUndefined();
  expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0]).toMatchObject({ status: 'failed' });
  harness.disposeTools();
});

it('uses whenIdle then a bounded history page when the live monitor misses turn start and end', async () => {
  const history = [
    { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: '{"version":1,"summary":"late page","metrics":[]}' }] } } },
  ];
  const harness = await createChildHarness({ turnEvents: history });
  const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
  let result;
  await harness.initiators.run(harness.parent, async () => {
    result = await tool.execute({ goal: 'missing terminal' }, { agent: harness.parent, name: tool.name });
  });
  expect(result).toMatchObject({ status: 'blocked', blockedReason: 'child-turn-terminal-unverified' });
  expect(harness.followCalls).toBe(2);
  expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0]).toMatchObject({ status: 'unknown' });
  expect(harness.disposed).toBe(true);
  harness.disposeTools();
});

it('settles and observes monitor rejection when child idle fails or parent cancels', async () => {
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  const abort = new AbortController();
  const harness = await createChildHarness({ monitorRejectOnAbort: true, idle: async () => {
    abort.abort();
    throw new Error('synthetic-idle-failure');
  } });
  const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
  let result;
  try {
    await harness.initiators.run(harness.parent, async () => {
      result = await tool.execute({ goal: 'cancel child safely' }, { agent: harness.parent, name: tool.name, signal: abort.signal });
    });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onUnhandled);
    harness.disposeTools();
  }
  expect(result).toMatchObject({ status: 'blocked', blockedReason: 'parent-canceled' });
  expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0]).toMatchObject({
    status: 'canceled', terminalReason: 'parent-canceled',
  });
  expect(unhandled).toEqual([]);
  expect(harness.disposed).toBe(true);
});

it('marks an idle failure after followup as unknown and blocks without retrying', async () => {
  let followupCalls = 0;
  let idleCalls = 0;
  const harness = await createChildHarness({ followup: () => { followupCalls += 1; }, idle: async () => {
    if (++idleCalls === 1) throw new Error('synthetic-idle-failure');
  } });
  const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
  let result;
  await harness.initiators.run(harness.parent, async () => {
    result = await tool.execute({ goal: 'do not resend uncertain child prompt' }, { agent: harness.parent, name: tool.name });
  });
  expect(result).toMatchObject({ status: 'blocked', blockedReason: 'child-idle-outcome-unknown' });
  expect(followupCalls).toBe(1);
  expect(harness.authorizationPhases).toEqual(['reserve', 'validate']);
  expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0]).toMatchObject({
    status: 'unknown', terminalReason: 'child-idle-outcome-unknown',
  });
  const originalRun = harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0];
  let retry;
  await harness.initiators.run(harness.parent, async () => {
    retry = await tool.execute({ goal: 'do not resend uncertain child prompt' }, { agent: harness.parent, name: tool.name });
  });
  expect(retry).toMatchObject({ status: 'blocked', blockedReason: 'matching-subagent-outcome-unresolved',
    delegationId: originalRun.delegationId, childSessionId: originalRun.childSessionId });
  expect(harness.authorizationPhases).toEqual(['reserve', 'validate']);
  expect(followupCalls).toBe(1);
  let distinct;
  await harness.initiators.run(harness.parent, async () => {
    distinct = await tool.execute({ goal: 'a distinct bounded subtask' }, { agent: harness.parent, name: tool.name });
  });
  expect(distinct.status).toBe('completed');
  expect(followupCalls).toBe(2);
  expect(harness.disposed).toBe(true);
  harness.disposeTools();
});

it('marks a synchronous followup throw as unknown without retrying', async () => {
  let followupCalls = 0;
  const harness = await createChildHarness({ followup: () => {
    followupCalls += 1;
    throw new Error('synthetic-followup-failure');
  } });
  const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
  let result;
  await harness.initiators.run(harness.parent, async () => {
    result = await tool.execute({ goal: 'bounded task with uncertain send' }, { agent: harness.parent, name: tool.name });
  });
  expect(result).toMatchObject({ status: 'blocked', blockedReason: 'child-followup-call-outcome-unknown' });
  expect(followupCalls).toBe(1);
  expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0]).toMatchObject({ status: 'unknown' });
  harness.disposeTools();
});

it('blocks and prevents same-goal resend when persisting unknown fails', async () => {
  let followupCalls = 0;
  const harness = await createChildHarness({ followup: () => { followupCalls += 1; }, idle: async () => {
    throw new Error('synthetic-idle-failure');
  } });
  const originalUpdate = harness.store.updateAgentSubagentRun.bind(harness.store);
  harness.store.updateAgentSubagentRun = (input) => {
    if (input.status === 'unknown') throw new Error('synthetic-unknown-write-failure');
    return originalUpdate(input);
  };
  const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
  const goal = 'idle failure with unknown persistence failure';
  let result;
  await harness.initiators.run(harness.parent, async () => {
    result = await tool.execute({ goal }, { agent: harness.parent, name: tool.name });
  });
  expect(result).toMatchObject({ status: 'blocked', blockedReason: 'child-idle-outcome-unknown' });
  expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0].status).toBe('running');
  let retry;
  await harness.initiators.run(harness.parent, async () => {
    retry = await tool.execute({ goal }, { agent: harness.parent, name: tool.name });
  });
  expect(retry.status).toBe('blocked');
  expect(harness.authorizationPhases).toEqual(['reserve', 'validate']);
  expect(followupCalls).toBe(1);
  harness.disposeTools();
});

it('rejects a second unresolved run with the same task and goal scope', async () => {
  const harness = await createChildHarness();
  const run = harness.store.startAgentSubagentRun({ delegationId: randomUUID(), employeeId: harness.employee.id,
    taskId: harness.handoff.id, parentSessionId: harness.parent.session.id, parentRequestId: harness.requestId,
    childSessionId: `session-${randomUUID()}`, goalDigest: 'b'.repeat(64), scopeDigest: 'c'.repeat(64),
    authorizationId: 'synthetic-delegation-grant', modelSelection: { source: 'dsh-default', selection: null },
  });
  const duplicate = () => harness.store.startAgentSubagentRun({ delegationId: randomUUID(), employeeId: run.employeeId,
    taskId: run.taskId, parentSessionId: run.parentSessionId, parentRequestId: run.parentRequestId,
    childSessionId: `session-${randomUUID()}`, goalDigest: run.goalDigest, scopeDigest: run.scopeDigest,
    authorizationId: run.authorizationId, modelSelection: run.modelSelection,
  });
  expect(duplicate).toThrow('agent-subagent-outcome-unresolved');
  harness.store.updateAgentSubagentRun({ delegationId: run.delegationId, status: 'running' });
  expect(duplicate).toThrow('agent-subagent-outcome-unresolved');
  harness.disposeTools();
});
