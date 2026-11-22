import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { installWorkbenchLlmRequestScheduler, createRequestSlotPool } from '../src/host/llm-request-scheduler.mjs';
import { createDshAgentModels } from '../src/host/dsh-agent-models.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';

const stores = [];
const stateDirs = [];
const executors = [];
const requestSchedulers = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-integrated-runtime-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return { store, stateDir };
}

async function createHandoff(store, suffix) {
  const card = store.saveCard({ title: `集成任务 ${suffix}`, projectName: '集成演练' });
  const employee = await store.createAgent({ name: `集成员工 ${suffix}`, projectName: '集成演练' });
  return { employee, handoff: store.createHandoff({ requestId: randomUUID(), goal: `合成目标 ${suffix}`, cardId: card.id, agentId: employee.id }) };
}

class AgentContext {
  constructor() {
    this.hooks = new Map();
    const definitions = new Map();
    this.tools = {
      definitions,
      modeFor: () => 'native',
      register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, scope) { return scope === this.owner ? definitions.get(name) : undefined; },
      owner: null,
    };
  }

  on(name, listener, options = {}) {
    const hooks = this.hooks.get(name) ?? [];
    if (options.prepend) hooks.unshift(listener);
    else hooks.push(listener);
    this.hooks.set(name, hooks);
    return () => {
      const index = hooks.indexOf(listener);
      if (index < 0) return false;
      hooks.splice(index, 1);
      return true;
    };
  }

  waterfall(name, args, terminal) {
    const hooks = [...(this.hooks.get(name) ?? [])];
    const run = (index, currentArgs) => index < hooks.length
      ? hooks[index](...currentArgs, (...nextArgs) => run(index + 1, nextArgs.length ? nextArgs : currentArgs))
      : terminal(...currentArgs);
    return run(0, args);
  }
}

async function waitFor(predicate, describe = () => undefined) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`integrated-runtime-wait-timeout:${JSON.stringify(describe())}`);
}

function heldStream(gate) {
  return { async *[Symbol.asyncIterator]() { yield 'synthetic-chunk'; await gate; } };
}

function routeFor(agent) {
  const assembled = agent.ctx.waterfall('system-prompt/assemble', [{}, {}], async () => ({ variables: { base: 'unchanged' } }));
  return Promise.resolve(assembled).then(async (systemPrompt) => {
    const request = await agent.ctx.waterfall('agent/request', [{ provider: 'global', model: 'default', reasoningEffort: 'inherited', temperature: 0 }], async (value) => value);
    return { systemPrompt, request };
  });
}

afterEach(async () => {
  for (const scheduler of requestSchedulers.splice(0)) await scheduler.dispose();
  for (const executor of executors.splice(0)) await executor.dispose();
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('integrated parallel runtime', () => {
  it('persists two overlapping employees with distinct results while shared LLM streams stay at one', async () => {
    const { store, stateDir } = openStore();
    const first = await createHandoff(store, 'A');
    const second = await createHandoff(store, 'B');
    await store.setExecutionConcurrency(2);

    const agentsBySession = new Map();
    const agents = {
      currentInitiator: () => currentInitiator,
      get: (id) => agentsBySession.get(id),
    };
    let currentInitiator;
    const follows = new Map();
    const prompts = [];
    const sessionController = {
      async create({ sessionId }) {
        const agent = {
          id: sessionId,
          session: { id: sessionId, header: { id: sessionId }, requestHeader: () => null },
          ctx: new AgentContext(),
        };
        agent.ctx.tools.owner = agent;
        agentsBySession.set(sessionId, agent);
        return { sessionId };
      },
      async prompt(request) { prompts.push(request); return { accepted: true }; },
      follow({ address: { sessionId } }, signal) {
        let deliverEvents;
        const events = new Promise((resolve) => { deliverEvents = resolve; });
        follows.set(sessionId, deliverEvents);
        return { async *[Symbol.asyncIterator]() {
          if (signal.aborted) return;
          const abort = () => deliverEvents([]);
          signal.addEventListener('abort', abort, { once: true });
          try {
            for (const event of await events) {
              if (signal.aborted) return;
              yield { type: 'event', event };
            }
          } finally { signal.removeEventListener('abort', abort); }
        } };
      },
      async page() { return { records: [], hasMore: false }; },
      modelCatalog: async () => ({ groups: [
        { id: 'provider-a', name: 'A', models: [{ id: 'model-a', name: 'A' }] },
        { id: 'provider-b', name: 'B', models: [{ id: 'model-b', name: 'B' }] },
      ] }),
    };
    const modelService = createDshAgentModels({ store, getModelCatalog: () => sessionController.modelCatalog() });
    await modelService.setDshAgentModel({ agentId: first.employee.id, expectedSelection: null, selection: { provider: 'provider-a', model: 'model-a' } });
    await modelService.setDshAgentModel({ agentId: second.employee.id, expectedSelection: null, selection: { provider: 'provider-b', model: 'model-b' } });

    let executor;
    const governance = createContextGovernanceService({ store, resolveAgentContext: (request) => executor.resolveAgentContext(request) });
    executor = new HandoffExecutor({ store, sessionController, cwd: path.join(stateDir, 'sessions'), agentRegistry: agents,
      contextGovernance: governance, defineTool: (definition) => definition,
      resolveExecutionModel: modelService.resolveExecutionModel, createUserMessage: (value) => value, boundContextSummary: (value) => value });
    executors.push(executor);

    await Promise.all([executor.start(first.handoff.id), executor.start(second.handoff.id)]);
    await waitFor(() => follows.size === 2 && prompts.length === 2, () => ({
      follows: [...follows.keys()], prompts: prompts.map((request) => request.sessionId),
      executions: [first.handoff.id, second.handoff.id].map((id) => store.getHandoff(id)?.execution),
      watches: [...executor.watches.keys()],
    }));
    expect(executor.watches.size).toBe(2);
    expect(store.getHandoff(first.handoff.id).execution.status).toBe('running');
    expect(store.getHandoff(second.handoff.id).execution.status).toBe('running');

    const firstSession = store.getHandoff(first.handoff.id).execution.sessionId;
    const secondSession = store.getHandoff(second.handoff.id).execution.sessionId;
    const firstAgent = agents.get(firstSession);
    const secondAgent = agents.get(secondSession);
    const [firstRoute, secondRoute] = await Promise.all([routeFor(firstAgent), routeFor(secondAgent)]);
    expect(firstRoute.systemPrompt.variables).toMatchObject({ provider: 'provider-a', model: 'model-a' });
    expect(secondRoute.systemPrompt.variables).toMatchObject({ provider: 'provider-b', model: 'model-b' });
    expect(firstRoute.request).toMatchObject({ provider: 'provider-a', model: 'model-a', temperature: 0 });
    expect(secondRoute.request).toMatchObject({ provider: 'provider-b', model: 'model-b', temperature: 0 });
    expect(firstRoute.request).not.toHaveProperty('reasoningEffort');
    expect(secondRoute.request).not.toHaveProperty('reasoningEffort');

    const llmListeners = new Map();
    const llmContext = {
      inject(_dependencies, callback) {
        const cleanup = callback({ agents });
        return { async dispose() { cleanup?.(); } };
      },
      on(name, listener) {
        llmListeners.set(name, listener);
        return () => llmListeners.delete(name);
      },
    };
    const requestScheduler = installWorkbenchLlmRequestScheduler(llmContext, store, { pool: createRequestSlotPool(1) });
    requestSchedulers.push(requestScheduler);
    const llmStream = llmListeners.get('llm/stream');
    expect(llmStream).toBeTypeOf('function');
    const modelCalls = [];
    let releaseFirstStream;
    let releaseSecondStream;
    const firstGate = new Promise((resolve) => { releaseFirstStream = resolve; });
    const secondGate = new Promise((resolve) => { releaseSecondStream = resolve; });
    const consume = async (stream) => { for await (const _chunk of stream) {} };
    currentInitiator = firstAgent;
    const firstRequest = consume(llmStream({ signal: undefined }, () => {
      modelCalls.push(firstSession);
      return heldStream(firstGate);
    }));
    currentInitiator = null;
    await waitFor(() => modelCalls.length === 1 && requestScheduler.status().active === 1);

    currentInitiator = secondAgent;
    const secondRequest = consume(llmStream({ signal: undefined }, () => {
      modelCalls.push(secondSession);
      return heldStream(secondGate);
    }));
    currentInitiator = null;
    await waitFor(() => requestScheduler.status().queued === 1);
    expect(modelCalls).toEqual([firstSession]);
    expect(executor.watches.size).toBe(2);

    releaseFirstStream();
    await waitFor(() => modelCalls.length === 2 && requestScheduler.status().active === 1);
    expect(executor.watches.size).toBe(2);
    expect(store.getHandoff(first.handoff.id).execution.status).toBe('running');
    expect(store.getHandoff(second.handoff.id).execution.status).toBe('running');
    releaseSecondStream();
    await Promise.all([firstRequest, secondRequest]);
    expect(requestScheduler.status()).toMatchObject({ active: 0, queued: 0, limit: 1 });

    const firstRuntime = governance.get(first.handoff.id);
    const secondRuntime = governance.get(second.handoff.id);
    expect(firstRuntime.runtimeSessions).toEqual([expect.objectContaining({ sessionId: firstSession, stage: 'running' })]);
    expect(secondRuntime.runtimeSessions).toEqual([expect.objectContaining({ sessionId: secondSession, stage: 'running' })]);

    const firstExecution = store.getHandoff(first.handoff.id).execution;
    const secondExecution = store.getHandoff(second.handoff.id).execution;
    expect(firstSession).not.toBe(secondSession);
    expect(firstExecution.requestId).not.toBe(secondExecution.requestId);
    const finish = async (handoff, execution, summary) => {
      const turn = 1;
      follows.get(execution.sessionId)([
        { type: 'turn/start', data: { turn } },
        { type: 'user/message', data: { source: { kind: 'user', rpcId: execution.requestId } } },
        { type: 'assistant/message', data: { turn, message: { content: [
          { type: 'text', text: JSON.stringify({ version: 1, summary, metrics: [] }) },
        ] } } },
        { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
      ]);
      await waitFor(() => store.getHandoff(handoff.id).execution.status === 'completed');
      return store.getHandoff(handoff.id).execution;
    };
    const secondDone = await finish(second.handoff, secondExecution, 'Synthetic B result');
    expect(store.getHandoff(first.handoff.id).execution).toMatchObject({ status: 'running', result: null });
    const firstDone = await finish(first.handoff, firstExecution, 'Synthetic A result');
    await waitFor(() => executor.watches.size === 0);
    expect(modelCalls).toEqual([firstSession, secondSession]);
    const overlap = Math.min(Date.parse(firstDone.completedAt), Date.parse(secondDone.completedAt))
      - Math.max(Date.parse(firstDone.telemetry.requestStartedAt), Date.parse(secondDone.telemetry.requestStartedAt));
    expect(overlap).toBeGreaterThan(0);

    await executor.dispose();
    store.close();
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    for (const [task, completed, summary] of [[first, firstDone, 'Synthetic A result'], [second, secondDone, 'Synthetic B result']]) {
      expect(reopened.getHandoff(task.handoff.id)).toMatchObject({ agentId: task.employee.id, execution: {
        status: 'completed', sessionId: completed.sessionId, requestId: completed.requestId, completedAt: completed.completedAt,
        telemetry: { sessionId: completed.sessionId, requestId: completed.requestId, requestStartedAt: completed.telemetry.requestStartedAt },
        result: { summary },
      } });
      expect(reopened.getAgentSessionState({ employeeId: task.employee.id, taskId: task.handoff.id }))
        .toEqual([expect.objectContaining({ sessionId: completed.sessionId, stage: 'terminal' })]);
    }
    expect(reopened.getExecutionSettings()).toMatchObject({ maxConcurrent: 2, activeCount: 0 });
  });
});
