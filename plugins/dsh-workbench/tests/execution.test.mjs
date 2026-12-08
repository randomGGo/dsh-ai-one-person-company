import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor, buildExecutionPrompt, createEventCollector, parseExecutionOutput } from '../src/host/execution.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { createDshAgentModels } from '../src/host/dsh-agent-models.mjs';
import { installHandoffModelSelection } from '../src/host/dsh-session-model-selection.mjs';
import { handoffSignature } from '../src/shared/contracts.mjs';

const temporary = [];
const stores = [];
const fixedScopeProofExpiresAt = Date.now() + 60_000;

function openStore() {
  return openStoreWithOptions({ syntheticExecutionIsolation: () => true });
}

function openStoreWithOptions(options) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-execution-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, options);
  stores.push(store);
  return { store, stateDir };
}

async function createHandoff(store, instructions = '') {
  const card = store.saveCard({ title: '合成数据卡片', projectName: '合成项目', description: '只计算给定数字' });
  const metricCard = store.saveMetric({ cardId: card.id, name: '今日新增播放量', value: null, unit: '次', period: '2026-11-03', sourceLabel: '合成输入' });
  const agent = await store.createAgent({ name: '合成计算员', description: '根据给定数值求和', projectName: '合成项目', instructions });
  const handoff = store.createHandoff({ requestId: '7a1eb348-59f4-4d81-9ea2-8c48b1d39e7d', goal: '将17和25相加并回写42', cardId: card.id, agentId: agent.id });
  return { card: metricCard, handoff };
}

function createToolRegistry(agent) {
  const definitions = new Map();
  return {
    definitions,
    modeFor: () => 'native',
    register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
    get(name, scope) { return scope === agent ? definitions.get(name) : undefined; },
  };
}

function createGovernanceStub(recordRuntimeStatus) {
  return {
    get: () => null,
    saveCheckpointAsAgent() {},
    prepareRotationAsAgent() {},
    readResumePacket() {},
    recordRuntimeStatus,
  };
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('DSH execution adapter', () => {
  it('matches the open turn before the matching rpc user message and writes a validated result', async () => {
    const { store } = openStore();
    const { card, handoff } = await createHandoff(store, '只核对用户给出的数字；不得引用其他 Agent 的指令。');
    let sessionId;
    let promptRequestId;
    const selectedRoutes = [];
    const liveAgent = {
      get id() { return sessionId; },
      session: { get id() { return sessionId; }, requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'synthetic-model' } }) },
      model: { select(route) { selectedRoutes.push(route); } },
      ctx: { on() { return () => {}; } },
    };
    const controller = {
      async create(request) { sessionId = request.sessionId; expect(sessionId).toMatch(/^session-/); return { sessionId }; },
      async prompt(request) {
        promptRequestId = request.requestId;
        expect(selectedRoutes).toEqual([{ provider: 'synthetic-provider', model: 'synthetic-model' }]);
        expect(request.requestId).toBeTruthy();
        expect(request.content[0].text).toContain('根据给定数值求和');
        expect(request.content[0].text).toContain('只核对用户给出的数字');
        expect(request.content[0].text).toContain('模型以本次执行选择为准');
        expect(request.content[0].text).not.toContain('沿用 DSH 当前默认配置');
        expect(request.content[0].text).not.toContain('synthetic-provider');
        expect(request.content[0].text).toContain('synthetic-current-workflow-review-context');
        return { accepted: true };
      },
      async *follow(request) {
        expect(request.address).toEqual({ kind: 'session', sessionId });
        const events = [
          { type: 'user/message', seq: 24, data: { source: { kind: 'user', rpcId: promptRequestId }, content: [{ type: 'text', text: 'run' }] } },
          { type: 'assistant/message', seq: 26, data: { turn: 1, message: { content: [{ type: 'text', text: '我先核对给定数字。' }] } } },
          { type: 'assistant/message', seq: 28, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '17 + 25 = 42', metrics: [{ id: card.metrics[0].id, value: 42, period: '2026-11-03' }] }) }] } } },
          { type: 'turn/end', seq: 29, data: { turn: 1, reason: { kind: 'completed' } } },
        ];
        yield { type: 'snapshot', cursor: 29, records: events.map((event) => ({ type: 'event', event })), hasMore: true };
      },
      async page(request) {
        expect(request).toMatchObject({ address: { kind: 'session', sessionId }, throughSeq: 29, beforeSeq: 24, maxMessages: 200 });
        return { records: [{ type: 'event', event: { type: 'turn/start', seq: 21, data: { turn: 1 } } }], hasMore: false };
      },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, agentRegistry: { get(id) { return id === sessionId ? liveAgent : undefined; } },
      resolveExecutionModel: async () => ({ source: 'agent', selection: { provider: 'synthetic-provider', model: 'synthetic-model' } }),
      getGoalWorkflowTaskContext: ({ handoff: current, sessionId: currentSession, requestId }) => {
        expect(current.id).toBe(handoff.id);
        expect(currentSession).toBe(sessionId);
        expect(requestId).toBeTruthy();
        return 'synthetic-current-workflow-review-context';
      },
      createUserMessage: (message) => message, boundContextSummary: (summary) => summary, cwd: 'C:\\workbench\\sessions' });
    await executor.start(handoff.id);
    await new Promise((resolve) => setImmediate(resolve));
    const saved = store.getHandoff(handoff.id);
    expect(saved.execution.status, saved.execution.error).toBe('completed');
    expect(saved.execution.sessionId).toBe(sessionId);
    expect(saved.execution.result.summary).toBe('17 + 25 = 42');
    expect(store.getCard(card.id).metrics[0]).toMatchObject({ value: 42, source: 'agent', period: '2026-11-03' });
    expect(store.getCard(card.id).metrics[0].sourceLabel).toContain(sessionId);
    const history = store.listMetricHistory(card.id, card.metrics[0].id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ value: null, source: 'manual', sourceLabel: '合成输入' });
    store.completeHandoffExecution(handoff.id, sessionId, { summary: '17 + 25 = 42', metrics: [{ id: card.metrics[0].id, value: 42, period: '2026-11-03' }] });
    expect(store.listMetricHistory(card.id, card.metrics[0].id)).toEqual(history);
    await executor.dispose();
  });

  it('does not overwrite a terminal runtime checkpoint when the Session completes before prompt acceptance returns', async () => {
    const { store } = openStore();
    const { handoff } = await createHandoff(store);
    let sessionId;
    let promptRequestId;
    let releasePrompt;
    const runtimeStages = [];
    let liveAgent;
    const controller = {
      async create(request) {
        sessionId = request.sessionId;
        liveAgent = { id: sessionId, session: { id: sessionId, requestHeader: () => null }, ctx: { on: () => () => {} } };
        liveAgent.ctx.tools = createToolRegistry(liveAgent);
        return { sessionId };
      },
      prompt(request) {
        promptRequestId = request.requestId;
        return new Promise((resolve) => { releasePrompt = resolve; });
      },
      async *follow() {
        const events = [
          { type: 'turn/start', seq: 1, data: { turn: 1 } },
          { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: promptRequestId } } },
          { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'race complete', metrics: [] }) }] } } },
          { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
        ];
        yield { type: 'snapshot', cursor: 4, records: events.map((event) => ({ type: 'event', event })), hasMore: false };
      },
      async page() { return { records: [], hasMore: false }; },
    };
    const executor = new HandoffExecutor({
      store,
      sessionController: controller,
      agentRegistry: { get(id) { return id === sessionId ? liveAgent : undefined; } },
      cwd: 'C:\\workbench\\sessions',
      contextGovernance: createGovernanceStub((_handoffId, input) => { runtimeStages.push(input.stage); }),
      defineTool: (definition) => definition,
    });
    const starting = executor.start(handoff.id);
    for (let attempt = 0; attempt < 50 && !releasePrompt; attempt++) await new Promise((resolve) => setImmediate(resolve));
    expect(releasePrompt).toBeTypeOf('function');
    for (let attempt = 0; attempt < 50 && store.getHandoff(handoff.id).execution.status !== 'completed'; attempt++) await new Promise((resolve) => setImmediate(resolve));
    expect(store.getHandoff(handoff.id).execution.status).toBe('completed');
    releasePrompt({ accepted: true });
    await starting;
    expect(runtimeStages).toEqual(['created', 'terminal']);
    expect(store.getHandoff(handoff.id).execution.status).toBe('completed');
    await executor.dispose();
  });

  it('releases a live model hook when the created runtime checkpoint fails before a watch exists', async () => {
    const { store } = openStore();
    const { handoff } = await createHandoff(store);
    const modelService = createDshAgentModels({ store, getModelCatalog: async () => ({ groups: [{ id: 'provider-a', name: 'A', models: [{ id: 'model-a', name: 'A' }] }] }) });
    await modelService.setDshAgentModel({ agentId: handoff.agentId, expectedSelection: null, selection: { provider: 'provider-a', model: 'model-a' } });
    let sessionId;
    let promptCalls = 0;
    let liveHooks = 0;
    const agent = {
      session: { get id() { return sessionId; }, requestHeader: () => null },
      get id() { return sessionId; },
      ctx: { on() { liveHooks++; return () => { liveHooks--; }; } },
    };
    agent.ctx.tools = createToolRegistry(agent);
    const warnings = [];
    const runtimeStages = [];
    const executor = new HandoffExecutor({
      store,
      sessionController: {
        async create({ sessionId: id }) { sessionId = id; return { sessionId: id }; },
        async prompt() { promptCalls++; return { accepted: true }; },
        async *follow() {},
        async page() { return { records: [], hasMore: false }; },
      },
      agentRegistry: { get(id) { return id === sessionId ? agent : undefined; } },
      resolveExecutionModel: modelService.resolveExecutionModel,
      contextGovernance: createGovernanceStub((_id, input) => { runtimeStages.push(input.stage); throw new Error('runtime-store-failed'); }),
      defineTool: (definition) => definition,
      createUserMessage: (value) => value,
      boundContextSummary: (value) => value,
      logger: { warn(message) { warnings.push(message); } },
      cwd: 'C:\\workbench\\sessions',
    });

    await executor.start(handoff.id);

    expect(store.getHandoff(handoff.id).execution.status).toBe('failed');
    expect(store.getHandoff(handoff.id).execution.modelSelection).toEqual({ source: 'agent', selection: { provider: 'provider-a', model: 'model-a' } });
    expect(promptCalls).toBe(0);
    expect(executor.watches.has(handoff.id)).toBe(false);
    expect(liveHooks).toBe(0);
    expect(executor.modelSelectionLeases.size).toBe(0);
    expect(runtimeStages).toEqual(['created', 'terminal']);
    expect(warnings).toEqual(['dsh-workbench: runtime-store-failed']);
    await executor.dispose();
  });

  it('replaces hooks when a refreshed session resolves to a different live Agent handle', async () => {
    const { store } = openStore();
    const { handoff } = await createHandoff(store);
    const requestId = randomUUID();
    const sessionId = `session-${randomUUID()}`;
    const frozenSelection = { source: 'agent', selection: { provider: 'provider-a', model: 'model-a' } };
    store.queueHandoffExecution(handoff.id);
    store.claimNextQueuedExecution(requestId, sessionId, handoff.id);
    store.setHandoffExecutionModelSelection(handoff.id, requestId, sessionId, frozenSelection);
    store.failHandoffExecution(handoff.id, 'synthetic host interruption', 'interrupted');
    const createAgent = () => {
      let hooks = 0;
      return {
        get hooks() { return hooks; },
        id: sessionId,
        session: { id: sessionId, requestHeader: () => null },
        model: { select() { throw new Error('readback must not change the Session model'); } },
        ctx: { on() { hooks++; return () => { hooks--; }; } },
      };
    };
    const oldAgent = createAgent();
    const liveAgent = createAgent();
    const helpers = { createUserMessage: (value) => value, boundContextSummary: (value) => value };
    const releaseOld = installHandoffModelSelection(oldAgent, frozenSelection, helpers);
    const executor = new HandoffExecutor({
      store,
      sessionController: {
        async prompt() { throw new Error('refresh must not prompt'); },
        async *follow(_request, signal) { await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })); },
        async page() { return { records: [], hasMore: false }; },
      },
      agentRegistry: { get(id) { return id === sessionId ? liveAgent : undefined; } },
      resolveExecutionModel: async (_agentId, selection) => selection,
      createUserMessage: helpers.createUserMessage,
      boundContextSummary: helpers.boundContextSummary,
      cwd: 'C:\\workbench\\sessions',
    });
    const leaseId = `${handoff.id}\u0000${requestId}`;
    executor.modelSelectionLeases.set(leaseId, {
      identity: JSON.stringify(['agent', 'provider-a', 'model-a']), agent: oldAgent, sessionId, requestId, release: releaseOld,
    });

    await executor.refresh(handoff.id);

    expect(oldAgent.hooks).toBe(0);
    expect(liveAgent.hooks).toBe(1);
    expect(executor.modelSelectionLeases.get(leaseId).agent).toBe(liveAgent);
    await executor.dispose();
    expect(liveAgent.hooks).toBe(0);
  });

  it('routes follow and snapshot history page to the bound scoped runner and writes its validated metric', async () => {
    let permissionRequestId;
    let promptRequestId;
    let sessionId;
    const proofAdapter = {
      selectPermissionRequestId: () => permissionRequestId,
      proveExecutionScope: (evidence) => ({
        verified: true, authorizationVerified: true, authorizationRef: 'synthetic-approved-scope', isolationApplied: true,
        phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-scoped-reader-v1',
      }),
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: proofAdapter });
    const { card, handoff } = await createHandoff(store);
    const permission = store.createExecutionPermissionRequest({
      handoffId: handoff.id, tools: ['project_files'], directories: ['reports'], domains: [],
      sideEffects: ['write_project_files'], terminalCommands: [],
    });
    permissionRequestId = permission.id;
    const ordinaryCalls = { create: 0, prompt: 0, follow: 0, page: 0 };
    const scopedCalls = { create: 0, prompt: 0, follow: 0, page: 0 };
    const scopedRunner = {
      runnerId: 'synthetic-scoped-reader-v1',
      async create(request) { scopedCalls.create++; sessionId = request.sessionId; return { sessionId }; },
      async prompt(request) { scopedCalls.prompt++; promptRequestId = request.requestId; return { accepted: true }; },
      async *follow(request) {
        scopedCalls.follow++;
        expect(request.address).toEqual({ kind: 'session', sessionId });
        expect(request.requestId).toBe(promptRequestId);
        const events = [
          { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: promptRequestId } } },
          { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'scoped result', metrics: [{ id: card.metrics[0].id, value: 42 }] }) }] } } },
          { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
        ];
        yield { type: 'snapshot', cursor: 4, records: events.map((event) => ({ type: 'event', event })), hasMore: true };
      },
      async page(request) {
        scopedCalls.page++;
        expect(request).toMatchObject({ address: { kind: 'session', sessionId }, requestId: promptRequestId, throughSeq: 4, beforeSeq: 2, maxMessages: 200 });
        return { records: [{ type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } }], hasMore: false };
      },
    };
    let agentRegistryLookups = 0;
    const contextGovernance = createGovernanceStub(() => {});
    const executor = new HandoffExecutor({ store, sessionController: {
      async create() { ordinaryCalls.create++; return {}; },
      async prompt() { ordinaryCalls.prompt++; return { accepted: true }; },
      async *follow() { ordinaryCalls.follow++; },
      async page() { ordinaryCalls.page++; return { records: [], hasMore: false }; },
    }, scopedRunner, agentRegistry: { get() { agentRegistryLookups++; } }, contextGovernance,
    defineTool: (definition) => definition, cwd: 'C:\\workbench\\sessions' });
    await executor.start(handoff.id);
    for (let attempt = 0; attempt < 50 && store.getHandoff(handoff.id).execution.status !== 'completed'; attempt++) await new Promise((resolve) => setImmediate(resolve));
    expect(store.getHandoff(handoff.id).execution.status).toBe('completed');
    expect(store.getHandoff(handoff.id).execution.result.summary).toBe('scoped result');
    expect(store.getCard(card.id).metrics[0]).toMatchObject({ value: 42, source: 'agent' });
    expect(store.getExecutionSourceId(handoff.id, store.getHandoff(handoff.id).execution.requestId, sessionId)).toBe(scopedRunner.runnerId);
    expect(store.getHandoff(handoff.id).execution).not.toHaveProperty('sourceId');
    expect(store.listHandoffs().find((item) => item.id === handoff.id).execution).not.toHaveProperty('sourceId');
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, executor);
    expect((await owner.getHandoff(handoff.id)).execution).not.toHaveProperty('sourceId');
    expect((await owner.getWorkspace()).handoffs.find((item) => item.id === handoff.id).execution).not.toHaveProperty('sourceId');
    expect(scopedCalls).toEqual({ create: 1, prompt: 1, follow: 1, page: 1 });
    expect(ordinaryCalls).toEqual({ create: 0, prompt: 0, follow: 0, page: 0 });
    expect(agentRegistryLookups).toBe(0);
    await executor.dispose();
  });

  it('keeps a scoped source through reopen, rejects absent or mismatched readers, then refreshes only with the matching reader', async () => {
    let permissionRequestId;
    let promptRequestId;
    let sessionId;
    const proofAdapter = {
      selectPermissionRequestId: () => permissionRequestId,
      proveExecutionScope: (evidence) => ({
        verified: true, authorizationVerified: true, authorizationRef: 'synthetic-approved-scope', isolationApplied: true,
        phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-persistent-reader-v1',
      }),
    };
    const { store, stateDir } = openStoreWithOptions({ executionScopeProofAdapter: proofAdapter });
    const { card, handoff } = await createHandoff(store);
    permissionRequestId = store.createExecutionPermissionRequest({
      handoffId: handoff.id, tools: ['project_files'], directories: ['reports'], domains: [],
      sideEffects: ['write_project_files'], terminalCommands: [],
    }).id;
    const initialOrdinaryCalls = { create: 0, prompt: 0, follow: 0, page: 0 };
    const initialRunner = {
      runnerId: 'synthetic-persistent-reader-v1',
      async create(request) { sessionId = request.sessionId; return { sessionId }; },
      async prompt(request) { promptRequestId = request.requestId; return { accepted: true }; },
      async *follow(request) { expect(request.requestId).toBe(promptRequestId); },
      async page() { return { records: [], hasMore: false }; },
    };
    const initial = new HandoffExecutor({ store, scopedRunner: initialRunner, sessionController: {
      async create() { initialOrdinaryCalls.create++; return {}; },
      async prompt() { initialOrdinaryCalls.prompt++; return { accepted: true }; },
      async *follow() { initialOrdinaryCalls.follow++; },
      async page() { initialOrdinaryCalls.page++; return { records: [], hasMore: false }; },
    }, cwd: 'C:\\workbench\\sessions' });
    await initial.start(handoff.id);
    for (let attempt = 0; attempt < 50 && store.getHandoff(handoff.id).execution.status !== 'interrupted'; attempt++) await new Promise((resolve) => setImmediate(resolve));
    expect(store.getHandoff(handoff.id).execution.status).toBe('interrupted');
    await initial.dispose();
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    const resumed = reopened.getHandoff(handoff.id);
    const requestId = resumed.execution.requestId;
    expect(resumed.execution).not.toHaveProperty('sourceId');
    expect(reopened.getExecutionSourceId(handoff.id, requestId, sessionId)).toBe('synthetic-persistent-reader-v1');
    const ordinaryCalls = { follow: 0, page: 0, create: 0, prompt: 0 };
    const ordinaryController = {
      async create() { ordinaryCalls.create++; return {}; },
      async prompt() { ordinaryCalls.prompt++; return { accepted: true }; },
      async *follow() { ordinaryCalls.follow++; },
      async page() { ordinaryCalls.page++; return { records: [], hasMore: false }; },
    };
    const resumedRunners = Object.create(null);
    const resumedExecutor = new HandoffExecutor({ store: reopened, sessionController: ordinaryController, scopedRunners: resumedRunners, cwd: 'C:\\workbench\\sessions' });
    await resumedExecutor.refresh(handoff.id);
    await resumedExecutor.watches.get(handoff.id)?.promise;
    expect(reopened.getHandoff(handoff.id).execution).toMatchObject({ status: 'interrupted', error: expect.stringContaining('标识不匹配或不可用') });
    expect(resumedExecutor.watches.has(handoff.id)).toBe(false);
    expect(ordinaryCalls).toEqual({ follow: 0, page: 0, create: 0, prompt: 0 });

    const mismatchCalls = { follow: 0, page: 0 };
    resumedRunners['synthetic-persistent-reader-v1'] = {
      runnerId: 'different-scoped-reader-v1',
      async *follow(request) {
        mismatchCalls.follow++;
        expect(request).toEqual({ address: { kind: 'session', sessionId }, requestId });
        yield { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } };
        yield { type: 'event', event: { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } } };
        yield { type: 'event', event: { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'wrong backend', metrics: [{ id: card.metrics[0].id, value: 999 }] }) }] } } } };
        yield { type: 'event', event: { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } } };
      },
      async page() { mismatchCalls.page++; return { records: [], hasMore: false }; },
    };
    await resumedExecutor.refresh(handoff.id);
    await resumedExecutor.watches.get(handoff.id)?.promise;
    expect(reopened.getHandoff(handoff.id).execution).toMatchObject({ status: 'interrupted', error: expect.stringContaining('标识不匹配或不可用') });
    expect(resumedExecutor.watches.has(handoff.id)).toBe(false);
    expect(mismatchCalls).toEqual({ follow: 0, page: 0 });
    expect(reopened.getCard(card.id).metrics[0].value).toBeNull();

    const correctCalls = { follow: 0, page: 0 };
    resumedRunners['synthetic-persistent-reader-v1'] = {
      runnerId: 'synthetic-persistent-reader-v1',
      async *follow(request) {
        correctCalls.follow++;
        expect(request).toEqual({ address: { kind: 'session', sessionId }, requestId });
        yield { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 2 } } };
        yield { type: 'event', event: { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } } };
        yield { type: 'event', event: { type: 'assistant/message', seq: 3, data: { turn: 2, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'correct scoped refresh', metrics: [{ id: card.metrics[0].id, value: 42 }] }) }] } } } };
        yield { type: 'event', event: { type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'completed' } } } };
      },
      async page() { correctCalls.page++; return { records: [], hasMore: false }; },
    };
    await resumedExecutor.refresh(handoff.id);
    for (let attempt = 0; attempt < 50 && reopened.getHandoff(handoff.id).execution.status !== 'completed'; attempt++) await new Promise((resolve) => setImmediate(resolve));
    expect(reopened.getHandoff(handoff.id).execution).toMatchObject({ status: 'completed', result: { summary: 'correct scoped refresh' } });
    expect(reopened.getCard(card.id).metrics[0]).toMatchObject({ value: 42, source: 'agent' });
    expect(correctCalls).toEqual({ follow: 1, page: 0 });
    expect(ordinaryCalls).toEqual({ follow: 0, page: 0, create: 0, prompt: 0 });
    await resumedExecutor.dispose();
  });

  it('does not mark a prompt running when an abort-ignoring prompt returns accepted late', async () => {
    const { store } = openStore();
    const { card, handoff } = await createHandoff(store);
    let resolvePrompt;
    let promptEntered;
    const promptGate = new Promise((resolve) => { resolvePrompt = resolve; });
    const entered = new Promise((resolve) => { promptEntered = resolve; });
    let signal;
    const calls = { create: 0, prompt: 0, follow: 0 };
    const controller = {
      async create({ sessionId }) { calls.create++; return { sessionId }; },
      prompt(_input, abortSignal) { calls.prompt++; signal = abortSignal; promptEntered(); return promptGate; },
      async *follow(_input, abortSignal) { calls.follow++; await new Promise((resolve) => abortSignal.addEventListener('abort', resolve, { once: true })); },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    const started = executor.start(handoff.id);
    await entered;
    const disposed = executor.dispose();
    expect(signal.aborted).toBe(true);
    resolvePrompt({ accepted: true });
    await Promise.all([started, disposed]);
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'interrupted', sessionId: expect.any(String), requestId: expect.any(String) });
    expect(store.getHandoff(handoff.id).execution.result).toBeNull();
    expect(store.getCard(card.id).metrics[0]).toMatchObject({ value: null, source: 'manual' });
    expect(store.listMetricHistory(card.id, card.metrics[0].id)).toEqual([]);
    expect(calls).toEqual({ create: 1, prompt: 1, follow: 1 });
  });

  it('discards a page that returns after abort, stops paging, and allows explicit refresh from the same session', async () => {
    const { store } = openStore();
    const { card, handoff } = await createHandoff(store);
    let promptRequestId;
    let followCount = 0;
    let pageCount = 0;
    let pageSignal;
    let resolvePage;
    let pageEntered;
    const pageGate = new Promise((resolve) => { resolvePage = resolve; });
    const entered = new Promise((resolve) => { pageEntered = resolve; });
    const calls = { create: 0, prompt: 0 };
    const events = () => [
      { type: 'turn/start', seq: 1, data: { turn: 2 } },
      { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: promptRequestId } } },
      { type: 'assistant/message', seq: 3, data: { turn: 2, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '显式刷新读回', metrics: [{ id: card.metrics[0].id, value: 42 }] }) }] } } },
      { type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'completed' } } },
    ];
    const controller = {
      async create({ sessionId }) { calls.create++; return { sessionId }; },
      async prompt({ requestId }) { calls.prompt++; promptRequestId = requestId; return { accepted: true }; },
      async *follow() {
        followCount++;
        if (followCount === 1) {
          yield { type: 'snapshot', cursor: 10, records: [], hasMore: true };
          return;
        }
        for (const event of events()) yield { type: 'event', event };
      },
      async page(_request, signal) {
        pageCount++;
        pageSignal = signal;
        pageEntered();
        return pageGate;
      },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    await executor.start(handoff.id);
    await entered;
    expect(store.getHandoff(handoff.id).execution.status).toBe('running');
    const disposed = executor.dispose();
    expect(pageSignal.aborted).toBe(true);
    resolvePage({ records: events().map((event) => ({ type: 'event', event })), hasMore: true });
    await disposed;
    const interrupted = store.getHandoff(handoff.id).execution;
    expect(interrupted).toMatchObject({ status: 'interrupted', sessionId: expect.any(String), requestId: expect.any(String) });
    expect(interrupted.result).toBeNull();
    expect(pageCount).toBe(1);
    expect(store.getCard(card.id).metrics[0]).toMatchObject({ value: null, source: 'manual' });
    expect(store.listMetricHistory(card.id, card.metrics[0].id)).toEqual([]);

    const resumed = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    await resumed.refresh(handoff.id);
    for (let attempt = 0; attempt < 50 && store.getHandoff(handoff.id).execution.status !== 'completed'; attempt++) await new Promise((resolve) => setImmediate(resolve));
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'completed', result: { summary: '显式刷新读回' } });
    expect(store.getCard(card.id).metrics[0]).toMatchObject({ value: 42, source: 'agent' });
    expect(store.listMetricHistory(card.id, card.metrics[0].id)).toHaveLength(1);
    expect({ followCount, pageCount, ...calls }).toEqual({ followCount: 2, pageCount: 1, create: 1, prompt: 1 });
    await resumed.dispose();
  });

  it('does not accept unknown metric IDs or failed turns', async () => {
    const { store } = openStore();
    const { card, handoff } = await createHandoff(store);
    const requestId = 'request-2';
    const failed = [];
    const completed = [];
    const collect = createEventCollector({ requestId, snapshot: handoff.snapshot, complete: async (result) => completed.push(result), fail: async (error, diagnostic) => failed.push({ error, diagnostic }) });
    await collect({ type: 'turn/start', seq: 1, data: { turn: 3 } });
    await collect({ type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } });
    await collect({ type: 'assistant/message', seq: 3, data: { turn: 3, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'invalid', metrics: [{ id: 'not-in-snapshot', value: 5 }] }) }] } } });
    await collect({ type: 'turn/end', seq: 4, data: { turn: 3, reason: { kind: 'completed' } } });
    expect(completed).toEqual([]);
    expect(failed).toEqual([expect.objectContaining({ diagnostic: expect.objectContaining({ reasonKind: 'completed', code: 'RESULT_FORMAT_INVALID' }) })]);
    expect(() => parseExecutionOutput('合成错误格式', handoff.snapshot)).toThrow('Agent 返回的内容无法按 JSON 读取');
    expect(() => parseExecutionOutput('{"version":1,"summary":"bad","metrics":[{"id":"unknown","value":1}]}', handoff.snapshot)).toThrow('未知或重复');
    expect(store.getCard(card.id).metrics[0].source).toBe('manual');
    expect(store.listMetricHistory(card.id, card.metrics[0].id)).toEqual([]);

    const failedTurn = [];
    const failedTurnCollect = createEventCollector({ requestId: 'request-3', snapshot: handoff.snapshot, complete: async () => completed.push('unexpected'), fail: async (error, diagnostic) => failedTurn.push({ error, diagnostic }) });
    await failedTurnCollect({ type: 'turn/start', seq: 10, data: { turn: 4 } });
    await failedTurnCollect({ type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId: 'request-3' } } });
    await failedTurnCollect({ type: 'assistant/message', seq: 12, data: { turn: 4, message: { content: [{ type: 'text', text: '{"version":1,"summary":"not completed","metrics":[]}' }] } } });
    await failedTurnCollect({ type: 'llm/retry', seq: 13, data: { turn: 4, mode: 'normal', retry: 1, maxRetries: 5, failure: { code: 'RATE_LIMIT' } } });
    await failedTurnCollect({ type: 'turn/end', seq: 14, data: { turn: 4, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'native-text-model-request-not-authorized' } } } });
    expect(failedTurn).toEqual([{ error: expect.stringContaining('重试被本任务的模型请求授权拦截'), diagnostic: {
      reasonKind: 'error', code: 'RATE_LIMIT', internalNativeError: 'native-text-model-request-not-authorized', retry: 1, maxRetries: 5,
    } }]);
    expect(completed).toEqual([]);
    expect(store.getCard(card.id).metrics[0].source).toBe('manual');
  });

  it('reports a completed DSH round with no final text without accepting the non-text content', async () => {
    const requestId = 'review-request';
    const failed = [];
    const completed = [];
    const collect = createEventCollector({ requestId, snapshot: {},
      complete: (result) => completed.push(result), fail: (error, diagnostic) => failed.push({ error, diagnostic }) });
    await collect({ type: 'turn/start', seq: 1, data: { turn: 1 } });
    await collect({ type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } });
    await collect({ type: 'assistant/message', seq: 3, data: { turn: 1, message: {
      content: [{ type: 'thinking', thinking: 'fixture reasoning only' }],
    } } });
    await collect({ type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } });
    expect(completed).toEqual([]);
    expect(failed).toEqual([{ error: 'DSH 回合已结束，未收到任务结果正文。',
      diagnostic: expect.objectContaining({ reasonKind: 'completed', code: 'RESULT_TEXT_MISSING' }) }]);
  });

  it('freezes direct-query purpose and rejects metric output while preserving ordinary signatures', async () => {
    const { store } = openStore();
    const { card, handoff } = await createHandoff(store);
    const query = store.createHandoff({ requestId: randomUUID(), goal: '这张卡片目前说明了什么？',
      cardId: card.id, agentId: handoff.agentId, query: true });
    expect(query.snapshot.purpose).toBe('query');
    expect(handoffSignature({ goal: query.goal, cardId: query.cardId, agentId: query.agentId, query: true }))
      .not.toBe(handoffSignature({ goal: handoff.goal, cardId: handoff.cardId, agentId: handoff.agentId }));
    expect(parseExecutionOutput('{"version":1,"summary":"可直接回答","metrics":[]}', query.snapshot))
      .toEqual({ summary: '可直接回答', metrics: [] });
    expect(() => parseExecutionOutput('{"version":1,"summary":"尝试写入","metrics":[{"id":"'
      + `${card.metrics[0].id}` + '","value":1}]}', query.snapshot)).toThrow('不得回写指标');
    expect(buildExecutionPrompt(query.snapshot)).toContain('查询只能返回空 metrics');
    expect(buildExecutionPrompt(handoff.snapshot)).toContain('metrics 只可引用已有指标 ID');
    expect(() => store.createHandoff({ requestId: randomUUID(), goal: 'invalid', cardId: card.id,
      agentId: handoff.agentId, purpose: 'query' })).toThrow('invalid-handoff-query');
  });

  it('rejects the known internal execution appendix only on ordinary customer deliveries', async () => {
    const { store } = openStore();
    const { handoff } = await createHandoff(store);
    expect(buildExecutionPrompt(handoff.snapshot)).toContain('summary 只写任务要求的成果正文');
    const appendix = '说明：资料未给出具体按钮名称，第 1 条只按操作目的描述入口；本次未连接外部项目账号或数据源，也没有可回写的指标，metrics 为空。';
    for (const separator of ['\n', '\n\n', '\r\n']) {
      const response = JSON.stringify({ version: 1, summary: '操作步骤' + separator + appendix, metrics: [] });
      expect(() => parseExecutionOutput(response, handoff.snapshot)).toThrow('内部执行说明');
    }
    expect(parseExecutionOutput(JSON.stringify({ version: 1, summary: '说明：本功能需由管理员启用。', metrics: [] }), handoff.snapshot))
      .toEqual({ summary: '说明：本功能需由管理员启用。', metrics: [] });
    expect(parseExecutionOutput(JSON.stringify({ version: 1, summary: appendix, metrics: [] }), {
      ...handoff.snapshot, purpose: 'query', queryScope: { version: 1, kind: 'question-only' },
    })).toMatchObject({ summary: appendix, metrics: [] });
    expect(parseExecutionOutput(JSON.stringify({ version: 1, summary: appendix, metrics: [] }), {
      ...handoff.snapshot, goal: '请记录完整执行过程和运行记录',
    })).toMatchObject({ summary: appendix, metrics: [] });
  });

  it('binds snapshot compaction events only to the matching request turn', async () => {
    const { store } = openStore();
    const { handoff } = await createHandoff(store);
    const pressureEvents = [];
    const sessionLifecycle = { recordContextCompaction: (event) => pressureEvents.push(event) };
    const controller = {
      async create(request) { return { sessionId: request.sessionId }; },
      async prompt() { return { accepted: true }; },
      async *follow() {
        const requestId = store.getHandoff(handoff.id).execution.requestId;
        const events = [
          { type: 'turn/start', seq: 1, data: { turn: 1 } },
          { type: 'compaction/start', seq: 2, data: { turn: 1 } },
          { type: 'user/message', seq: 3, data: { source: { kind: 'user', rpcId: 'other-request' } } },
          { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
          { type: 'turn/start', seq: 5, data: { turn: 2 } },
          { type: 'compaction/start', seq: 6, data: { turn: 2 } },
          { type: 'user/message', seq: 7, data: { source: { kind: 'user', rpcId: requestId } } },
          { type: 'assistant/message', seq: 8, data: { turn: 2, message: { content: [{ type: 'text', text: '{"version":1,"summary":"held for governance","metrics":[]}' }] } } },
          { type: 'turn/end', seq: 9, data: { turn: 2, reason: { kind: 'completed' } } },
        ];
        yield { type: 'snapshot', cursor: 9, records: events.map((event) => ({ type: 'event', event })), hasMore: false };
      },
      async page() { return { records: [], hasMore: false }; },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, sessionLifecycle, cwd: 'C:\\workbench\\sessions' });
    await executor.start(handoff.id);
    await executor.watches.get(handoff.id)?.promise;
    expect(store.getHandoff(handoff.id).execution.status).toBe('completed');
    expect(pressureEvents.map((event) => event.eventSeq)).toEqual([6]);
    await executor.dispose();
  });

  it('does not follow a reserved DSH session while its live launch is still creating it', async () => {
    const { store } = openStore();
    const { handoff } = await createHandoff(store);
    let completeCreate;
    const creating = new Promise(resolve => { completeCreate = resolve; });
    const followed = [];
    let created = false;
    let prompts = 0;
    const executor = new HandoffExecutor({ store, cwd: 'isolated', sessionController: {
      async create({ sessionId }) { await creating; created = true; return { sessionId }; },
      async prompt() { prompts++; return { accepted: true }; },
      async *follow({ address }) {
        followed.push(address.sessionId);
        if (!created) throw new Error('session not found');
      },
    } });
    try {
      const launch = executor.start(handoff.id);
      expect((await executor.refresh(handoff.id)).execution.status).toBe('starting');
      expect((await executor.reconcile(handoff.id)).execution.status).toBe('starting');
      expect(followed).toEqual([]);
      completeCreate();
      await launch;
      expect(prompts).toBe(1);
    } finally {
      completeCreate();
      await executor.dispose();
    }
  });

  it('does not create a second DSH Session when execution is clicked concurrently', async () => {
    const { store } = openStore();
    const { handoff } = await createHandoff(store);
    let releaseCreate;
    let createCalls = 0;
    let promptCalls = 0;
    const createGate = new Promise((resolve) => { releaseCreate = resolve; });
    const controller = {
      async create(request) { createCalls++; await createGate; return { sessionId: request.sessionId }; },
      async prompt() { promptCalls++; return { accepted: true }; },
      async *follow() {},
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    const first = executor.start(handoff.id);
    const second = await executor.start(handoff.id);
    expect(second.execution.status).toBe('starting');
    expect((await executor.cancelQueued(handoff.id)).execution.status).toBe('starting');
    expect(createCalls).toBe(1);
    releaseCreate();
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(createCalls).toBe(1);
    expect(promptCalls).toBe(1);
    await executor.dispose();
  });

  it('does not overwrite an existing metric changed after the handoff snapshot', async () => {
    const { store } = openStore();
    const { card, handoff } = await createHandoff(store);
    const sessionId = 'session-115bbb02-6aa0-4cda-a62b-8a5a43dcd074';
    store.claimHandoffExecution(handoff.id, 'request-4');
    store.setHandoffSession(handoff.id, sessionId);
    store.markHandoffRunning(handoff.id);
    store.saveMetric({ ...card.metrics[0], cardId: card.id, value: 7, source: 'manual' });
    const historyBeforeConflict = store.listMetricHistory(card.id, card.metrics[0].id);

    expect(() => store.completeHandoffExecution(handoff.id, sessionId, {
      summary: '17 + 25 = 42', metrics: [{ id: card.metrics[0].id, value: 42, period: '2026-11-03' }],
    })).toThrow('execution-metric-conflict');
    expect(store.getCard(card.id).metrics[0]).toMatchObject({ value: 7, source: 'manual' });
    expect(store.getHandoff(handoff.id).execution.status).toBe('running');
    expect(store.listMetricHistory(card.id, card.metrics[0].id)).toEqual(historyBeforeConflict);
  });

  it('migrates existing manual metrics and handoffs before allowing agent provenance', async () => {
    const { store, stateDir } = openStore();
    const { card, handoff } = await createHandoff(store);
    const databasePath = store.databasePath;
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`PRAGMA foreign_keys=OFF;
      PRAGMA legacy_alter_table=ON;
      DROP INDEX IF EXISTS idx_workbench_metrics_card;
      ALTER TABLE workbench_metrics RENAME TO workbench_metrics_next;
      CREATE TABLE workbench_metrics (id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE, name TEXT NOT NULL, value REAL, unit TEXT NOT NULL, period TEXT NOT NULL, source TEXT NOT NULL CHECK (source = 'manual'), source_label TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      INSERT INTO workbench_metrics SELECT * FROM workbench_metrics_next;
      DROP TABLE workbench_metrics_next;
      CREATE INDEX idx_workbench_metrics_card ON workbench_metrics(card_id, updated_at);
      DROP INDEX IF EXISTS idx_workbench_handoffs_created;
      ALTER TABLE workbench_handoffs RENAME TO workbench_handoffs_next;
      CREATE TABLE workbench_handoffs (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, request_signature TEXT NOT NULL, goal TEXT NOT NULL, card_id TEXT NOT NULL REFERENCES workbench_cards(id), agent_id TEXT NOT NULL REFERENCES agents(id), snapshot_json TEXT NOT NULL, status TEXT NOT NULL CHECK (status = 'pending_execution_adapter'), created_at TEXT NOT NULL) STRICT;
      INSERT INTO workbench_handoffs SELECT id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,created_at FROM workbench_handoffs_next;
      DROP TABLE workbench_handoffs_next;
      CREATE INDEX idx_workbench_handoffs_created ON workbench_handoffs(created_at DESC);
      PRAGMA legacy_alter_table=OFF;`);
    legacy.close();

    const migrated = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(migrated);
    expect(migrated.getHandoff(handoff.id).execution.status).toBe('pending');
    const handoffIndexes = migrated.db.prepare("PRAGMA index_list('workbench_handoffs')").all();
    expect(handoffIndexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'idx_workbench_handoffs_card_created', partial: 0 }),
      expect.objectContaining({ name: 'idx_workbench_handoffs_session_usage', partial: 1 }),
    ]));
    const sessionTables = [
      'workbench_agent_session_records',
      'workbench_agent_session_bindings',
      'workbench_agent_session_switch_intents',
      'workbench_agent_session_governance_events',
      'workbench_agent_subagent_runs',
    ];
    const sessionForeignKeys = Object.fromEntries(sessionTables.map((table) => [table,
      migrated.db.prepare(`PRAGMA foreign_key_list(${table})`).all().map((foreignKey) => foreignKey.table)]));
    for (const table of sessionTables) {
      expect(sessionForeignKeys[table], `${table} foreign keys`).not.toContain('workbench_handoffs_next');
      expect(sessionForeignKeys[table], `${table} handoff foreign key`).toContain('workbench_handoffs');
    }
    const claim = migrated.claimHandoffExecution(handoff.id, 'request-3');
    const sessionId = 'session-c86d1b6d-4938-4e20-9ddf-980350dc7200';
    migrated.setHandoffSession(handoff.id, sessionId);
    expect(migrated.listHandoffs({ cardId: card.id }).map((item) => item.id)).toEqual([handoff.id]);
    expect(migrated.listAgentSessionUsages(undefined, { sessionId })).toMatchObject([{ taskId: handoff.id, sessionId }]);
    migrated.recordAgentSession({ employeeId: handoff.agentId, taskId: handoff.id, sessionId, scopeDigest: 'a'.repeat(64), modelSelection: { source: 'dsh-default', selection: null } });
    expect(migrated.getAgentSessionState({ employeeId: handoff.agentId, taskId: handoff.id })).toMatchObject([
      { handoffId: handoff.id, sessionId, isCurrent: true, bindingVersion: 1 },
    ]);
    migrated.completeHandoffExecution(handoff.id, sessionId, { summary: '完成', metrics: [{ id: card.metrics[0].id, value: 42 }] });
    expect(claim.claimed).toBe(true);
    expect(migrated.getCard(card.id).metrics[0]).toMatchObject({ value: 42, source: 'agent' });
    expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
