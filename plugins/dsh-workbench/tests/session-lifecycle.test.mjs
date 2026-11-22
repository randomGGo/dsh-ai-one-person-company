import { afterEach, expect, it } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { SessionLifecycle } from '../src/host/session-lifecycle.mjs';
import { loadTaskResumeContext } from '../src/host/context-loader.mjs';

const stateDirs = [];
const stores = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const directory of stateDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function createAgent(sessionId) {
  const definitions = new Map();
  const agent = { id: sessionId, session: { id: sessionId, requestHeader: () => ({ config: { provider: 'synthetic', model: 'fixed' } }) }, ctx: { on() { return () => {}; } } };
  agent.ctx.tools = {
    modeFor: () => 'native',
    register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
    get(name, scope) { return scope === agent ? definitions.get(name) : undefined; },
  };
  return agent;
}

it('loads the approved archive summary and evidence into the scoped resume prompt', () => {
  const prompt = loadTaskResumeContext({ handoff: { id: 'task-1', snapshot: { goal: 'goal', agent: { name: 'employee', description: 'role' },
    card: { title: 'card', projectName: 'project', description: 'scope', metrics: [] } } },
  packet: { status: 'ready', handoffId: 'task-1', executionBinding: { sessionId: 'session-old' },
    checkpoint: { stage: 'work', progress: 'checkpoint', blockers: [], nextStep: 'continue', evidenceRefs: ['evidence://checkpoint'] },
    archive: { archiveSummary: 'Recovered stage record', archiveEvidenceRefs: ['dsh-session:old:compaction/start:9'] } },
  fromSessionId: 'session-old', toSessionId: 'session-new' });
  expect(prompt).toContain('档案阶段摘要（经档案岗核对）：Recovered stage record');
  expect(prompt).toContain('档案证据引用：["dsh-session:old:compaction/start:9"]');
  expect(prompt).toContain('只返回一个 JSON 对象');
});

it('rotates after terminal evidence only, reads back the real packet, and resumes through the new native session', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-session-lifecycle-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic card', projectName: 'Synthetic project', description: 'Only current task evidence' });
  const metric = store.saveMetric({ cardId: card.id, name: 'Count', value: null, unit: 'items', period: 'today', sourceLabel: 'synthetic input' });
  const employee = await store.createAgent({ name: 'Synthetic employee', instructions: 'Use task scoped evidence only.' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Continue a synthetic task in a new session', cardId: card.id, agentId: employee.id });
  const initiators = new AsyncLocalStorage();
  const agents = new Map();
  const agentRegistry = {
    get: (id) => agents.get(id),
    currentInitiator: () => initiators.getStore(),
    withInitiator: (agent, operation) => initiators.run(agent, operation),
  };
  let executor;
  let promptCount = 0;
  let oldSessionId;
  const sessionController = {
    async create({ sessionId }) {
      agents.set(sessionId, createAgent(sessionId));
      if (!oldSessionId) oldSessionId = sessionId;
      return { sessionId };
    },
    async prompt({ sessionId, requestId, content }) {
      promptCount++;
      const agent = agents.get(sessionId);
      if (promptCount === 1) {
        const requestSwitch = agent.ctx.tools.get('workbench_request_session_switch', agent);
        await agentRegistry.withInitiator(agent, async () => {
          const state = store.getAgentSessionState({ employeeId: employee.id, taskId: handoff.id }).find((item) => item.isCurrent);
          const intent = await requestSwitch.execute({ expectedBindingVersion: state.bindingVersion, reason: 'rotate at checkpoint boundary' }, { name: requestSwitch.name, agent });
          expect(intent).toMatchObject({ status: 'requested', expectedBindingVersion: state.bindingVersion });
        });
        expect(content[0].text).toContain('Continue a synthetic task');
      } else {
        expect(content[0].text).toContain(`旧会话：${oldSessionId}`);
        expect(content[0].text).toContain(`当前会话：${sessionId}`);
        expect(content[0].text).toContain('Checked the supplied values.');
        expect(content[0].text).toContain('synthetic://task/one');
        expect(content[0].text).toContain('只返回一个 JSON 对象');
        expect(content[0].text).toContain('已有指标ID');
      }
      return { accepted: true, requestId };
    },
    async *follow({ address }) {
      const sessionId = address.sessionId;
      await new Promise((resolve) => setImmediate(resolve));
      const requestId = store.getHandoff(handoff.id).execution.requestId;
      const answer = JSON.stringify({ version: 1, summary: `verified in ${sessionId}`, metrics: [{ id: metric.metrics[0].id, value: 2, period: 'today' }] });
      const events = [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'run' }] } },
        { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: answer }] } } },
        { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
      ];
      for (const event of events) yield { type: 'event', event };
    },
    async page() { return { records: [], hasMore: false }; },
  };
  const contextGovernance = createContextGovernanceService({
    store,
    archiveMaintenance: { async getOwnerView(id) { return { id, status: 'written', currentMatchesProposal: true, proposalDigest: 'synthetic-digest', sourceId: handoff.id }; } },
    resolveAgentContext: (input) => executor.resolveAgentContext(input),
  });
  contextGovernance.saveCheckpoint({ handoffId: handoff.id, expectedVersion: 0, stage: 'analysis', progress: 'Checked the supplied values.',
    blockers: [], nextStep: 'Verify the final calculation.', evidenceRefs: ['synthetic://task/one'], archiveDisposition: 'no-content-change' });
  executor = new HandoffExecutor({ store, sessionController, cwd: stateDir, agentRegistry, contextGovernance,
    defineTool: (definition) => definition,
    verifyResumePacketForTransition: async (handoffId) => ({ status: 'ready', transitionVerified: true,
      summaryDigest: store.getAgentSessionSwitchRequests({ taskId: handoffId })[0]?.resumePacket?.summaryDigest }) });

  await executor.start(handoff.id);
  for (let index = 0; index < 10 && store.getHandoff(handoff.id).execution.status !== 'completed'; index++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const completed = store.getHandoff(handoff.id);
  expect(promptCount).toBe(2);
  expect(completed.execution.status).toBe('completed');
  expect(completed.execution.result.summary).toContain('verified in session-');
  const sessions = store.getAgentSessionState({ employeeId: employee.id, taskId: handoff.id });
  expect(sessions).toHaveLength(2);
  expect(sessions.find((item) => item.sessionId === oldSessionId)).toMatchObject({ stage: 'idle', isCurrent: false });
  expect(sessions.find((item) => item.sessionId === completed.execution.sessionId)).toMatchObject({ stage: 'terminal', isCurrent: true, bindingVersion: 2 });
  const intent = store.getAgentSessionSwitchRequests({ taskId: handoff.id })[0];
  expect(intent).toMatchObject({ status: 'completed', fromSessionId: oldSessionId, targetSessionId: completed.execution.sessionId });
  expect(store.isWorkbenchSession(oldSessionId)).toBe(true);
  await executor.dispose();
});

it('keeps session bindings task scoped and uses compare and swap for current session selection', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-session-binding-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic', projectName: 'Synthetic', description: 'Synthetic only' });
  const employee = await store.createAgent({ name: 'Synthetic employee' });
  const one = store.createHandoff({ requestId: randomUUID(), goal: 'one', cardId: card.id, agentId: employee.id });
  const two = store.createHandoff({ requestId: randomUUID(), goal: 'two', cardId: card.id, agentId: employee.id });
  const modelSelection = { source: 'agent', selection: { provider: 'synthetic', model: 'fixed' } };
  const scopeDigest = 'a'.repeat(64);
  store.recordAgentSession({ employeeId: employee.id, taskId: one.id, sessionId: 'session-one', scopeDigest, modelSelection });
  store.recordAgentSession({ employeeId: employee.id, taskId: two.id, sessionId: 'session-two', scopeDigest, modelSelection });
  expect(store.getAgentSessionState({ employeeId: employee.id }).map((item) => item.taskId).sort()).toEqual([one.id, two.id].sort());
  expect(() => store.compareAndSwapAgentSessionBinding({ employeeId: employee.id, taskId: two.id, expectedVersion: 1, sessionId: 'session-one' }))
    .toThrow('agent-session-binding-scope-mismatch');
  expect(() => store.compareAndSwapAgentSessionBinding({ employeeId: employee.id, taskId: one.id, expectedVersion: 0, sessionId: 'session-one' }))
    .toThrow('agent-session-binding-conflict');
});

it('blocks before the resume prompt when checkpoint state changes while DSH creates the next blank session', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-session-race-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic race', projectName: 'Synthetic', description: 'Synthetic only' });
  const employee = await store.createAgent({ name: 'Synthetic employee' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Rotate with versioned checkpoint', cardId: card.id, agentId: employee.id });
  const initiators = new AsyncLocalStorage();
  const agents = new Map();
  const agentRegistry = { get: (id) => agents.get(id), currentInitiator: () => initiators.getStore(), withInitiator: (agent, run) => initiators.run(agent, run) };
  let executor;
  let contextGovernance;
  let createCount = 0;
  let promptCount = 0;
  let currentRequestId;
  const controller = {
    async create({ sessionId }) {
      createCount++;
      agents.set(sessionId, createAgent(sessionId));
      if (createCount === 2) {
        const current = contextGovernance.get(handoff.id);
        contextGovernance.saveCheckpoint({ handoffId: handoff.id, expectedVersion: current.version, stage: 'changed during create', progress: 'new owner checkpoint',
          blockers: [], nextStep: 'recheck', archiveDisposition: 'no-content-change' });
      }
      return { sessionId };
    },
    async prompt({ sessionId, requestId }) {
      promptCount++;
      currentRequestId = requestId;
      if (promptCount === 1) {
        const agent = agents.get(sessionId);
        const tool = agent.ctx.tools.get('workbench_request_session_switch', agent);
        const binding = store.getAgentSessionState({ employeeId: employee.id, taskId: handoff.id }).find((item) => item.isCurrent);
        await agentRegistry.withInitiator(agent, () => tool.execute({ expectedBindingVersion: binding.bindingVersion, reason: 'race check' }, { name: tool.name, agent }));
      } else throw new Error('unexpected-resume-prompt');
      return { accepted: true };
    },
    async *follow({ address }) {
      await new Promise((resolve) => setImmediate(resolve));
      const events = [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: currentRequestId }, content: [] } },
        { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: '{"version":1,"summary":"ignored","metrics":[]}' }] } } },
        { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
      ];
      for (const event of events) yield { type: 'event', event };
    },
    async page() { return { records: [], hasMore: false }; },
  };
  contextGovernance = createContextGovernanceService({ store,
    archiveMaintenance: { async getOwnerView(id) { return { id, status: 'written', currentMatchesProposal: true, proposalDigest: 'digest', sourceId: handoff.id }; } },
    resolveAgentContext: (input) => executor.resolveAgentContext(input) });
  contextGovernance.saveCheckpoint({ handoffId: handoff.id, expectedVersion: 0, stage: 'analysis', progress: 'old checkpoint',
    blockers: [], nextStep: 'continue', evidenceRefs: ['synthetic://old'], archiveDisposition: 'no-content-change' });
  executor = new HandoffExecutor({ store, sessionController: controller, cwd: stateDir, agentRegistry, contextGovernance, defineTool: (definition) => definition });

  await executor.start(handoff.id);
  for (let index = 0; index < 10 && store.getHandoff(handoff.id).execution.status !== 'interrupted'; index++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(promptCount).toBe(1);
  expect(store.getHandoff(handoff.id).execution.status).toBe('interrupted');
  expect(store.getAgentSessionState({ employeeId: employee.id, taskId: handoff.id })).toHaveLength(1);
  expect(store.getAgentSessionSwitchRequests({ taskId: handoff.id })[0]).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint-changed' });
  await executor.dispose();
});

it('reconciles a terminal stored Session after cold start without creating or resuming an Agent', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-cold-reconcile-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic reconcile', projectName: 'Synthetic', description: 'Read-only history test' });
  const employee = await store.createAgent({ name: 'Synthetic employee' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Reconcile stored result', cardId: card.id, agentId: employee.id });
  store.queueHandoffExecution(handoff.id);
  store.claimNextQueuedExecution(randomUUID(), 'session-cold', handoff.id);
  const running = store.markHandoffRunning(handoff.id);
  store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, sessionId: 'session-cold', scopeDigest: 'c'.repeat(64),
    modelSelection: { source: 'dsh-default', selection: null } });
  store.failHandoffExecution(handoff.id, 'synthetic host restart', 'interrupted');
  const agents = new Map();
  let createCalls = 0;
  let promptCalls = 0;
  let followCalls = 0;
  const sessionController = {
    async create() { createCalls++; throw new Error('cold reconcile must not create'); },
    async prompt() { promptCalls++; throw new Error('cold reconcile must not prompt'); },
    async *follow({ address }) {
      followCalls++;
      const answer = JSON.stringify({ version: 1, summary: 'recovered from saved history', metrics: [] });
      for (const event of [
        { type: 'turn/start', seq: 10, data: { turn: 2 } },
        { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId: running.execution.requestId } } },
        { type: 'assistant/message', seq: 12, data: { turn: 2, message: { content: [{ type: 'text', text: answer }] } } },
        { type: 'turn/end', seq: 13, data: { turn: 2, reason: { kind: 'completed' } } },
      ]) yield { type: 'event', event };
    },
    async page() { return { records: [], hasMore: false }; },
  };
  const agentRegistry = { get: (id) => agents.get(id) };
  const executor = new HandoffExecutor({ store, sessionController, cwd: stateDir, agentRegistry });
  await executor.reconcile(handoff.id);
  for (let index = 0; index < 100 && store.getHandoff(handoff.id).execution.status !== 'completed'; index++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'completed', result: { summary: 'recovered from saved history' } });
  expect({ createCalls, promptCalls, followCalls }).toEqual({ createCalls: 0, promptCalls: 0, followCalls: 1 });
  expect(agents.size).toBe(0);
  await executor.dispose();
});

it('keeps a cold-start reconciliation interrupted when saved history has no explicit turn end', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-cold-unknown-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic incomplete history', projectName: 'Synthetic', description: 'No terminal event' });
  const employee = await store.createAgent({ name: 'Synthetic employee' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Keep uncertain history interrupted', cardId: card.id, agentId: employee.id });
  store.queueHandoffExecution(handoff.id);
  store.claimNextQueuedExecution(randomUUID(), 'session-cold-incomplete', handoff.id);
  const running = store.markHandoffRunning(handoff.id);
  store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, sessionId: 'session-cold-incomplete', scopeDigest: 'd'.repeat(64),
    modelSelection: { source: 'dsh-default', selection: null } });
  store.failHandoffExecution(handoff.id, 'synthetic host restart', 'interrupted');
  let promptCalls = 0;
  const sessionController = {
    async *follow() {
      yield { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } };
      yield { type: 'event', event: { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: running.execution.requestId } } } };
      yield { type: 'event', event: { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: '{"version":1,"summary":"incomplete","metrics":[]}' }] } } } };
    },
    async prompt() { promptCalls++; },
  };
  const executor = new HandoffExecutor({ store, sessionController, cwd: stateDir, agentRegistry: { get: () => undefined } });
  await executor.reconcile(handoff.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(store.getHandoff(handoff.id).execution.status).toBe('interrupted');
  expect(promptCalls).toBe(0);
  await executor.dispose();
});

it('keeps cold terminal history interrupted while required governance remains unresolved', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-cold-governance-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic governed history', projectName: 'Synthetic', description: 'Governance guard test' });
  const employee = await store.createAgent({ name: 'Synthetic employee' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Do not complete before assessment', cardId: card.id, agentId: employee.id });
  store.queueHandoffExecution(handoff.id);
  const claimed = store.claimNextQueuedExecution(randomUUID(), 'session-cold-governed', handoff.id);
  const running = store.markHandoffRunning(handoff.id);
  store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, sessionId: 'session-cold-governed', scopeDigest: 'e'.repeat(64),
    modelSelection: { source: 'dsh-default', selection: null } });
  const contextGovernance = createContextGovernanceService({ store, resolveAgentContext: () => null });
  store.recordAgentSessionGovernanceEvent({ taskId: handoff.id, sessionId: 'session-cold-governed',
    requestId: claimed.execution.requestId, eventType: 'compaction/start', eventSeq: 12 });
  store.failHandoffExecution(handoff.id, 'synthetic restart', 'interrupted');
  let promptCalls = 0;
  let createCalls = 0;
  const sessionController = {
    async create() { createCalls++; throw new Error('cold recovery must not create'); },
    async prompt() { promptCalls++; throw new Error('cold recovery must not prompt'); },
    async *follow() {
      yield { type: 'event', event: { type: 'turn/start', seq: 10, data: { turn: 4 } } };
      yield { type: 'event', event: { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId: running.execution.requestId } } } };
      yield { type: 'event', event: { type: 'compaction/start', seq: 12, data: {} } };
      yield { type: 'event', event: { type: 'assistant/message', seq: 13, data: { turn: 4, message: { content: [{ type: 'text', text: '{"version":1,"summary":"must remain pending","metrics":[]}' }] } } } };
      yield { type: 'event', event: { type: 'turn/end', seq: 14, data: { turn: 4, reason: { kind: 'completed' } } } };
    },
  };
  const executor = new HandoffExecutor({ store, sessionController, cwd: stateDir, contextGovernance,
    defineTool: (definition) => definition, agentRegistry: { get: () => undefined, currentInitiator: () => null } });
  await executor.reconcile(handoff.id);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'interrupted', result: null });
  expect(store.getExecutionSlotPark(handoff.id)).toBeNull();
  expect(store.getExecutionSettings()).toMatchObject({ activeCount: 1, parkedCount: 0 });
  expect({ promptCalls, createCalls }).toEqual({ promptCalls: 0, createCalls: 0 });
  await executor.dispose();
});

it('keeps a blocked compaction switch when an owner-only acknowledgement lacks reviewed history evidence', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-session-retry-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic retry', projectName: 'Synthetic', description: 'No real task content' });
  const metric = store.saveMetric({ cardId: card.id, name: 'Count', value: null, unit: 'items', period: 'today', sourceLabel: 'synthetic' });
  const employee = await store.createAgent({ name: 'Synthetic employee', instructions: 'Use assigned task only.' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Recover after a compaction boundary', cardId: card.id, agentId: employee.id });
  const initiators = new AsyncLocalStorage();
  const agents = new Map();
  const agentRegistry = { get: (id) => agents.get(id), currentInitiator: () => initiators.getStore(),
    withInitiator: (agent, run) => initiators.run(agent, run) };
  let executor;
  let originalSessionId;
  let promptCount = 0;
  const observedRequestIds = [];
  const sessionController = {
    async create({ sessionId }) {
      agents.set(sessionId, createAgent(sessionId));
      originalSessionId ??= sessionId;
      return { sessionId };
    },
    async prompt({ sessionId, requestId, content }) {
      promptCount++;
      if (sessionId !== originalSessionId) {
        expect(content[0].text).toContain('恢复后checkpoint');
      }
      return { accepted: true, requestId };
    },
    async *follow({ address }) {
      await new Promise((resolve) => setImmediate(resolve));
      const requestId = store.getHandoff(handoff.id).execution.requestId;
      observedRequestIds.push({ sessionId: address.sessionId, requestId });
      yield { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } };
      if (address.sessionId === originalSessionId) {
        yield { type: 'event', event: { type: 'compaction/start', seq: 2, data: { turn: 1 } } };
      }
      const answer = JSON.stringify({ version: 1, summary: `continued in ${address.sessionId}`, metrics: [{ id: metric.metrics[0].id, value: 4, period: 'today' }] });
      for (const event of [
        { type: 'user/message', seq: 3, data: { source: { kind: 'user', rpcId: requestId }, content: [] } },
        { type: 'assistant/message', seq: 4, data: { turn: 1, message: { content: [{ type: 'text', text: answer }] } } },
        { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
      ]) yield { type: 'event', event };
    },
    async page() { return { records: [], hasMore: false }; },
  };
  const contextGovernance = createContextGovernanceService({ store,
    archiveMaintenance: { async getOwnerView(id) { return { id, status: 'written', currentMatchesProposal: true,
      proposalDigest: 'synthetic-archive', sourceId: handoff.id, archiveSummary: 'Recovered archived stage.' }; } },
    resolveAgentContext: (input) => executor.resolveAgentContext(input) });
  contextGovernance.saveCheckpoint({ handoffId: handoff.id, expectedVersion: 0, stage: 'working', progress: 'before pressure',
    blockers: [], nextStep: 'continue', evidenceRefs: ['synthetic://before-pressure'], archiveDisposition: 'no-content-change' });
  executor = new HandoffExecutor({ store, sessionController, cwd: stateDir, agentRegistry, contextGovernance,
    defineTool: (definition) => definition,
    verifyResumePacketForTransition: async (taskId) => ({ status: 'ready', transitionVerified: true,
      summaryDigest: store.getAgentSessionSwitchRequests({ taskId })[0]?.resumePacket?.summaryDigest }) });
  const waitFor = async (predicate, diagnostic = () => null) => {
    for (let index = 0; index < 100 && !predicate(); index++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(predicate(), JSON.stringify(diagnostic())).toBe(true);
  };
  await executor.start(handoff.id);
  await waitFor(() => store.getHandoff(handoff.id).execution.status === 'interrupted');
  expect(store.getAgentSessionGovernanceEvents({ taskId: handoff.id, status: 'all' })).toHaveLength(1);
  const firstIntent = store.getAgentSessionSwitchRequests({ taskId: handoff.id })[0];
  expect(firstIntent).toMatchObject({ status: 'blocked', blockedReason: 'session-governance-assessment-pending' });
  const promptsAfterFirstBoundary = promptCount;
  expect(() => store.completeHandoffExecution(handoff.id, originalSessionId, { summary: 'unsafe completion', metrics: [] }))
    .toThrow('execution-session-governance-pending');

  await executor.refresh(handoff.id);
  await waitFor(() => contextGovernance.get(handoff.id).runtimeSessions?.some((item) => item.stage === 'terminal'));
  expect(contextGovernance.get(handoff.id).runtimeSessions).toEqual(expect.arrayContaining([expect.objectContaining({
    sessionId: originalSessionId, requestId: store.getHandoff(handoff.id).execution.requestId, stage: 'terminal',
  })]));
  expect(promptCount).toBe(promptsAfterFirstBoundary);
  expect(store.getAgentSessionSwitchRequests({ taskId: handoff.id })[0]).toMatchObject({ intentId: firstIntent.intentId, status: 'blocked' });
  expect(store.getHandoff(handoff.id).execution.status).toBe('interrupted');

  const event = store.getAgentSessionGovernanceEvents({ taskId: handoff.id, status: 'required' })[0];
  store.acknowledgeSessionGovernanceEvent({ eventId: event.eventId, assessmentId: 'synthetic-archive-assessment' });
  const currentCheckpoint = contextGovernance.get(handoff.id);
  contextGovernance.saveCheckpoint({ handoffId: handoff.id, expectedVersion: currentCheckpoint.version, stage: 'recovered',
    progress: '恢复后checkpoint', blockers: [], nextStep: 'continue after reviewed history',
    evidenceRefs: [event.evidenceRef, 'synthetic://archive-review'], archiveDisposition: 'no-content-change' });

  await executor.refresh(handoff.id);
  await waitFor(() => contextGovernance.get(handoff.id).runtimeSessions?.some((item) => item.stage === 'terminal'));
  expect(promptCount).toBe(promptsAfterFirstBoundary);
  expect(store.getAgentSessionSwitchRequests({ taskId: handoff.id })[0]).toMatchObject({ intentId: firstIntent.intentId, status: 'blocked', blockedReason: 'session-governance-assessment-pending' });
  expect(store.getHandoff(handoff.id).execution.status).toBe('interrupted');
  expect(observedRequestIds.every((item) => item.requestId === observedRequestIds[0]?.requestId)).toBe(true);
  await executor.dispose();
});

it('records the real DSH compaction signal, invalidates prior packets, and blocks switch until archive assessment', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-session-pressure-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  const card = store.saveCard({ title: 'Synthetic compaction', projectName: 'Synthetic', description: 'No real task content' });
  const employee = await store.createAgent({ name: 'Synthetic employee' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic lifecycle evidence', cardId: card.id, agentId: employee.id });
  store.queueHandoffExecution(handoff.id);
  const claimed = store.claimNextQueuedExecution(randomUUID(), 'session-pressure', handoff.id);
  const started = store.markHandoffRunning(handoff.id);
  const session = store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, sessionId: 'session-pressure',
    scopeDigest: 'b'.repeat(64), modelSelection: { source: 'dsh-default', selection: null } });
  const agent = createAgent('session-pressure');
  const agentRegistry = { get: (id) => id === agent.id ? agent : undefined, currentInitiator: () => agent };
  const contextGovernance = createContextGovernanceService({ store, resolveAgentContext: () => null });
  contextGovernance.saveCheckpoint({ handoffId: handoff.id, expectedVersion: 0, stage: 'work', progress: 'old stage',
    blockers: [], nextStep: 'continue', archiveDisposition: 'no-content-change' });
  const priorPacket = await contextGovernance.prepareRotation(handoff.id, 1);
  const lifecycle = new SessionLifecycle({ store, sessionController: { async create() {} }, agentRegistry, contextGovernance });
  const event = lifecycle.recordContextCompaction({ taskId: handoff.id, sessionId: 'session-pressure',
    requestId: started.execution.requestId, eventSeq: 27 });

  expect(event).toMatchObject({ status: 'required', checkpointVersion: 1, evidenceRef: 'dsh-session:session-pressure:compaction/start:27', created: true });
  expect(store.recordAgentSessionGovernanceEvent({ taskId: handoff.id, sessionId: 'session-pressure',
    requestId: started.execution.requestId, eventType: 'compaction/start', eventSeq: 27 })).toMatchObject({ created: false, eventId: event.eventId });
  expect(store.hasRequiredSessionGovernanceEvent('session-pressure')).toBe(true);
  expect(() => store.completeHandoffExecution(handoff.id, 'session-pressure', { summary: 'should remain pending', metrics: [] }))
    .toThrow('execution-session-governance-pending');
  expect(store.getAgentSessionSwitchRequests({ taskId: handoff.id })).toMatchObject([{
    status: 'requested', fromSessionId: 'session-pressure', reason: 'DSH context compaction event 27',
  }]);
  expect(await contextGovernance.readResumePacket(handoff.id, priorPacket.packetVersion, 1)).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint-changed' });
  expect(store.getAgentSessionState({ employeeId: employee.id, taskId: handoff.id }).find((item) => item.isCurrent)).toMatchObject({ sessionId: session[0].sessionId, bindingVersion: 1 });
  expect(claimed.execution.status).toBe('starting');
  const pageArgs = [];
  const historyPages = new Map([
    [28, { hasMore: true, records: [
      { event: { seq: 25, type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: 'target tail' }] } } } },
      { event: { seq: 26, type: 'tool/result', data: { turn: 3, result: 'target tail result' } } },
      { event: { seq: 27, type: 'turn/end', data: { turn: 3 } } },
    ] }],
    [25, { hasMore: true, records: [
      { event: { seq: 22, type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: 'target middle' }] } } } },
      { event: { seq: 23, type: 'tool/result', data: { turn: 3, result: 'target middle result' } } },
      { event: { seq: 24, type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: 'target middle end' }] } } } },
    ] }],
    [22, { hasMore: false, records: [
      { event: { seq: 16, type: 'turn/start', data: { turn: 2 } } },
      { event: { seq: 17, type: 'user/message', data: { turn: 2, source: { kind: 'user', rpcId: 'other-request' } } } },
      { event: { seq: 18, type: 'turn/end', data: { turn: 2 } } },
      { event: { seq: 19, type: 'turn/start', data: { turn: 3 } } },
      { event: { seq: 20, type: 'user/message', data: { turn: 3, source: { kind: 'user', rpcId: started.execution.requestId } } } },
      { event: { seq: 21, type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: 'target start' }] } } } },
    ] }],
  ]);
  const historyController = { async create() {}, async page(input) {
    pageArgs.push(input);
    return historyPages.get(input.beforeSeq) ?? { hasMore: false, records: [] };
  } };
  const unauthorized = new SessionLifecycle({ store, sessionController: historyController, agentRegistry, contextGovernance });
  await expect(unauthorized.readGovernanceHistoryPage({ eventId: event.eventId })).rejects.toThrow('session-governance-history-read-unsupported');
  const authorized = new SessionLifecycle({ store, sessionController: historyController, agentRegistry, contextGovernance,
    authorizeHistoryRead: async ({ event: target }) => ({ role: 'archive_governance', grantId: 'archive-grant-1', contentReadAuthorized: true,
      targetHandoffId: target.handoffId, targetSessionId: target.sessionId }) });
  const history = await authorized.readGovernanceHistoryPage({ eventId: event.eventId, limit: 10 });
  expect(pageArgs[0]).toMatchObject({ address: { kind: 'session', sessionId: 'session-pressure' }, throughSeq: 27, beforeSeq: 28, maxMessages: 10 });
  expect(history.records.map((item) => item.seq)).toEqual([25, 26, 27]);
  expect(history).toMatchObject({ eventId: event.eventId, handoffId: handoff.id, sessionId: 'session-pressure', requestId: started.execution.requestId, grantId: 'archive-grant-1', turnStartIncluded: false, hasMore: true, nextBeforeSeq: 25 });
  const middle = await authorized.readGovernanceHistoryPage({ eventId: event.eventId, beforeSeq: history.nextBeforeSeq, limit: 10 });
  expect(middle.records.map((item) => item.seq)).toEqual([22, 23, 24]);
  expect(middle).toMatchObject({ turnStartIncluded: false, hasMore: true, nextBeforeSeq: 22 });
  const beginning = await authorized.readGovernanceHistoryPage({ eventId: event.eventId, beforeSeq: middle.nextBeforeSeq, limit: 10 });
  expect(beginning.records.map((item) => item.seq)).toEqual([19, 20, 21]);
  expect(beginning).toMatchObject({ turnStartIncluded: true, hasMore: false });
  expect(beginning.nextBeforeSeq).toBeNull();
});
