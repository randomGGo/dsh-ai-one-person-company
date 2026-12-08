import { afterEach, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { SessionLifecycle } from '../src/host/session-lifecycle.mjs';

const stores = [];
const directories = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function openStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-parked-slot-'));
  directories.push(directory);
  const store = new WorkbenchStore(directory, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return store;
}

function nativeAgent(sessionId) {
  const tools = new Map();
  return { id: sessionId, whenIdle: async () => {}, session: { id: sessionId, requestHeader: () => ({ config: {} }) },
    ctx: { on() { return () => {}; }, tools: {
      modeFor: () => 'native', register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); },
      get(name, scope) { return scope?.id === sessionId ? tools.get(name) : undefined; },
    } } };
}

function eventStream(signal) {
  const queue = [];
  const waiters = [];
  let ended = false;
  const close = () => { ended = true; while (waiters.length) waiters.shift()({ done: true }); };
  signal?.addEventListener('abort', close, { once: true });
  return {
    push(value) { const waiter = waiters.shift(); if (waiter) waiter({ value, done: false }); else if (!ended) queue.push(value); },
    iterable: { [Symbol.asyncIterator]() { return { next() {
      if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
      if (ended) return Promise.resolve({ done: true });
      return new Promise((resolve) => waiters.push(resolve));
    }, return() { close(); return Promise.resolve({ done: true }); } }; } },
  };
}

async function waitFor(predicate) {
  for (let i = 0; i < 120; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('synthetic-wait-timeout');
}

async function makeHandoff(store, label) {
  const card = store.saveCard({ title: `Slot ${label}`, projectName: 'Synthetic slot project' });
  const employee = await store.createAgent({ name: `Slot employee ${label}`, projectName: 'Synthetic slot project' });
  return store.createHandoff({ requestId: randomUUID(), goal: `Synthetic task ${label}`, cardId: card.id, agentId: employee.id });
}

it('parks only a terminal quiescent governance wait and atomically reacquires the slot after assessment', async () => {
  const store = openStore();
  createContextGovernanceService({ store });
  const worker = await makeHandoff(store, 'worker');
  const archive = await makeHandoff(store, 'archive');
  const workerSession = 'session-worker';
  store.queueHandoffExecution(worker.id);
  const workerClaim = store.claimNextQueuedExecution('request-worker', workerSession, worker.id);
  expect(workerClaim.execution.status).toBe('starting');
  store.recordAgentSession({ employeeId: worker.agentId, taskId: worker.id, handoffId: worker.id,
    sessionId: workerSession, scopeDigest: 'a'.repeat(64), modelSelection: { source: 'dsh-default', selection: null } });
  store.markHandoffRunning(worker.id);
  const event = store.recordAgentSessionGovernanceEvent({ taskId: worker.id, sessionId: workerSession,
    requestId: 'request-worker', eventType: 'compaction/start', eventSeq: 7 });

  expect(() => store.parkExecutionSlot({ handoffId: worker.id, sessionId: workerSession, requestId: 'request-worker',
    terminalSeq: 9, terminalTurn: 'turn-worker', terminalReason: 'completed', idleConfirmed: false,
    noOtherRequests: true, executionSourceId: null })).toThrow('execution-slot-park-evidence-invalid');
  const park = store.parkExecutionSlot({ handoffId: worker.id, sessionId: workerSession, requestId: 'request-worker',
    terminalSeq: 9, terminalTurn: 'turn-worker', terminalReason: 'completed', idleConfirmed: true,
    noOtherRequests: true, executionSourceId: null });
  expect(park).toMatchObject({ status: 'parked', sessionId: workerSession, requestId: 'request-worker', terminalSeq: 9 });
  expect(store.getHandoff(worker.id).execution.queue.slotParkStatus).toBe('parked-awaiting-governance');
  expect(store.getExecutionSettings()).toMatchObject({ maxConcurrent: 1, activeCount: 0, parkedCount: 1 });
  expect(store.claimedHandoffIds()).not.toContain(worker.id);
  store.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=?").run(worker.id);
  expect(() => store.parkExecutionSlot({ handoffId: worker.id, sessionId: workerSession, requestId: 'request-worker',
    terminalSeq: 10, terminalTurn: 'different-terminal', terminalReason: 'completed', idleConfirmed: true,
    noOtherRequests: true, executionSourceId: null })).toThrow('execution-slot-park-conflict');
  store.db.prepare("UPDATE workbench_handoffs SET execution_status='interrupted' WHERE id=?").run(worker.id);

  store.queueHandoffExecution(archive.id);
  const archiveClaim = store.claimNextQueuedExecution('request-archive', 'session-archive', archive.id);
  expect(archiveClaim.id).toBe(archive.id);
  store.markHandoffRunning(archive.id);
  expect(store.reclaimParkedExecutionSlot({ handoffId: worker.id, sessionId: workerSession,
    requestId: 'request-worker', expectedVersion: park.version })).toMatchObject({ claimed: false, reason: 'session-governance-assessment-pending' });
  store.failHandoffExecution(archive.id, 'synthetic archive completion', 'failed');
  store.acknowledgeSessionGovernanceEvent({ eventId: event.eventId, expectedStatus: 'required', assessmentId: 'assessment-1' });

  expect(store.reclaimParkedExecutionSlot({ handoffId: worker.id, sessionId: workerSession,
    requestId: 'request-worker', expectedVersion: park.version })).toMatchObject({ claimed: true, park: { status: 'reclaimed', version: 2 } });
  expect(store.getExecutionSettings()).toMatchObject({ maxConcurrent: 1, activeCount: 1, parkedCount: 0 });
  expect(store.claimHandoffExecution(archive.id, 'request-archive-retry').claimed).toBe(false);

  const intent = store.requestAgentSessionSwitch({ employeeId: worker.agentId, taskId: worker.id,
    expectedBindingVersion: 1, reason: 'synthetic second session after archive assessment' });
  const nextSession = 'session-worker-second';
  const nextRequest = 'request-worker-second';
  const summaryDigest = 'c'.repeat(64);
  store.db.prepare(`INSERT INTO workbench_context_governance(handoff_id,version,checkpoint_json,updated_at)
    VALUES (?,2,?,?)`).run(worker.id, JSON.stringify({ stage: 'stage two', progress: 'evidence', blockers: [], nextStep: 'continue', evidenceRefs: ['synthetic://one'] }), new Date().toISOString());
  const packet = { status: 'ready', handoffId: worker.id, packetVersion: 1, checkpointVersion: 2, summaryDigest,
    executionBinding: { sessionId: workerSession, requestId: 'request-worker', status: 'interrupted' } };
  store.db.prepare(`INSERT INTO workbench_context_rotation_packets
    (handoff_id,packet_version,checkpoint_version,packet_json,created_at) VALUES (?,?,?,?,?)`)
    .run(worker.id, 1, 2, JSON.stringify(packet), new Date().toISOString());
  store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'ready', resumePacket: packet });
  store.rotateAgentSessionExecution({ intentId: intent.intentId, expectedSessionId: workerSession,
    expectedRequestId: 'request-worker', sessionId: nextSession, requestId: nextRequest });
  store.markHandoffRunning(worker.id);
  store.recordAgentSessionGovernanceEvent({ taskId: worker.id, sessionId: nextSession, requestId: nextRequest,
    eventType: 'compaction/start', eventSeq: 11 });
  const secondPark = store.parkExecutionSlot({ handoffId: worker.id, sessionId: nextSession, requestId: nextRequest,
    terminalSeq: 12, terminalTurn: 'turn-worker-second', terminalReason: 'completed', idleConfirmed: true,
    noOtherRequests: true, executionSourceId: null });
  expect(secondPark).toMatchObject({ status: 'parked', version: 3, sessionId: nextSession, requestId: nextRequest });
  const history = store.db.prepare(`SELECT version,session_id,request_id,status FROM workbench_execution_slot_park_history
    WHERE handoff_id=? ORDER BY version`).all(worker.id);
  expect(history).toEqual([
    { version: 1, session_id: workerSession, request_id: 'request-worker', status: 'reclaimed' },
    { version: 3, session_id: nextSession, request_id: nextRequest, status: 'parked' },
  ]);
  const secondEvent = store.getAgentSessionGovernanceEvents({ taskId: worker.id })[0];
  store.acknowledgeSessionGovernanceEvent({ eventId: secondEvent.eventId, expectedStatus: 'required', assessmentId: 'assessment-2' });
  expect(store.reclaimParkedExecutionSlot({ handoffId: worker.id, sessionId: nextSession,
    requestId: nextRequest, expectedVersion: secondPark.version })).toMatchObject({ claimed: true, park: { status: 'reclaimed', version: 4 } });
});

it.each(['resume', 'changed checkpoint', 'changed terminal', 'newer request'])('revalidates a ready packet across an exact terminal park: %s', async (scenario) => {
  const store = openStore();
  const context = createContextGovernanceService({ store });
  const task = await makeHandoff(store, 'rebind');
  const agent = nativeAgent('session-parked-rebind');
  const sessionId = agent.id;
  const requestId = 'request-parked-rebind';
  store.queueHandoffExecution(task.id);
  store.claimNextQueuedExecution(requestId, sessionId, task.id);
  store.markHandoffRunning(task.id);
  const modelSelection = { source: 'dsh-default', selection: null };
  const scopeDigest = createHash('sha256').update(JSON.stringify({ handoffId: task.id, agentId: task.agentId,
    snapshot: task.snapshot, modelSelection }), 'utf8').digest('hex');
  store.recordAgentSession({ employeeId: task.agentId, taskId: task.id, handoffId: task.id, sessionId, scopeDigest, modelSelection });
  const checkpoint = context.saveCheckpoint({ handoffId: task.id, expectedVersion: 0, stage: 'reviewed',
    progress: 'Synthetic first stage retained', nextStep: 'Continue with stage two', blockers: [], archiveDisposition: 'no-content-change' });
  const packet = await context.prepareRotation(task.id, checkpoint.version);
  expect(packet).toMatchObject({ status: 'ready', executionBinding: { status: 'running', sessionId, requestId } });
  const intent = store.requestAgentSessionSwitch({ employeeId: task.agentId, taskId: task.id, expectedBindingVersion: 1,
    reason: 'Continue after the verified terminal boundary' });
  store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'blocked', blockedReason: 'synthetic-update-hold' });

  await expect(context.rebindParkedResumePacket(task.id, packet.packetVersion, checkpoint.version, packet.summaryDigest, 1))
    .rejects.toThrow('context-governance-parked-packet-changed');
  const park = store.parkExecutionSlot({ handoffId: task.id, sessionId, requestId, terminalSeq: 9, terminalTurn: 'synthetic-turn',
    terminalReason: 'completed', idleConfirmed: true, noOtherRequests: true, executionSourceId: null, switchIntentId: intent.intentId });
  store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'ready', resumePacket: packet });
  const lifecycle = new SessionLifecycle({ store, contextGovernance: context, sessionController: { create() {} },
    agentRegistry: { get: (id) => id === sessionId ? agent : null, withInitiator: (_agent, work) => work() } });
  const args = { actorSessionId: sessionId, expectedRequestId: requestId, confirmParkedBoundary: async () => true };
  await expect(context.rebindParkedResumePacket(task.id, packet.packetVersion, checkpoint.version, packet.summaryDigest, park.version + 1))
    .rejects.toThrow('context-governance-parked-packet-changed');
  const rebound = await lifecycle.revalidateSwitchAtSafeBoundary(intent.intentId, args);
  expect(rebound).toMatchObject({ status: 'ready', packet: { executionBinding: { status: 'interrupted', sessionId, requestId },
    checkpoint: packet.checkpoint, checkpointVersion: checkpoint.version, packetVersion: packet.packetVersion + 1 } });
  expect(rebound.packet.summaryDigest).not.toBe(packet.summaryDigest);
  expect(store.getAgentSessionSwitchRequest(intent.intentId).resumePacket).toEqual(rebound.packet);
  await expect(lifecycle.revalidateSwitchAtSafeBoundary(intent.intentId, args)).resolves.toEqual(rebound);
  expect(store.getExecutionSlotPark(task.id)).toEqual(park);
  expect(() => store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'ready', resumePacket: packet,
    expectedResumeDigest: packet.summaryDigest })).toThrow('agent-session-switch-transition-conflict');
  const packetCount = () => store.db.prepare('SELECT COUNT(*) AS count FROM workbench_context_rotation_packets WHERE handoff_id=?').get(task.id).count;
  expect(packetCount()).toBe(2);
  if (scenario === 'changed checkpoint') {
    context.saveCheckpoint({ handoffId: task.id, expectedVersion: checkpoint.version, stage: 'changed',
      progress: 'Synthetic updated content', nextStep: 'Review the changed checkpoint', blockers: [], archiveDisposition: 'no-content-change' });
    await expect(lifecycle.revalidateSwitchAtSafeBoundary(intent.intentId, args)).resolves.toMatchObject({ status: 'blocked', reason: 'checkpoint-changed' });
    expect(packetCount()).toBe(2);
    return;
  }

  // The new executor sees the original persisted packet and only the existing native history.
  store.updateAgentSessionSwitchRequest(intent.intentId, { status: 'ready', resumePacket: packet });
  const stateDir = path.dirname(store.databasePath);
  store.close();
  const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(reopened);
  const reopenedContext = createContextGovernanceService({ store: reopened });
  expect(reopened.getExecutionSlotPark(task.id)).toEqual(park);
  const agents = new Map([[sessionId, agent]]);
  const prompts = [];
  let originalHistoryReads = 0;
  const controller = {
    async create({ sessionId: id }) {
      agents.set(id, nativeAgent(id));
      return { sessionId: id };
    },
    async prompt({ sessionId: id, requestId: nextRequest, content }) {
      prompts.push({ sessionId: id, requestId: nextRequest, text: content[0].text });
      return { accepted: true, requestId: nextRequest };
    },
    async *follow({ address: { sessionId: id } }) {
      const old = id === sessionId;
      const turn = old ? 'synthetic-turn' : 'continued-turn';
      const rpcId = old ? requestId : reopened.getHandoff(task.id).execution.requestId;
      const body = old ? 'First stage only' : '{"version":1,"summary":"Synthetic stage two completed","metrics":[]}';
      const events = [
        { type: 'turn/start', seq: 6, data: { turn } },
        { type: 'user/message', seq: 7, data: { source: { kind: 'user', rpcId } } },
        { type: 'assistant/message', seq: 8, data: { turn, message: { content: [{ type: 'text', text: body }] } } },
        { type: 'turn/end', seq: old && scenario === 'changed terminal' ? 10 : 9, data: { turn, reason: { kind: 'completed' } } },
      ];
      if (old) {
        originalHistoryReads++;
        if (scenario === 'newer request' && originalHistoryReads > 1) {
          events.push({ type: 'turn/start', seq: 10, data: { turn: 'another-turn' } });
        }
        yield { type: 'snapshot', cursor: events.at(-1).seq, records: events.map((event) => ({ event })) };
      } else {
        for (const event of events) yield { type: 'event', event };
      }
    },
  };
  const executor = new HandoffExecutor({ store: reopened, sessionController: controller, cwd: stateDir, contextGovernance: reopenedContext,
    defineTool: (definition) => definition,
    agentRegistry: { get: (id) => agents.get(id), withInitiator: (_agent, run) => run() } });
  try {
    await Promise.all([executor.refresh(task.id), executor.refresh(task.id)]);
    if (scenario === 'changed terminal' || scenario === 'newer request') {
      await waitFor(() => executor.watches.size === 0);
      expect(reopened.getHandoff(task.id).execution).toMatchObject({ status: 'interrupted', sessionId, requestId,
        error: expect.stringContaining(scenario === 'newer request' ? 'parked-session-binding-changed' : 'parked-session-terminal-changed') });
      expect(prompts).toHaveLength(0);
      return;
    }
    await waitFor(() => reopened.getHandoff(task.id).execution.status === 'completed').catch(() => {
      throw new Error(JSON.stringify({ task: reopened.getHandoff(task.id).execution,
        intent: reopened.getAgentSessionSwitchRequest(intent.intentId), prompts: prompts.length }));
    });
    await executor.refresh(task.id);
    expect(reopened.getHandoff(task.id).execution.result.summary).toBe('Synthetic stage two completed');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].text).toContain(checkpoint.nextStep);
    expect(prompts[0].text).toContain(checkpoint.progress);
    expect(prompts[0].requestId).not.toBe(requestId);
    expect(prompts[0].sessionId).not.toBe(sessionId);
    expect(reopened.getAgentSessionSwitchRequest(intent.intentId)).toMatchObject({ status: 'completed',
      targetSessionId: prompts[0].sessionId, targetRequestId: prompts[0].requestId });
    expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM workbench_context_rotation_packets WHERE handoff_id=?').get(task.id).count).toBe(2);
  } finally { await executor.dispose(); }
});

it('keeps an interrupted handoff with unknown prompt or terminal outcome in the active slot count', async () => {
  const store = openStore();
  const interrupted = await makeHandoff(store, 'unknown');
  const queued = await makeHandoff(store, 'queued');
  store.queueHandoffExecution(interrupted.id);
  store.claimNextQueuedExecution('request-unknown', 'session-unknown', interrupted.id);
  store.failHandoffExecution(interrupted.id, 'unknown prompt outcome', 'interrupted');
  store.queueHandoffExecution(queued.id);

  expect(store.getExecutionSlotPark(interrupted.id)).toBeNull();
  expect(store.getExecutionSettings()).toMatchObject({ maxConcurrent: 1, activeCount: 1, parkedCount: 0 });
  expect(store.claimNextQueuedExecution('request-queued', 'session-queued', queued.id)).toBeNull();
  expect(store.claimHandoffExecution(queued.id, 'request-direct')).toMatchObject({ claimed: false });
});

it.each([
  { label: 'compaction', compaction: true },
  { label: 'manual switch', compaction: false },
])('yields a confirmed worker slot for $label governance and resumes the same intent', async ({ compaction }) => {
  const store = openStore();
  const worker = await makeHandoff(store, 'rotation-worker');
  const archive = await makeHandoff(store, 'rotation-archive');
  const agents = new Map();
  const histories = new Map();
  const streams = new Map();
  const prompts = [];
  let archiveReady = false;
  let manualSwitchRequested = false;
  let executor;
  const agentRegistry = { get: (id) => agents.get(id), currentInitiator: () => null,
    withInitiator: (agent, run) => run(), };
  const governed = createContextGovernanceService({ store, resolveAgentContext: (input) => executor?.resolveAgentContext(input) });
  const contextGovernance = {
    ...governed,
    async prepareRotationAsAgent(handoffId) {
      if (!archiveReady) return { status: 'blocked', blockedReason: 'archive-assessment-pending' };
      const prior = governed.get(handoffId);
      const checkpointVersion = (prior?.version ?? 0) + 1;
      const checkpoint = { stage: 'synthetic', progress: 'archive assessed', blockers: [], nextStep: 'continue', evidenceRefs: ['synthetic://archive'] };
      store.db.prepare(`INSERT INTO workbench_context_governance(handoff_id,version,checkpoint_json,updated_at) VALUES (?,?,?,?)
        ON CONFLICT(handoff_id) DO UPDATE SET version=excluded.version,checkpoint_json=excluded.checkpoint_json,updated_at=excluded.updated_at`)
        .run(handoffId, checkpointVersion, JSON.stringify(checkpoint), new Date().toISOString());
      const summaryDigest = 'b'.repeat(64);
      const packet = await this.readResumePacket(handoffId, 1, checkpointVersion);
      store.db.prepare(`INSERT OR REPLACE INTO workbench_context_rotation_packets
        (handoff_id,packet_version,checkpoint_version,packet_json,created_at) VALUES (?,?,?,?,?)`)
        .run(handoffId, 1, checkpointVersion, JSON.stringify(packet), new Date().toISOString());
      return { status: 'ready', packetVersion: 1, checkpointVersion, summaryDigest };
    },
    async readResumePacket(handoffId, packetVersion = 1, checkpointVersion = 1) {
      const handoff = store.getHandoff(handoffId);
      return { status: 'ready', handoffId, packetVersion, checkpointVersion, summaryDigest: 'b'.repeat(64),
        executionBinding: { sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId, status: handoff.execution.status },
        checkpoint: { stage: 'synthetic', progress: 'archive assessed', blockers: [], nextStep: 'continue', evidenceRefs: ['synthetic://archive'] },
        archive: { archiveSummary: 'Synthetic archive assessment', archiveEvidenceRefs: ['synthetic://archive'] } };
    },
    async verifyResumePacketForTransition(handoffId, packetVersion, checkpointVersion) {
      const packet = await this.readResumePacket(handoffId, packetVersion, checkpointVersion);
      return { ...packet, status: 'ready', transitionVerified: true };
    },
  };
  const sessionController = {
    async create({ sessionId }) { agents.set(sessionId, nativeAgent(sessionId)); return { sessionId }; },
    async prompt({ sessionId, requestId, content }) {
      prompts.push({ sessionId, requestId, content: content[0].text });
      if (!compaction && !manualSwitchRequested && sessionId === store.getAgentSessionState({ employeeId: worker.agentId, taskId: worker.id })
        .find((item) => item.isCurrent)?.sessionId) {
        const binding = store.getAgentSessionState({ employeeId: worker.agentId, taskId: worker.id }).find((item) => item.isCurrent);
        store.requestAgentSessionSwitch({ employeeId: worker.agentId, taskId: worker.id,
          expectedBindingVersion: binding.bindingVersion, reason: 'synthetic manual rotation awaits archive governance' });
        manualSwitchRequested = true;
      }
      return { accepted: true, requestId };
    },
    follow({ address: { sessionId } }, signal) {
      const stream = eventStream(signal);
      streams.set(sessionId, stream);
      const history = histories.get(sessionId);
      if (history?.length) {
        stream.push({ type: 'snapshot', cursor: history.at(-1).seq, records: history.map((event) => ({ event })) });
      }
      return stream.iterable;
    },
    async page() { return { records: [], hasMore: false }; },
  };
  const emit = (sessionId, event) => {
    const items = histories.get(sessionId) ?? [];
    items.push(event);
    histories.set(sessionId, items);
    streams.get(sessionId)?.push({ type: 'event', event });
  };
  executor = new HandoffExecutor({ store, sessionController, agentRegistry, contextGovernance,
    defineTool: (definition) => definition, cwd: os.tmpdir() });
  const workerStarted = await executor.start(worker.id);
  const oldSession = workerStarted.execution.sessionId;
  const oldRequest = workerStarted.execution.requestId;
  expect(prompts.filter((item) => item.sessionId === oldSession)).toHaveLength(1);
  await executor.start(archive.id);
  expect(store.getHandoff(archive.id).execution.status).toBe('queued');
  emit(oldSession, { type: 'turn/start', seq: 1, data: { turn: 'worker-turn' } });
  emit(oldSession, { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: oldRequest } } });
  if (compaction) emit(oldSession, { type: 'compaction/start', seq: 3, data: { turn: 'worker-turn' } });
  emit(oldSession, { type: 'assistant/message', seq: compaction ? 4 : 3, data: { turn: 'worker-turn', message: { content: [{ type: 'text', text: 'partial' }] } } });
  emit(oldSession, { type: 'turn/end', seq: compaction ? 5 : 4, data: { turn: 'worker-turn', reason: { kind: 'completed' } } });

  await waitFor(() => store.getExecutionSlotPark(worker.id)?.status === 'parked'
    && store.getHandoff(archive.id).execution.status === 'running').catch(() => { throw new Error(JSON.stringify({
      compaction, worker: store.getHandoff(worker.id).execution, intents: store.getAgentSessionSwitchRequests({ taskId: worker.id }),
      events: store.getAgentSessionGovernanceEvents({ taskId: worker.id, status: 'all' }), prompts: prompts.map((item) => item.sessionId),
      archive: store.getHandoff(archive.id).execution.status,
    })); });
  const intent = store.getAgentSessionSwitchRequests({ taskId: worker.id })[0];
  expect(intent).toMatchObject({ status: 'blocked', fromSessionId: oldSession, targetSessionId: null });
  expect(store.getExecutionSettings()).toMatchObject({ activeCount: 1, parkedCount: 1 });
  expect(prompts.filter((item) => item.sessionId === oldSession)).toHaveLength(1);

  const archiveSession = store.getHandoff(archive.id).execution.sessionId;
  const archiveRequest = store.getHandoff(archive.id).execution.requestId;
  emit(archiveSession, { type: 'turn/start', seq: 1, data: { turn: 'archive-turn' } });
  emit(archiveSession, { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: archiveRequest } } });
  emit(archiveSession, { type: 'assistant/message', seq: 3, data: { turn: 'archive-turn', message: { content: [{ type: 'text', text: '{"version":1,"summary":"archive complete","metrics":[]}' }] } } });
  emit(archiveSession, { type: 'turn/end', seq: 4, data: { turn: 'archive-turn', reason: { kind: 'completed' } } });
  await waitFor(() => store.getHandoff(archive.id).execution.status === 'completed');
  const event = store.getAgentSessionGovernanceEvents({ taskId: worker.id })[0];
  if (event) store.acknowledgeSessionGovernanceEvent({ eventId: event.eventId, expectedStatus: 'required', assessmentId: 'synthetic-archive-assessment' });
  archiveReady = true;
  await executor.refresh(worker.id);

  await waitFor(() => store.getHandoff(worker.id).execution.sessionId !== oldSession
    && prompts.some((item) => item.sessionId !== oldSession && item.content.includes('Synthetic archive assessment')))
    .catch(() => { throw new Error(JSON.stringify({ handoff: store.getHandoff(worker.id).execution,
      intent: store.getAgentSessionSwitchRequest(intent.intentId), park: store.getExecutionSlotPark(worker.id),
      prompts: prompts.map(({ sessionId, requestId }) => ({ sessionId, requestId })), watchIds: [...executor.watches.keys()] })); });
  expect(store.getAgentSessionSwitchRequest(intent.intentId)).toMatchObject({ status: 'completed', fromSessionId: oldSession });
  expect(prompts.filter((item) => item.sessionId === oldSession)).toHaveLength(1);
  const resumed = store.getHandoff(worker.id);
  expect(prompts.filter((item) => item.sessionId === resumed.execution.sessionId)).toHaveLength(1);
  emit(resumed.execution.sessionId, { type: 'turn/start', seq: 1, data: { turn: 'resumed-turn' } });
  emit(resumed.execution.sessionId, { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: resumed.execution.requestId } } });
  emit(resumed.execution.sessionId, { type: 'assistant/message', seq: 3, data: { turn: 'resumed-turn', message: { content: [{ type: 'text', text: '{"version":1,"summary":"resumed","metrics":[]}' }] } } });
  emit(resumed.execution.sessionId, { type: 'turn/end', seq: 4, data: { turn: 'resumed-turn', reason: { kind: 'completed' } } });
  await waitFor(() => store.getHandoff(worker.id).execution.status === 'completed');
  await executor.dispose();
});
