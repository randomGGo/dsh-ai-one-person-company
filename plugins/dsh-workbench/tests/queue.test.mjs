import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { HandoffScheduler } from '../src/host/scheduler.mjs';

const stores = [];
const temporary = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-queue-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return store;
}

async function createHandoff(store) {
  const card = store.saveCard({ title: '合成队列卡片', projectName: '合成项目', description: '仅测试队列' });
  const agent = await store.createAgent({ name: '合成Agent', description: '执行合成计算', projectName: '合成项目' });
  return store.createHandoff({ requestId: randomUUID(), goal: '完成合成任务', cardId: card.id, agentId: agent.id });
}

async function until(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition-timeout');
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('persistent handoff queue', () => {
  it('starts exactly once when a concurrent reader briefly holds the workbench database', async () => {
    const store = openStore();
    const task = await createHandoff(store);
    const claimed = [];
    const scheduler = new HandoffScheduler({ store, runClaimed: handoff => claimed.push(handoff.id) });
    const reader = new Worker(`
      const { DatabaseSync } = require('node:sqlite');
      const { parentPort, workerData } = require('node:worker_threads');
      const db = new DatabaseSync(workerData, { readOnly: true });
      db.exec('BEGIN');
      db.prepare('SELECT id FROM workbench_handoffs').all();
      parentPort.postMessage('reading');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 350);
    `, { eval: true, workerData: store.databasePath });
    try {
      expect(await once(reader, 'message')).toEqual(['reading']);
      const result = await scheduler.start(task.id);
      expect(result.execution).toMatchObject({ status: 'starting', requestId: expect.any(String), sessionId: expect.any(String) });
      expect(claimed).toEqual([task.id]);
    } finally {
      await reader.terminate();
      scheduler.close();
      await scheduler.idle();
    }
  });

  it('reports a verified pre-queue lock without creating an execution or sending a request', async () => {
    const store = openStore();
    const task = await createHandoff(store);
    const claimed = [];
    const scheduler = new HandoffScheduler({ store, runClaimed: handoff => claimed.push(handoff.id) });
    const reader = new DatabaseSync(store.databasePath, { readOnly: true });
    store.db.exec('PRAGMA busy_timeout = 1');
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT id FROM workbench_handoffs').all();
      await expect(scheduler.start(task.id)).rejects.toThrow('workbench-start-database-busy');
      expect(claimed).toEqual([]);
      expect(store.getHandoff(task.id).execution).toEqual(task.execution);
      reader.exec('COMMIT');
      await scheduler.start(task.id);
      expect(claimed).toEqual([task.id]);
    } finally {
      reader.close();
      scheduler.close();
      await scheduler.idle();
    }
  });

  it('preserves the current claim Host evidence across reopen and never lends it to another request', async () => {
    const store = openStore();
    const task = await createHandoff(store);
    store.queueHandoffExecution(task.id);
    const requestId = randomUUID();
    const claimed = store.claimNextQueuedExecution(requestId, 'synthetic-host-evidence-session', task.id);
    expect(claimed?.execution.status).toBe('starting');
    const evidence = store.inspectTaskExecutionHost(task.id, requestId);
    expect(evidence).toMatchObject({ host: 'same_instance', system: 'same_live_host' });
    expect(store.inspectTaskExecutionHost(task.id, randomUUID())).toMatchObject({ host: 'unknown' });
    expect(claimed.execution.executionHost).toBeUndefined();
    store.close();
    const reopened = new WorkbenchStore(path.dirname(store.databasePath), { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.getHandoff(task.id).execution.status).toBe('interrupted');
    expect(reopened.inspectTaskExecutionHost(task.id, requestId)).toEqual(evidence);
  });

  it('advances FIFO after an ordinary terminal failure and executes each approved request once', async () => {
    const store = openStore();
    const a = await createHandoff(store);
    const b = await createHandoff(store);
    const c = await createHandoff(store);
    const promptIds = new Map();
    const created = [];
    const controller = {
      async create({ sessionId }) { created.push(sessionId); return { sessionId }; },
      async prompt({ sessionId, requestId }) { promptIds.set(sessionId, requestId); return { accepted: true }; },
      async *follow({ address }) {
        const sessionId = address.sessionId;
        const requestId = promptIds.get(sessionId);
        const seq = sessionId === created[0]
          ? [
            { type: 'turn/start', seq: 1, data: { turn: 1 } },
            { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } },
            { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'error', error: { code: 'SYNTHETIC_FAILURE' } } } },
          ]
          : [
            { type: 'turn/start', seq: 1, data: { turn: 1 } },
            { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } },
            { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: '{"version":1,"summary":"完成","metrics":[]}' }] } } },
            { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
          ];
        yield { type: 'snapshot', cursor: seq.at(-1).seq, records: seq.map((event) => ({ event })), hasMore: false };
      },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });

    await Promise.all([executor.start(a.id), executor.start(b.id), executor.start(c.id)]);
    await until(() => ['completed', 'failed'].includes(store.getHandoff(c.id).execution.status));
    expect(store.getHandoff(a.id).execution.status).toBe('failed');
    expect(store.getHandoff(b.id).execution.status).toBe('completed');
    expect(store.getHandoff(c.id).execution.status).toBe('completed');
    expect(created).toHaveLength(3);
    expect(created).toEqual([a, b, c].map(({ id }) => store.getHandoff(id).execution.sessionId));
    expect(new Set([a, b, c].map(({ id }) => store.getHandoff(id).execution.requestId)).size).toBe(3);
    await executor.dispose();
  });

  it('pauses the remaining queue on RATE_LIMIT and resumes only the selected paused item', async () => {
    const store = openStore();
    const a = await createHandoff(store);
    const b = await createHandoff(store);
    const c = await createHandoff(store);
    const promptIds = new Map();
    const created = [];
    const controller = {
      async create({ sessionId }) {
        const claimed = store.listHandoffs().find((handoff) => handoff.execution.sessionId === sessionId);
        expect(claimed.execution.status).toBe('starting');
        expect(claimed.execution.requestId).toBeTruthy();
        created.push(sessionId);
        return { sessionId };
      },
      async prompt({ sessionId, requestId }) { promptIds.set(sessionId, requestId); return { accepted: true }; },
      async *follow({ address }) {
        const sessionId = address.sessionId;
        const requestId = promptIds.get(sessionId);
        const events = sessionId === created[0]
          ? [
            { type: 'turn/start', seq: 1, data: { turn: 1 } },
            { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } },
            { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } },
          ]
          : [
            { type: 'turn/start', seq: 1, data: { turn: 1 } },
            { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } },
            { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: '{"version":1,"summary":"完成","metrics":[]}' }] } } },
            { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
          ];
        yield { type: 'snapshot', cursor: events.at(-1).seq, records: events.map((event) => ({ event })), hasMore: false };
      },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });

    await Promise.all([executor.start(a.id), executor.start(b.id), executor.start(c.id)]);
    await until(() => store.getHandoff(a.id).execution.status === 'failed');
    expect(store.getHandoff(b.id).execution).toMatchObject({ status: 'queued_paused', queue: { state: 'queued_paused' } });
    expect(store.getHandoff(c.id).execution).toMatchObject({ status: 'queued_paused', queue: { state: 'queued_paused' } });

    await executor.start(b.id);
    await until(() => store.getHandoff(b.id).execution.status === 'completed');
    expect(store.getHandoff(c.id).execution).toMatchObject({ status: 'queued_paused', queue: { state: 'queued_paused' } });
    expect(created).toHaveLength(2);
    await executor.dispose();
  });

  it('keeps an uncertain prompt admission interrupted and does not launch the next handoff', async () => {
    const store = openStore();
    const a = await createHandoff(store);
    const b = await createHandoff(store);
    let createCalls = 0;
    let promptCalls = 0;
    const controller = {
      async create({ sessionId }) { createCalls++; return { sessionId }; },
      async prompt() { promptCalls++; throw new Error('ack channel closed'); },
      async *follow(_request, signal) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });

    const result = await executor.start(a.id);
    expect(result.execution).toMatchObject({ status: 'interrupted', sessionId: expect.stringMatching(/^session-/), requestId: expect.any(String) });
    expect(result.execution.error).toContain('不会自动重发');
    await executor.start(b.id);
    expect(store.getHandoff(b.id).execution.status).toBe('queued');
    expect(createCalls).toBe(1);
    expect(promptCalls).toBe(1);
    await executor.dispose();
    expect(store.getHandoff(b.id).execution.status).toBe('queued_paused');
  });

  it('treats a legacy interrupted handoff without a queue row as occupying the slot until refresh reaches terminal', async () => {
    const store = openStore();
    const legacy = await createHandoff(store);
    const next = await createHandoff(store);
    store.claimHandoffExecution(legacy.id, 'legacy-request');
    store.setHandoffSession(legacy.id, 'legacy-session');
    store.markHandoffRunning(legacy.id);
    store.failHandoffExecution(legacy.id, 'Host stopped', 'interrupted');

    let createCalls = 0;
    const controller = {
      async create({ sessionId }) { createCalls++; return { sessionId }; },
      async prompt() { return { accepted: true }; },
      async *follow({ address }) {
        if (address.sessionId === 'legacy-session') {
          const events = [
            { type: 'turn/start', seq: 1, data: { turn: 2 } },
            { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: 'legacy-request' } } },
            { type: 'assistant/message', seq: 3, data: { turn: 2, message: { content: [{ type: 'text', text: '{"version":1,"summary":"追读完成","metrics":[]}' }] } } },
            { type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'completed' } } },
          ];
          yield { type: 'snapshot', cursor: 4, records: events.map((event) => ({ event })), hasMore: false };
        }
      },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });

    await executor.start(next.id);
    expect(createCalls).toBe(0);
    expect(store.claimedHandoffIds()).toContain(legacy.id);
    await executor.refresh(legacy.id);
    await until(() => store.getHandoff(legacy.id).execution.status === 'completed');
    await until(() => createCalls === 1);
    expect(store.getHandoff(legacy.id).execution.requestId).toBe('legacy-request');
    expect(store.getHandoff(next.id).execution.status).toBe('interrupted');
    expect(createCalls).toBe(1);
    await executor.dispose();
  });

  it('keeps saved queues paused after reopen and cancellation never launches a session', async () => {
    const store = openStore();
    const queued = await createHandoff(store);
    const cancelled = await createHandoff(store);
    store.queueHandoffExecution(queued.id);
    store.queueHandoffExecution(cancelled.id);
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = new WorkbenchStore(store.databasePath.replace(/[\\/]dsh-workbench\.sqlite3$/, ''), { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.getHandoff(queued.id).execution.status).toBe('queued_paused');
    expect(reopened.createHandoff({ requestId: queued.requestId, goal: queued.goal, cardId: queued.cardId, agentId: queued.agentId }).execution.status)
      .toBe('queued_paused');
    let calls = 0;
    const controller = {
      async create() { calls++; throw new Error('not expected'); },
      async prompt() { calls++; return { accepted: true }; },
      async *follow() {},
    };
    const executor = new HandoffExecutor({ store: reopened, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    const cancelledResult = await executor.cancelQueued(cancelled.id);
    expect(cancelledResult.execution.status).toBe('cancelled');
    expect(reopened.createHandoff({ requestId: cancelled.requestId, goal: cancelled.goal, cardId: cancelled.cardId, agentId: cancelled.agentId }).execution.status)
      .toBe('cancelled');
    expect((await executor.start(cancelled.id)).execution.status).toBe('cancelled');
    expect(calls).toBe(0);
    await executor.dispose();
  });

  it('pauses unstarted work on dispose and never prompts after a gated create returns', async () => {
    const store = openStore();
    const active = await createHandoff(store);
    const queued = await createHandoff(store);
    let releaseCreate;
    let createEntered;
    const entered = new Promise((resolve) => { createEntered = resolve; });
    const createGate = new Promise((resolve) => { releaseCreate = resolve; });
    let promptCalls = 0;
    const controller = {
      async create({ sessionId }) { createEntered(); await createGate; return { sessionId }; },
      async prompt() { promptCalls++; return { accepted: true }; },
      async *follow() {},
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    const activeStart = executor.start(active.id);
    await entered;
    const queuedStart = executor.start(queued.id);
    const disposing = executor.dispose();
    expect(store.getHandoff(queued.id).execution.status).toBe('queued_paused');
    releaseCreate();
    await Promise.all([activeStart, queuedStart, disposing]);
    expect(store.getHandoff(active.id).execution.status).toBe('interrupted');
    expect(store.getHandoff(queued.id).execution.status).toBe('queued_paused');
    expect(promptCalls).toBe(0);
  });

  it('aborts an ACK wait on dispose even when its follow stream already ended', async () => {
    const store = openStore();
    const active = await createHandoff(store);
    const queued = await createHandoff(store);
    let promptEntered;
    const entered = new Promise((resolve) => { promptEntered = resolve; });
    let createCalls = 0;
    let promptCalls = 0;
    const controller = {
      async create({ sessionId }) { createCalls++; return { sessionId }; },
      async prompt(_request, signal) {
        promptCalls++;
        promptEntered();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      },
      async *follow() {},
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    const activeStart = executor.start(active.id);
    await entered;
    await until(() => executor.watches.size === 0 && store.getHandoff(active.id).execution.status === 'interrupted');
    const queuedStart = executor.start(queued.id);
    await executor.dispose();
    await Promise.all([activeStart, queuedStart]);
    expect(store.getHandoff(active.id).execution.status).toBe('interrupted');
    expect(store.getHandoff(queued.id).execution.status).toBe('queued_paused');
    expect(createCalls).toBe(1);
    expect(promptCalls).toBe(1);
  });
});
