import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';

const stores = [];
const stateDirs = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-session-usage-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return store;
}

function createHandoff(store, cardId, agentId, n) {
  return store.createHandoff({
    requestId: randomUUID(),
    goal: `synthetic goal ${n}`,
    cardId,
    agentId,
  });
}

function assignSession(store, handoff, sessionId, modelSelection = undefined) {
  const requestId = randomUUID();
  expect(store.claimHandoffExecution(handoff.id, requestId).claimed).toBe(true);
  store.setHandoffSession(handoff.id, sessionId);
  if (modelSelection) store.setHandoffExecutionModelSelection(handoff.id, requestId, sessionId, modelSelection);
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('Agent and Session usage records', () => {
  it('projects durable handoff links to multiple sessions and keeps assigned IDs distinct from confirmed creation', async () => {
    const store = openStore();
    const card = store.saveCard({ title: 'synthetic card', projectName: 'synthetic project' });
    const employee = await store.createAgent({ name: 'synthetic employee' });
    const first = createHandoff(store, card.id, employee.id, 1);
    const second = createHandoff(store, card.id, employee.id, 2);
    const reused = createHandoff(store, card.id, employee.id, 3);
    store.setExecutionConcurrency(3);
    assignSession(store, first, 'session-a', { source: 'agent', selection: { provider: 'provider-a', model: 'model-a' } });
    assignSession(store, second, 'session-b');
    assignSession(store, reused, 'session-a', { source: 'dsh-default', selection: null });

    const usages = store.listAgentSessionUsages(employee.id);
    expect(usages).toHaveLength(3);
    expect(usages).toEqual(expect.arrayContaining([
      expect.objectContaining({ employeeId: employee.id, taskId: first.id, sessionId: 'session-a', sessionStatus: 'created', modelSelection: { source: 'agent', selection: { provider: 'provider-a', model: 'model-a' } } }),
      expect.objectContaining({ employeeId: employee.id, taskId: second.id, sessionId: 'session-b', sessionStatus: 'assigned_unverified', modelSelection: null }),
      expect.objectContaining({ employeeId: employee.id, taskId: reused.id, sessionId: 'session-a', sessionStatus: 'created', modelSelection: { source: 'dsh-default', selection: null } }),
    ]));
    expect(usages.filter((usage) => usage.sessionId === 'session-a').map((usage) => usage.taskId).sort()).toEqual([first.id, reused.id].sort());

    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    const workspace = await owner.getWorkspace();
    expect(workspace.agentSessionUsages).toEqual(usages);
    expect(workspace.handoffs.find((handoff) => handoff.id === first.id).agentId).toBe(employee.id);
  });

  it('resolves a governance actor only from the live current initiator and the exact active handoff binding', async () => {
    const store = openStore();
    const card = store.saveCard({ title: 'synthetic card', projectName: 'synthetic project' });
    const employee = await store.createAgent({ name: 'synthetic employee', roleLabel: 'archive_governance' });
    const handoff = createHandoff(store, card.id, employee.id, 1);
    assignSession(store, handoff, 'session-active', { source: 'dsh-default', selection: null });
    store.markHandoffRunning(handoff.id);

    const liveAgent = { id: 'session-active', session: { id: 'session-active' } };
    const executor = new HandoffExecutor({
      store,
      sessionController: {},
      cwd: 'C:\\synthetic',
      agentRegistry: { currentInitiator: () => liveAgent, get: (id) => id === liveAgent.id ? liveAgent : undefined },
    });
    const old = createHandoff(store, card.id, employee.id, 2);
    const otherEmployee = await store.createAgent({ name: 'other synthetic employee' });
    const unrelated = createHandoff(store, card.id, otherEmployee.id, 3);
    const useSession = store.db.prepare(`UPDATE workbench_handoffs SET execution_session_id=?, execution_request_id=?,
      execution_status=?, execution_model_selection_json=? WHERE id=?`);
    useSession.run('session-active', 'old-request', 'completed', '{invalid', old.id);
    useSession.run('other-session', 'other-request', 'running', '{invalid', unrelated.id);
    const result = executor.resolveAgentContext({
      action: 'context-governance-checkpoint',
      handoff: store.getHandoff(handoff.id),
      actorId: 'forged-archive-agent',
      sessionId: 'foreign-session',
      role: 'archive_governance',
    });
    const boundRequestId = store.getHandoff(handoff.id).execution.requestId;
    expect(result).toEqual({ handoffId: handoff.id, taskId: handoff.id, actorId: employee.id, sessionId: 'session-active', requestId: boundRequestId, role: 'executor' });
    useSession.run('session-active', 'other-live-request', 'running', null, unrelated.id);
    expect(() => executor.resolveAgentContext({ action: 'context-governance-checkpoint', handoff }))
      .toThrow('context-governance-agent-task-binding-invalid');
    useSession.run('other-session', 'other-request', 'running', '{invalid', unrelated.id);
    executor.agentRegistry.currentInitiator = () => undefined;
    expect(() => executor.resolveAgentContext({ action: 'context-governance-checkpoint', handoff: store.getHandoff(handoff.id) })).toThrow('context-governance-agent-context-unavailable');
    executor.agentRegistry.currentInitiator = () => liveAgent;
    executor.agentRegistry.get = () => ({ ...liveAgent });
    expect(() => executor.resolveAgentContext({ action: 'context-governance-checkpoint', handoff: store.getHandoff(handoff.id) })).toThrow('context-governance-agent-context-unavailable');
    await executor.dispose();
  });
});
