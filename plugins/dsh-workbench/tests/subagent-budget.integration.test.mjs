import { afterEach, describe, expect, it } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createTaskDelegationBudgetService } from '../src/host/task-delegation-budget.mjs';
import { createWorkbenchSubagentTools } from '../src/host/subagent-tools.mjs';

const stateDirs = [];
const stores = [];
const eventRecord = (event) => ({ type: 'event', event: { time: event.seq, ...event } });

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const directory of stateDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function fixture({ source = 'dsh-default', initialRoute, changeRouteAfterCreate = false, afterAuthorize = async () => {} } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-subagent-budget-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic task', projectName: 'Synthetic project', description: 'Bounded current task context' });
  const employee = await store.createAgent({ name: 'Synthetic employee', description: 'Complete the assigned work.' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Analyze the synthetic task', cardId: card.id, agentId: employee.id });
  store.queueHandoffExecution(handoff.id);
  const claim = store.claimNextQueuedExecution(randomUUID(), 'session-parent', handoff.id);
  let route = initialRoute ?? { provider: 'synthetic-provider', model: 'default-route', reasoningEffort: 'medium' };
  const modelSelection = source === 'agent' ? { source, selection: { ...route } } : { source, selection: null };
  store.setHandoffExecutionModelSelection(handoff.id, claim.execution.requestId, 'session-parent', modelSelection);
  const started = store.markHandoffRunning(handoff.id);
  store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, sessionId: 'session-parent',
    scopeDigest: 'a'.repeat(64), modelSelection });

  const initiators = new AsyncLocalStorage();
  const definitions = new Map();
  const parent = { id: 'session-parent', session: { id: 'session-parent', header: { id: 'session-parent' },
    requestHeader: () => ({ config: { ...route } }) },
  ctx: { tools: {
    modeFor: () => 'native',
    register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
    get(name) { return definitions.get(name); },
  } } };
  const agents = new Map([[parent.id, parent]]);
  let history = [];
  let followCalls = 0;
  let child;
  let childOptions;
  let createCalls = 0;
  let childFollowupCalls = 0;
  let disposed = false;
  const registry = {
    get: (id) => agents.get(id), currentInitiator: () => initiators.getStore(),
    isOwnedBy: (id, owner) => id !== owner.id && agents.has(id),
    async create(options) {
      createCalls += 1;
      childOptions = options;
      expect(store.isWorkbenchSession(options.sessionId)).toBe(true);
      expect(options.parentAgent).toBe(parent);
      child = { id: options.sessionId, session: { id: options.sessionId,
        header: { id: options.sessionId, parentSession: parent.session.id } },
      followup(message) {
        childFollowupCalls += 1;
        const rpcId = message.source.rpcId;
        history = [
          { type: 'turn/start', seq: 1, data: { turn: 1 } },
          { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId } } },
          { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({
            version: 1, summary: `Bounded result for ${options.agentOptions.model}`, metrics: [],
          }) }] } } },
          { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
        ];
      }, async whenIdle() {}, async cancel() {} };
      child.ctx = { tools: { register() { throw new Error('child tools must remain unavailable'); } } };
      agents.set(child.id, child);
      if (changeRouteAfterCreate) route = { ...route, model: 'changed-during-create' };
      return { agent: child, async dispose() { disposed = true; agents.delete(child.id); } };
    },
  };
  const controller = {
    follow({ address }) {
      followCalls += 1;
      if (followCalls === 1) return (async function* () {
        await new Promise((resolve) => setImmediate(resolve));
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
  const service = createTaskDelegationBudgetService({ store, isOwnerAction: () => true,
    resolveFrozenModelSelection: ({ handoff: currentHandoff, session }) => currentHandoff.id === handoff.id
      && session?.sessionId === parent.session.id && registry.get(parent.session.id) === parent ? { ...route } : null });
  const grant = service.issue({ handoffId: handoff.id, maxDelegations: 2, expiresAt: Date.now() + 60_000 });
  const factory = createWorkbenchSubagentTools({ store, agentRegistry: registry, sessionController: controller,
    authorizeDelegation: async (input) => {
      const authorization = service.authorizeSubagentDelegation(input);
      await afterAuthorize(input, authorization);
      return authorization;
    }, defineTool: (definition) => definition,
    resolveCurrentAgentContext: () => ({ actorId: employee.id, role: 'executor', taskId: handoff.id,
      handoffId: handoff.id, sessionId: parent.session.id, requestId: started.execution.requestId }),
  });
  const disposeTools = factory.install(parent, handoff.id, started.execution.requestId);
  return { stateDir, store, employee, handoff, service, grant, factory, disposeTools, definitions, initiators,
    parent, get child() { return child; }, get childOptions() { return childOptions; },
    get disposed() { return disposed; }, get createCalls() { return createCalls; },
    get childFollowupCalls() { return childFollowupCalls; }, route: () => ({ ...route }) };
}

describe('temporary subagent delegation budget integration', () => {
  it.each([
    ['default DSH route', { source: 'dsh-default' }],
    ['employee route override', { source: 'agent', initialRoute: { provider: 'synthetic-provider', model: 'employee-route', reasoningEffort: 'high' } }],
  ])('authorizes a synthetic child call using the real Store budget service (%s)', async (_label, options) => {
    const harness = await fixture(options);
    const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
    let result;
    await harness.initiators.run(harness.parent, async () => {
      result = await tool.execute({ goal: 'summarize bounded evidence', neededContext: 'synthetic only', taskId: 'caller-task' },
        { agent: harness.parent, name: tool.name });
    });
    expect(result.status).toBe('completed');
    expect(result.resultSummary).toContain(harness.childOptions.agentOptions.model);
    expect(harness.childOptions.agentOptions).toMatchObject(options.initialRoute ?? {
      provider: 'synthetic-provider', model: 'default-route', reasoningEffort: 'medium',
    });
    expect(harness.service.getGrant({ handoffId: harness.handoff.id })).toMatchObject({
      grantId: harness.grant.grantId, maxDelegations: 2, usedDelegations: 1, remainingDelegations: 1,
      receiptCounts: { inProgress: 0, finished: 1, unconfirmed: 0 },
    });
    expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0]).toMatchObject({
      employeeId: harness.employee.id, parentSessionId: harness.parent.session.id,
      authorizationId: expect.any(String), status: 'completed',
      modelSelection: { ...harness.store.getAgentSessionState({ taskId: harness.handoff.id })[0].modelSelection,
        effectiveRoute: harness.childOptions.agentOptions },
    });
    expect(harness.disposed).toBe(true);
    harness.disposeTools();
  });

  it('does not send a child prompt when the frozen default route changes during async create', async () => {
    const harness = await fixture({ source: 'dsh-default', changeRouteAfterCreate: true });
    const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
    let result;
    await harness.initiators.run(harness.parent, async () => {
      result = await tool.execute({ goal: 'must not run against changed route' }, { agent: harness.parent, name: tool.name });
    });
    expect(result.status).toBe('failed');
    expect(harness.child.pending).toBeUndefined();
    expect(harness.service.getGrant({ handoffId: harness.handoff.id })).toMatchObject({ usedDelegations: 1 });
    expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })[0]).toMatchObject({ status: 'failed' });
    expect(harness.disposed).toBe(true);
    harness.disposeTools();
  });

  it('counts only receipts with the matching task and authorization as in progress or finished', async () => {
    const validation = Promise.withResolvers();
    const continueValidation = Promise.withResolvers();
    const harness = await fixture({ afterAuthorize: async ({ phase }) => {
      if (phase !== 'validate') return;
      validation.resolve();
      await continueValidation.promise;
    } });
    const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
    const call = harness.initiators.run(harness.parent, () =>
      tool.execute({ goal: 'check the receipt while creating' }, { agent: harness.parent, name: tool.name }));
    const readCounts = () => harness.service.getGrant({ handoffId: harness.handoff.id }).receiptCounts;
    try {
      await Promise.race([validation.promise, call]);
      expect(readCounts()).toEqual({ inProgress: 1, finished: 0, unconfirmed: 0 });
    } finally {
      continueValidation.resolve();
      await call;
      harness.disposeTools();
    }
    expect(readCounts()).toEqual({ inProgress: 0, finished: 1, unconfirmed: 0 });
    harness.store.db.prepare("UPDATE workbench_agent_subagent_runs SET status='unknown' WHERE task_id=?").run(harness.handoff.id);
    expect(readCounts()).toEqual({ inProgress: 0, finished: 0, unconfirmed: 1 });
    harness.store.db.prepare("UPDATE workbench_agent_subagent_runs SET status='completed', authorization_id='other' WHERE task_id=?")
      .run(harness.handoff.id);
    expect(readCounts()).toEqual({ inProgress: 0, finished: 0, unconfirmed: 1 });
  });

  it('allows one child when same-scope calls race after both reservations', async () => {
    let reserved = 0;
    let releaseReservations;
    const bothReserved = new Promise((resolve) => { releaseReservations = resolve; });
    const harness = await fixture({ afterAuthorize: async ({ phase }) => {
      if (phase !== 'reserve') return;
      if (++reserved === 2) releaseReservations();
      await bothReserved;
    } });
    const tool = harness.definitions.get('workbench_delegate_temporary_subagent');
    const execute = () => harness.initiators.run(harness.parent, () =>
      tool.execute({ goal: 'one bounded task under a concurrent race' }, { agent: harness.parent, name: tool.name }));
    const results = await Promise.all([execute(), execute()]);
    const completed = results.find((result) => result.status === 'completed');
    const blocked = results.find((result) => result.status === 'blocked');
    expect(completed).toBeDefined();
    expect(blocked).toMatchObject({ blockedReason: 'matching-subagent-outcome-unresolved',
      delegationId: completed.delegationId, childSessionId: completed.childSessionId });
    expect(harness.store.getAgentSubagentRuns({ taskId: harness.handoff.id })).toHaveLength(1);
    expect(harness.createCalls).toBe(1);
    expect(harness.childFollowupCalls).toBe(1);
    expect(harness.service.getGrant({ handoffId: harness.handoff.id })).toMatchObject({ usedDelegations: 2, remainingDelegations: 0,
      receiptCounts: { inProgress: 0, finished: 1, unconfirmed: 1 },
    });

    const scope = { handoffId: harness.handoff.id };
    const replacement = harness.service.issue({ ...scope, maxDelegations: 1, expiresAt: Date.now() + 60_000 });
    const original = { grantId: harness.grant.grantId, maxDelegations: 2, usedDelegations: 2,
      receiptCounts: { inProgress: 0, finished: 1, unconfirmed: 1 } };
    expect(harness.service.getOverview(scope)).toMatchObject({
      current: { grantId: replacement.grantId, usedDelegations: 0, remainingDelegations: 1 },
      previous: [original],
    });
    expect(harness.service.getOverview({ handoffId: 'different-task' })).toEqual({ current: null, previous: [] });
    harness.service.revoke({ ...scope, grantId: replacement.grantId });
    expect(harness.service.getGrant(scope)).toBeNull();
    harness.disposeTools();
    harness.store.close();
    const reopenedStore = new WorkbenchStore(harness.stateDir);
    stores.push(reopenedStore);
    const reopened = createTaskDelegationBudgetService({ store: reopenedStore, isOwnerAction: () => true });
    expect(reopened.getOverview(scope)).toMatchObject({
      current: null, previous: [{ grantId: replacement.grantId, usedDelegations: 0 }, original],
    });
    expect(reopenedStore.getAgentSubagentRuns({ taskId: scope.handoffId })).toHaveLength(1);
  });
});
