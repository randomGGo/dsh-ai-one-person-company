import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
vi.mock('../src/host/index.mjs', () => ({ inject: 'typert sessionController agents' }));
import { inject as workbenchInject } from '../src/host/index.mjs';
import {
  createWorkbenchSessionToolGuard,
  installOptionalWorkbenchSessionToolGate,
  WORKBENCH_SESSION_TOOL_DENIAL,
} from '../src/host/session-tool-gate.mjs';

const stores = [];
const temporary = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-tool-gate-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return store;
}

async function createHandoff(store) {
  const card = store.saveCard({ title: '合成工具门控卡', projectName: '合成项目' });
  const agent = await store.createAgent({ name: '合成工具门控 Agent', projectName: '合成项目' });
  return store.createHandoff({ requestId: randomUUID(), goal: '只用于门控测试', cardId: card.id, agentId: agent.id });
}

function fakeOptionalToolsContext({ available = false, unregister } = {}) {
  let callback;
  let cleanup;
  let guard;
  let preExecute;
  let postExecute;
  let fiberDisposeCalls = 0;
  const ctx = {
    inject(services, apply) {
      expect(services).toEqual(['tools']);
      callback = apply;
      if (available) activate();
      return {
        async dispose() {
          fiberDisposeCalls++;
          const release = cleanup;
          cleanup = null;
          release?.();
        },
      };
    },
  };
  function activate() {
    if (cleanup) return;
    cleanup = callback({ tools: { guard(fn) { guard = fn; return unregister ?? (() => {}); } },
      on(event, fn) {
        if (event === 'tools/pre-execute') { preExecute = fn; return () => { preExecute = undefined; }; }
        expect(event).toBe('tools/post-execute');
        postExecute = fn;
        return () => { postExecute = undefined; };
      } });
  }
  return { ctx, activate, get guard() { return guard; }, get preExecute() { return preExecute; },
    get postExecute() { return postExecute; }, get fiberDisposeCalls() { return fiberDisposeCalls; } };
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('Workbench session tool denial gate', () => {
  it('recognizes historical and current Session IDs from the existing SQLite claim column', async () => {
    const store = openStore();
    const historical = await createHandoff(store);
    store.queueHandoffExecution(historical.id);
    const oldSessionId = `session-${randomUUID()}`;
    expect(store.claimNextQueuedExecution(`request-${randomUUID()}`, oldSessionId, historical.id)?.execution.sessionId).toBe(oldSessionId);
    store.failHandoffExecution(historical.id, '合成历史结束', 'failed');

    const current = await createHandoff(store);
    store.queueHandoffExecution(current.id);
    const currentSessionId = `session-${randomUUID()}`;
    expect(store.claimNextQueuedExecution(`request-${randomUUID()}`, currentSessionId, current.id)?.execution.sessionId).toBe(currentSessionId);
    expect(store.isWorkbenchSession(oldSessionId)).toBe(true);
    expect(store.isWorkbenchSession(currentSessionId)).toBe(true);
    expect(store.isWorkbenchSession(`session-${randomUUID()}`)).toBe(false);
  });

  it('uses only the framework agent Session ID, leaves unbound calls alone, and denies on lookup failure', () => {
    const lookup = vi.fn((sessionId) => sessionId === 'session-workbench');
    const guard = createWorkbenchSessionToolGuard({ isWorkbenchSession: lookup });
    expect(guard({ agent: { session: { id: 'session-workbench' } }, arguments: { sessionId: 'session-other' } })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    expect(guard({ agent: { session: { id: 'session-other' } }, arguments: { sessionId: 'session-workbench' } })).toBeUndefined();
    expect(guard({ agent: {}, arguments: { sessionId: 'session-workbench' } })).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(2);

    const failingGuard = createWorkbenchSessionToolGuard({ isWorkbenchSession() { throw new Error('synthetic lookup failure'); } });
    expect(failingGuard({ agent: { session: { id: 'session-workbench' } } })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    expect(failingGuard({ arguments: { sessionId: 'session-workbench' } })).toBeUndefined();
  });

  it('only lets the injected exact internal-tool predicate pass a bound workbench Session', () => {
    const exec = { name: 'workbench_task_handoff', agent: { session: { id: 'session-workbench' } } };
    const allowTrustedInternal = vi.fn((candidate) => candidate === exec && candidate.name === 'workbench_task_handoff');
    const guard = createWorkbenchSessionToolGuard({ isWorkbenchSession: (id) => id === 'session-workbench' }, () => false, allowTrustedInternal);
    expect(guard(exec)).toBeUndefined();
    expect(guard({ ...exec, name: 'run_code' })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    expect(guard({ agent: { session: { id: 'session-other' } } })).toBeUndefined();
    expect(allowTrustedInternal).toHaveBeenCalledTimes(2);
  });

  it('keeps the main plugin independent of tools availability and prevents stale guards reading a closed store', async () => {
    const store = openStore();
    expect(workbenchInject).toContain('typert');
    expect(workbenchInject).toContain('sessionController');
    expect(workbenchInject).toContain('agents');
    expect(workbenchInject).not.toContain('tools');
    const absent = fakeOptionalToolsContext();
    const gate = installOptionalWorkbenchSessionToolGate(absent.ctx, store);
    expect(absent.guard).toBeUndefined();
    expect(store.isWorkbenchSession('session-unrelated')).toBe(false);
    absent.activate();
    expect(absent.guard({ agent: { session: { id: 'session-unrelated' } } })).toBeUndefined();
    expect(absent.guard({ agent: { session: { id: 'session-unrelated' } }, arguments: { sessionId: 'session-workbench' } })).toBeUndefined();
    await gate.dispose();
    expect(absent.fiberDisposeCalls).toBe(1);

    let staleGuard;
    const unregisterFailure = new Error('synthetic disposer failure');
    const failing = fakeOptionalToolsContext({ available: true, unregister() { throw unregisterFailure; } });
    const failingGate = installOptionalWorkbenchSessionToolGate(failing.ctx, store);
    staleGuard = failing.guard;
    const lookup = vi.spyOn(store, 'isWorkbenchSession');
    await expect(failingGate.dispose()).rejects.toBe(unregisterFailure);
    store.close();
    expect(staleGuard({ agent: { session: { id: 'session-after-close' } } })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    expect(staleGuard({ arguments: { sessionId: 'session-after-close' } })).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    await failingGate.dispose();
    expect(failing.fiberDisposeCalls).toBe(1);
  });

  it('denies an in-flight pre-execute after the optional gate closes during its await', async () => {
    const store = { isWorkbenchSession: () => true };
    const surface = fakeOptionalToolsContext({ available: true });
    let releaseNext;
    const gate = installOptionalWorkbenchSessionToolGate(surface.ctx, store, {
      preExecuteNativeFileTool: vi.fn(async () => null),
    });
    const exec = { name: 'read', agent: { session: { id: 'session-workbench' } }, arguments: { file_path: 'sample.txt' } };
    const inFlight = surface.preExecute(exec, () => new Promise((resolve) => { releaseNext = resolve; }));
    await gate.dispose();
    releaseNext({ kind: 'allow' });
    await expect(inFlight).resolves.toEqual({ kind: 'deny', reason: WORKBENCH_SESSION_TOOL_DENIAL });
  });

  it('denies when the gate closes while native file preflight is awaiting', async () => {
    const store = { isWorkbenchSession: () => true };
    const surface = fakeOptionalToolsContext({ available: true });
    let releasePreflight;
    let enteredPreflight;
    const waitingForPreflight = new Promise((resolve) => { enteredPreflight = resolve; });
    const gate = installOptionalWorkbenchSessionToolGate(surface.ctx, store, {
      preExecuteNativeFileTool: vi.fn(() => new Promise((resolve) => { releasePreflight = resolve; enteredPreflight(); })),
    });
    const exec = { name: 'read', agent: { session: { id: 'session-workbench' } }, arguments: { file_path: 'sample.txt' } };
    const inFlight = surface.preExecute(exec, async () => ({ kind: 'allow' }));
    await waitingForPreflight;
    await gate.dispose();
    releasePreflight(null);
    await expect(inFlight).resolves.toEqual({ kind: 'deny', reason: WORKBENCH_SESSION_TOOL_DENIAL });
  });

  it('rechecks native file results after other post-execute listeners and unregisters on close', async () => {
    const surface = fakeOptionalToolsContext({ available: true });
    const exec = { name: 'read' };
    const untouched = { kind: 'accept', additionalContexts: ['synthetic'] };
    const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'synthetic denial' }] };
    const check = vi.fn((_exec, isClosing) => isClosing() ? blocked : null);
    const gate = installOptionalWorkbenchSessionToolGate(surface.ctx, {}, { postExecuteNativeFileTool: check });
    await expect(surface.postExecute(exec, {}, async () => untouched)).resolves.toBe(untouched);
    expect(check).toHaveBeenLastCalledWith(exec, expect.any(Function));
    let finishNext;
    const pending = surface.postExecute(exec, {}, () => new Promise((resolve) => { finishNext = resolve; }));
    await gate.dispose();
    finishNext(untouched);
    await expect(pending).resolves.toBe(blocked);
    expect(check.mock.lastCall[1]()).toBe(true);
    expect(surface.postExecute).toBeUndefined();
  });
});
