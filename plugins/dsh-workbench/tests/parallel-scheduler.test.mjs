import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { ExecutionConcurrencySettings } from '../src/client/WorkspacePages.jsx';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { HandoffScheduler } from '../src/host/scheduler.mjs';
import { createUpdateMaintenance, readUpdateMaintenanceQueueHandoffs } from '../src/host/update-maintenance.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';

const stores = [];
const stateDirs = [];

function openStore(options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-parallel-scheduler-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, options);
  stores.push(store);
  return { store, stateDir };
}

async function createHandoff(store, suffix) {
  const card = store.saveCard({ title: `合成并发卡 ${suffix}`, projectName: '合成并发项目' });
  const agent = await store.createAgent({ name: `合成并发 Agent ${suffix}`, projectName: '合成并发项目' });
  return store.createHandoff({ requestId: randomUUID(), goal: `合成并发目标 ${suffix}`, cardId: card.id, agentId: agent.id });
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('synthetic-wait-timeout');
}

function controlledStream(signal) {
  const queue = [];
  const waiters = [];
  let ended = false;
  const end = () => {
    ended = true;
    while (waiters.length) waiters.shift()({ done: true });
  };
  const next = () => {
    if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
    if (ended || signal.aborted) return Promise.resolve({ done: true });
    return new Promise((resolve) => waiters.push(resolve));
  };
  return {
    push(value) {
      if (ended) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value, done: false });
      else queue.push(value);
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next,
          return() { end(); return Promise.resolve({ done: true }); },
        };
      },
    },
  };
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('managed task concurrency', () => {
  it('persists a positive safe concurrency setting, exposes it to Owner, and renders the setting control', async () => {
    const { store, stateDir } = openStore();
    expect(store.getExecutionSettings()).toEqual({ maxConcurrent: 1, activeCount: 0, parkedCount: 0 });
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2']) {
      expect(() => store.setExecutionConcurrency(value)).toThrow('invalid-execution-concurrency');
    }
    const executor = new HandoffExecutor({ store, sessionController: {}, cwd: stateDir });
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const guest = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, executor);
    await expect(guest.setExecutionConcurrency({ maxConcurrent: 2 })).rejects.toThrow('owner-required');
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, executor);
    await expect(owner.setExecutionConcurrency({ maxConcurrent: 2, unexpected: true })).rejects.toThrow('invalid-execution-concurrency');
    expect(await owner.setExecutionConcurrency({ maxConcurrent: 3 })).toEqual({ maxConcurrent: 3, activeCount: 0, parkedCount: 0 });
    expect((await owner.getWorkspace()).executionSettings).toEqual({ maxConcurrent: 3, activeCount: 0, parkedCount: 0 });
    const markup = renderToStaticMarkup(React.createElement(ExecutionConcurrencySettings, {
      adapter: { setExecutionConcurrency() {} }, settings: { maxConcurrent: 3 }, onSave() {},
    }));
    expect(markup).toContain('id="workbench-execution-concurrency"');
    expect(markup).toContain('value="3"');
    expect(markup).toContain('AI 每次仍只处理 1 个请求');
    expect(markup).toContain('这不是用量或费用上限');
    const unsupported = renderToStaticMarkup(React.createElement(ExecutionConcurrencySettings, {
      adapter: { setExecutionConcurrency() {} }, onSave() {},
    }));
    expect(unsupported).not.toContain('<form');
    expect(unsupported).toContain('当前没有可编辑的调度设置');
    await executor.dispose();
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(reopened.getExecutionSettings()).toEqual({ maxConcurrent: 3, activeCount: 0, parkedCount: 0 });
  });

  it('advances two fake Sessions together, holds a third queued, and applies a downshift only after active work ends', async () => {
    const { store, stateDir } = openStore({ syntheticExecutionIsolation: () => true });
    const handoffs = await Promise.all(['one', 'two', 'three', 'four'].map((suffix) => createHandoff(store, suffix)));
    const creates = [];
    const prompts = [];
    const streams = new Map();
    const sessionController = {
      async create({ sessionId }) { creates.push(sessionId); return { sessionId }; },
      async prompt({ sessionId, requestId }) { prompts.push({ sessionId, requestId }); return { accepted: true }; },
      follow({ address: { sessionId } }, signal) {
        const stream = controlledStream(signal);
        streams.set(sessionId, stream);
        return stream.iterable;
      },
      async page() { return { records: [], hasMore: false }; },
    };
    const maintenance = createUpdateMaintenance();
    const terminal = Promise.withResolvers();
    const executor = new HandoffExecutor({ store, maintenance, sessionController, cwd: path.join(stateDir, 'sessions'),
      onHandoffTerminal: (handoffId) => handoffId === handoffs[1].id ? terminal.promise : undefined });
    await executor.setExecutionConcurrency(2);
    const firstStart = executor.start(handoffs[0].id);
    const secondStart = executor.start(handoffs[1].id);
    await waitFor(() => streams.size === 2 && prompts.length === 2);
    await Promise.all([firstStart, secondStart]);
    expect(creates).toHaveLength(2);
    expect(executor.watches.size).toBe(2);

    const third = await executor.start(handoffs[2].id);
    expect(third.execution).toMatchObject({ status: 'queued', queue: { state: 'queued' } });
    expect(creates).toHaveLength(2);
    await executor.cancelQueued(handoffs[2].id);
    const fourth = await executor.start(handoffs[3].id);
    expect(fourth.execution).toMatchObject({ status: 'queued', queue: { state: 'queued' } });
    await executor.setExecutionConcurrency(1);
    expect(executor.watches.size).toBe(2);
    expect(creates).toHaveLength(2);

    const finish = async (handoff) => {
      const current = store.getHandoff(handoff.id);
      const stream = streams.get(current.execution.sessionId);
      const requestId = current.execution.requestId;
      const events = [
        { type: 'turn/start', data: { turn: 'synthetic-turn' } },
        { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } },
        { type: 'assistant/message', data: { turn: 'synthetic-turn', message: { content: [{ type: 'text', text: '{"version":1,"summary":"合成完成","metrics":[]}' }] } } },
        { type: 'turn/end', data: { turn: 'synthetic-turn', reason: { kind: 'completed' } } },
      ];
      for (const event of events) stream.push({ type: 'event', event });
      await waitFor(() => store.getHandoff(handoff.id).execution.status === 'completed');
    };

    await finish(handoffs[0]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.getHandoff(handoffs[3].id).execution.queue.state).toBe('queued');
    expect(creates).toHaveLength(2);
    const operationId = randomUUID();
    maintenance.begin(operationId);
    expect(executor.getUpdateMaintenanceActivity()).toMatchObject({ watches: 1, hasQueuedHandoffs: true });
    expect(readUpdateMaintenanceQueueHandoffs(store.db)).toEqual([{
      handoffId: handoffs[3].id, cardId: handoffs[3].cardId, queueSeq: fourth.execution.queue.seq, requestedAt: fourth.execution.queue.requestedAt,
      queueState: 'queued', executionStatus: 'pending',
      notStartedEvidence: { noSession: true, noRequest: true, noSourceRequest: true, noPromptIntent: true },
    }]);
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, executor, null, null, null, maintenance);
    const blockers = owner.updateMaintenanceStatus().execution.queuedHandoffs;
    expect(blockers[0].handoffId).toBe(handoffs[3].id);
    expect(store.getHandoff(blockers[0].handoffId).id).toBe(handoffs[3].id);
    const duringMaintenance = await createHandoff(store, 'maintenance');
    expect(() => executor.start(duringMaintenance.id)).toThrow('workbench-update-maintenance-active');
    expect(store.getHandoff(duringMaintenance.id).execution.status).toBe('pending');
    await finish(handoffs[1]);
    await waitFor(() => executor.getUpdateMaintenanceActivity().watches === 0);
    expect(executor.getUpdateMaintenanceActivity().operations).toBeGreaterThan(0);
    terminal.resolve();
    await waitFor(() => executor.getUpdateMaintenanceActivity().operations === 0);
    expect(store.getHandoff(handoffs[3].id).execution.queue.state).toBe('queued');
    expect(creates).toHaveLength(2);
    maintenance.end(operationId);
    expect(owner.updateMaintenanceStatus()).toMatchObject({
      active: false, queuedHandoffs: [{ handoffId: handoffs[3].id, cardId: handoffs[3].cardId }],
    });
    await executor.resumeAfterUpdateMaintenance();
    await waitFor(() => creates.length === 3 && streams.size === 3);
    expect(prompts).toHaveLength(3);
    expect(store.getHandoff(handoffs[2].id).execution.queue.state).toBe('cancelled');
    await finish(handoffs[3]);
    await waitFor(() => executor.watches.size === 0);
    await executor.dispose();
  });

  it('lists an interrupted claimed task for review without treating a running task as paused', async () => {
    const { store } = openStore({ syntheticExecutionIsolation: () => true });
    store.setExecutionConcurrency(2);
    const running = await createHandoff(store, 'maintenance-running');
    const interrupted = await createHandoff(store, 'maintenance-interrupted');
    store.queueHandoffExecution(running.id);
    store.queueHandoffExecution(interrupted.id);
    expect(store.claimNextQueuedExecution(randomUUID(), randomUUID(), running.id)?.id).toBe(running.id);
    store.markHandoffRunning(running.id);
    expect(store.claimNextQueuedExecution(randomUUID(), randomUUID(), interrupted.id)?.id).toBe(interrupted.id);
    store.failHandoffExecution(interrupted.id, 'synthetic-interruption', 'interrupted');

    expect(readUpdateMaintenanceQueueHandoffs(store.db)).toEqual([expect.objectContaining({
      handoffId: interrupted.id, cardId: interrupted.cardId, queueState: 'claimed', executionStatus: 'interrupted',
    })]);
  });

  it('reports why the scheduler stopped on the bound queue head and clears obsolete evidence', async () => {
    const { store } = openStore({ syntheticExecutionIsolation: () => true });
    const running = await createHandoff(store, 'running-at-capacity');
    const waiting = await createHandoff(store, 'waiting-for-host');
    let nativeReady = true;
    const launched = [];
    const scheduler = new HandoffScheduler({ store, canStart: () => nativeReady,
      runClaimed: async (task) => { launched.push(task.id); store.markHandoffRunning(task.id); } });
    try {
      class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
      const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
      const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } },
        store, { getExecutionQueueWait: () => scheduler.getExecutionQueueWait() });
      await scheduler.start(running.id);
      nativeReady = false;
      const queued = await scheduler.start(waiting.id);
      const initial = await owner.getWorkspace();
      const expected = { handoffId: waiting.id, queueSeq: queued.execution.queue.seq, requestedAt: queued.execution.queue.requestedAt };
      expect(initial.executionQueueWait).toEqual({ ...expected, reason: 'native-not-ready', checkedAt: expect.any(String) });
      expect(Date.parse(initial.executionQueueWait.checkedAt)).toBeGreaterThanOrEqual(Date.parse(expected.requestedAt));
      expect(owner.getWorkspaceData({ bridge: true })).not.toHaveProperty('executionQueueWait');
      const before = owner.workspaceDatabaseVersion();
      nativeReady = true;
      await scheduler.pump();
      expect(owner.workspaceDatabaseVersion()).toBe(before);
      const next = await owner.getWorkspaceRefresh({ revision: initial.workspaceRevision });
      expect(next.executionQueueWait).toEqual({ ...expected, reason: 'worker-slot-full', checkedAt: expect.any(String) });
      expect(next.workspaceRevision).not.toBe(initial.workspaceRevision);
      expect(launched).toEqual([running.id]);
      store.db.prepare("UPDATE workbench_execution_queue SET requested_at=? WHERE handoff_id=?")
        .run('2026-11-27T01:02:03.000Z', waiting.id);
      expect(scheduler.getExecutionQueueWait()).toBeNull();
      await scheduler.pump();
      expect(scheduler.getExecutionQueueWait()?.requestedAt).toBe('2026-11-27T01:02:03.000Z');
      store.cancelQueuedHandoff(waiting.id);
      expect(scheduler.getExecutionQueueWait()).toBeNull();
      expect((await owner.getWorkspace()).executionQueueWait).toBeNull();
      expect(store.getHandoff(waiting.id).execution).toMatchObject({ status: 'cancelled', sessionId: null });
    } finally {
      scheduler.close();
      await scheduler.idle();
    }
  });

  it('enforces the persisted cap in the claim transaction across two schedulers sharing one Store', async () => {
    const { store } = openStore({ syntheticExecutionIsolation: () => true });
    const first = await createHandoff(store, 'claim-one');
    const second = await createHandoff(store, 'claim-two');
    let releaseFirst;
    const held = new Promise((resolve) => { releaseFirst = resolve; });
    const launches = [];
    const runClaimed = async (handoff) => {
      launches.push(handoff.id);
      store.markHandoffRunning(handoff.id);
      if (handoff.id === first.id) await held;
    };
    const schedulerA = new HandoffScheduler({ store, runClaimed });
    const schedulerB = new HandoffScheduler({ store, runClaimed });
    const firstStart = schedulerA.start(first.id);
    const secondStart = schedulerB.start(second.id);
    await waitFor(() => launches.includes(first.id));
    await secondStart;
    expect(launches).toEqual([first.id]);
    expect(store.getHandoff(second.id).execution).toMatchObject({ status: 'queued', queue: { state: 'queued' } });
    expect(store.claimNextQueuedExecution('synthetic-direct-claim', 'synthetic-direct-session', second.id)).toBeNull();
    expect(store.getHandoff(second.id).execution.status).toBe('queued');
    expect(store.claimHandoffExecution(second.id, 'synthetic-legacy-direct-claim').claimed).toBe(false);

    store.failHandoffExecution(first.id, 'synthetic terminal', 'failed');
    await schedulerA.terminal(first.id);
    releaseFirst();
    await firstStart;
    await schedulerB.pump();
    await waitFor(() => launches.includes(second.id));
    store.failHandoffExecution(second.id, 'synthetic terminal', 'failed');
    await schedulerB.terminal(second.id);
    await schedulerA.close();
    await schedulerB.close();
    await Promise.all([schedulerA.idle(), schedulerB.idle()]);
  });

  it('migrates the old one-claim index and counts an interrupted Session after Store reopen', async () => {
    const { store, stateDir } = openStore({ syntheticExecutionIsolation: () => true });
    await store.setExecutionConcurrency(2);
    const first = await createHandoff(store, 'restart-one');
    const second = await createHandoff(store, 'restart-two');
    store.queueHandoffExecution(first.id);
    store.queueHandoffExecution(second.id);
    store.db.exec("CREATE UNIQUE INDEX idx_workbench_execution_queue_single_claim ON workbench_execution_queue(state) WHERE state='claimed'");
    const firstClaim = store.claimNextQueuedExecution('synthetic-restart-request', 'synthetic-restart-session', first.id);
    expect(firstClaim.execution.status).toBe('starting');
    store.markHandoffRunning(first.id);
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.getExecutionSettings()).toEqual({ maxConcurrent: 2, activeCount: 1, parkedCount: 0 });
    expect(reopened.getHandoff(first.id).execution.status).toBe('interrupted');
    expect(reopened.getHandoff(second.id).execution.queue.state).toBe('queued_paused');
    expect(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_workbench_execution_queue_single_claim'").get()).toBeUndefined();
    reopened.queueHandoffExecution(second.id);
    expect(reopened.claimNextQueuedExecution('synthetic-restart-request-two', 'synthetic-restart-session-two', second.id)).toMatchObject({ id: second.id });

    reopened.setExecutionConcurrency(1);
    const third = await createHandoff(reopened, 'restart-three');
    reopened.queueHandoffExecution(third.id);
    expect(reopened.claimNextQueuedExecution('synthetic-restart-request-three', 'synthetic-restart-session-three', third.id)).toBeNull();
  });

  it('keeps ordinary new execution rejected without isolation proof and waits for a slow create to settle before close', async () => {
    const { store, stateDir } = openStore();
    const handoff = await createHandoff(store, 'default-denied');
    const ordinaryCalls = { create: 0 };
    const executor = new HandoffExecutor({ store, sessionController: { async create() { ordinaryCalls.create++; return {}; } }, cwd: stateDir });
    await expect(executor.start(handoff.id)).rejects.toThrow('execution-isolation-unverified');
    expect(ordinaryCalls.create).toBe(0);
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'pending', queue: null });
    await executor.dispose();

    const isolated = openStore({ syntheticExecutionIsolation: () => true });
    const slowHandoff = await createHandoff(isolated.store, 'slow-create');
    let resolveCreate;
    const createPending = new Promise((resolve) => { resolveCreate = resolve; });
    const slowExecutor = new HandoffExecutor({ store: isolated.store, sessionController: { async create() { await createPending; return {}; } }, cwd: isolated.stateDir });
    const start = slowExecutor.start(slowHandoff.id);
    await waitFor(() => isolated.store.getHandoff(slowHandoff.id).execution.status === 'starting');
    let disposed = false;
    const dispose = slowExecutor.dispose().then(() => { disposed = true; });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(disposed).toBe(false);
    resolveCreate();
    await Promise.all([start, dispose]);
    expect(isolated.store.getHandoff(slowHandoff.id).execution.status).toBe('interrupted');
    isolated.store.close();
    stores.splice(stores.indexOf(isolated.store), 1);
  });
});
