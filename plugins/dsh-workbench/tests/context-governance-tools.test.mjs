import { afterEach, expect, it } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { createWorkbenchContextGovernanceTools } from '../src/host/context-governance-tools.mjs';
import { createWorkbenchSessionToolGuard, WORKBENCH_SESSION_TOOL_DENIAL } from '../src/host/session-tool-gate.mjs';
import { isNativeToolInvocation, isNativeToolScope } from '../src/host/native-tool-scope.mjs';

const stateDirs = [];
afterEach(() => {
  for (const directory of stateDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function createAgent(sessionId) {
  const definitions = new Map();
  const agent = { id: sessionId, session: { id: sessionId }, ctx: { on() { return () => {}; } } };
  let mode = 'native';
  agent.ctx.tools = {
    modeFor() { return mode; },
    setMode(value) { mode = value; },
    register(definition) {
      if (definitions.has(definition.name)) throw new Error('scoped-tool-conflict');
      definitions.set(definition.name, definition);
      return () => definitions.delete(definition.name);
    },
    get(name, scope) { return scope === agent ? definitions.get(name) : undefined; },
    definitions,
  };
  return agent;
}

it('registers task-scoped native tools, enforces exact identity and CAS, and disposes them with the Session watch', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-context-tools-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  const card = store.saveCard({ title: 'Synthetic card', projectName: 'Synthetic project', description: 'Local test' });
  const agentProfile = await store.createAgent({ name: 'Synthetic employee' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic checkpoint', cardId: card.id, agentId: agentProfile.id });
  const initiators = new AsyncLocalStorage();
  let liveAgent;
  const agentRegistry = {
    get(id) { return id === liveAgent?.id ? liveAgent : undefined; },
    currentInitiator() { return initiators.getStore(); },
    withInitiator(agent, operation) { return initiators.run(agent, operation); },
  };
  let executor;
  const compiledDefinitions = new Map();
  const contextGovernance = createContextGovernanceService({ store, resolveAgentContext: (input) => executor.resolveAgentContext(input) });
  const sessionController = {
    async create({ sessionId }) { liveAgent = createAgent(sessionId); return { sessionId }; },
    async prompt() { return { accepted: true }; },
    async *follow(_request, signal) { await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })); },
    async page() { return { records: [], hasMore: false }; },
  };
  const createExecutor = () => new HandoffExecutor({
    store, sessionController, cwd: 'C:\\synthetic', agentRegistry, contextGovernance,
    defineTool: (definition) => { compiledDefinitions.set(definition.name, definition); return definition; },
  });
  executor = createExecutor();
  const guard = createWorkbenchSessionToolGuard(store, () => false, (exec) => executor.allowsGovernanceToolExecution(exec));
  let managedAgent;
  try {
    await executor.start(handoff.id);
    const save = liveAgent.ctx.tools.get('workbench_save_task_checkpoint', liveAgent);
    const handoffTool = liveAgent.ctx.tools.get('workbench_task_handoff', liveAgent);
    expect(compiledDefinitions.get(save.name).output.schema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(compiledDefinitions.get(handoffTool.name).parameters.operation.enum).toEqual(['read', 'prepare', 'read-resume']);
    expect(compiledDefinitions.get(handoffTool.name).output.schema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(compiledDefinitions.get(handoffTool.name).output.schema.properties.checkpoint).toMatchObject({ type: 'object', additionalProperties: false });
    expect(compiledDefinitions.get(handoffTool.name).output.schema.properties.sessionStatus).toMatchObject({ type: 'object', additionalProperties: false });
    expect(save, JSON.stringify(store.getHandoff(handoff.id).execution)).toBeDefined();
    expect(handoffTool).toBeDefined();
    expect(liveAgent.ctx.tools.get(save.name, {})).toBeUndefined();

    const exec = { name: save.name, agent: liveAgent, signal: new AbortController().signal };
    expect(guard(exec)).toBeUndefined();
    const readBefore = await handoffTool.execute({ operation: 'read' }, { ...exec, name: handoffTool.name });
    expect(readBefore).toMatchObject({ operation: 'read', status: 'read', checkpoint: { stage: '', progress: '' }, sessionStatus: { executionStatus: 'running' } });

    const saved = await save.execute({
      expectedVersion: readBefore.version, stage: 'investigating', progress: 'Synthetic progress', blockers: [], nextStep: 'Continue synthetic task', evidenceRefs: ['synthetic://evidence/1'],
    }, exec);
    expect(saved).toMatchObject({ saved: true, version: readBefore.version + 1, archiveStatus: 'pending' });
    expect(contextGovernance.get(handoff.id)).toMatchObject({ savedBy: { kind: 'agent', actorId: agentProfile.id, sessionId: liveAgent.id }, archiveDisposition: 'required' });
    await expect(save.execute({
      expectedVersion: readBefore.version, stage: 'stale', progress: 'must not overwrite', blockers: [], nextStep: 'none',
    }, exec)).rejects.toThrow('context-governance-version-conflict');
    expect(() => agentRegistry.withInitiator(liveAgent, () => contextGovernance.saveCheckpointAsAgent({
      handoffId: handoff.id, expectedVersion: saved.version, stage: 'forbidden', progress: 'no content', blockers: [], nextStep: 'none', archiveDisposition: 'no-content-change',
    }))).toThrow('context-governance-archive-disposition-forbidden');

    const readAfter = await handoffTool.execute({ operation: 'read' }, { ...exec, name: handoffTool.name });
    expect(readAfter).toMatchObject({ version: saved.version, checkpoint: { progress: 'Synthetic progress', evidenceRefs: ['synthetic://evidence/1'] }, sessionStatus: { runtimeStage: 'running' } });
    const blocked = await handoffTool.execute({ operation: 'prepare', expectedVersion: saved.version }, { ...exec, name: handoffTool.name });
    expect(blocked).toMatchObject({ status: 'blocked', packetVersion: 1, checkpointVersion: saved.version });
    expect(blocked).not.toHaveProperty('checkpoint');

    const ownerReady = contextGovernance.saveCheckpoint({
      handoffId: handoff.id, expectedVersion: saved.version, stage: 'reviewed', progress: 'Synthetic owner disposition', blockers: [], nextStep: 'Ready for handoff',
      archiveDisposition: 'no-content-change',
    });
    const prepared = await handoffTool.execute({ operation: 'prepare', expectedVersion: ownerReady.version }, { ...exec, name: handoffTool.name });
    expect(prepared).toMatchObject({ status: 'ready', packetVersion: 2, checkpointVersion: ownerReady.version });
    expect(prepared).not.toHaveProperty('checkpoint');
    const resumed = await handoffTool.execute({ operation: 'read-resume', packetVersion: prepared.packetVersion, expectedStateVersion: prepared.checkpointVersion }, { ...exec, name: handoffTool.name });
    expect(resumed).toMatchObject({ status: 'ready', checkpoint: { stage: 'reviewed', nextStep: 'Ready for handoff' }, sessionStatus: { sessionId: liveAgent.id, executionStatus: 'running' } });

    managedAgent = liveAgent;
    await executor.dispose();
    expect(managedAgent.ctx.tools.definitions.size).toBe(0);
    executor = createExecutor();
    await executor.refresh(handoff.id);
    const resumedTool = managedAgent.ctx.tools.get('workbench_task_handoff', managedAgent);
    expect(resumedTool).toBeDefined();
    const recoveryRead = await resumedTool.execute({ operation: 'read' }, { ...exec, name: resumedTool.name });
    expect(recoveryRead).toMatchObject({ operation: 'read', sessionStatus: { sessionId: managedAgent.id, executionStatus: 'interrupted' } });
    const resumedSave = managedAgent.ctx.tools.get('workbench_save_task_checkpoint', managedAgent);

    const fakeAgent = { ...managedAgent, session: { ...managedAgent.session }, ctx: managedAgent.ctx };
    expect(guard({ ...exec, agent: fakeAgent })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    const originalDefinition = managedAgent.ctx.tools.definitions.get(resumedSave.name);
    managedAgent.ctx.tools.definitions.set(resumedSave.name, { ...originalDefinition, name: resumedSave.name });
    expect(guard(exec)).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    managedAgent.ctx.tools.definitions.set(resumedSave.name, originalDefinition);
    expect(guard({ ...exec, name: 'read_file' })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    expect(guard({ ...exec, name: 'run_code' })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);

    store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run(randomUUID(), handoff.id);
    expect(guard(exec)).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    const staleAgent = managedAgent;
    liveAgent = createAgent(staleAgent.id);
    expect(guard(exec)).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
  } finally {
    await executor.dispose();
    expect(managedAgent.ctx.tools.definitions.size).toBe(0);
    expect(guard({ name: 'workbench_save_task_checkpoint', agent: managedAgent })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    store.close();
  }
});

it('fails closed for PTC presentation and leaves no scoped registration', async () => {
  const agent = createAgent(`session-${randomUUID()}`);
  agent.ctx.tools.setMode('ptc');
  const manager = createWorkbenchContextGovernanceTools({
    store: { getHandoff() {}, listAgentSessionUsages() {}, getEnabledAgentProfile() {} },
    agentRegistry: { get() { return agent; } },
    contextGovernance: { get() {}, saveCheckpointAsAgent() {}, prepareRotationAsAgent() {}, readResumePacket() {} },
    defineTool: (definition) => definition,
    resolveAgentContext() {},
  });
  expect(() => manager.install(agent, 'handoff-id', 'request-id')).toThrow('workbench-governance-tools-native-mode-required');
  expect(agent.ctx.tools.definitions.size).toBe(0);
});

it('requires the trusted RC5 executor for this agent, even when a nested call or old mode label is present', () => {
  class NativeToolExecutor {}
  class UnknownExecutor extends NativeToolExecutor {}
  const agent = createAgent('rc5-session');
  const tools = agent.ctx.tools;
  const native = new NativeToolExecutor();
  let selected = native;
  tools.selectExecutor = (scope) => {
    expect(scope).toBe(agent);
    if (selected === null) throw new Error('executor-unavailable');
    return selected;
  };
  expect(isNativeToolScope(agent, NativeToolExecutor)).toBe(true);
  expect(isNativeToolInvocation({ agent }, NativeToolExecutor)).toBe(true);
  expect(isNativeToolInvocation({ agent, parent: {} }, NativeToolExecutor)).toBe(false);
  expect(isNativeToolScope(agent)).toBe(false);
  for (const unsupported of [{ constructor: NativeToolExecutor }, new UnknownExecutor(), null]) {
    selected = unsupported;
    expect(isNativeToolScope(agent, NativeToolExecutor)).toBe(false);
  }
});
