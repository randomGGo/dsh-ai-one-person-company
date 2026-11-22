import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowChangeDriver } from '../src/host/goal-workflow-change-driver.mjs';

const directories = [];
const stores = [];
const nowMs = Date.parse('2026-11-14T10:00:00.000Z');
const hash = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

function openStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-workflow-change-driver-'));
  directories.push(directory);
  const store = new WorkbenchStore(directory);
  stores.push(store);
  return store;
}

async function createTasks(store) {
  const card = store.saveCard({ title: '合成工作流卡', projectName: '合成项目', description: 'driver test' });
  const agent = await store.createAgent({ name: `合成执行者-${randomUUID()}`, projectName: '合成项目' });
  const root = store.createHandoff({ requestId: randomUUID(), goal: '合成根任务', cardId: card.id, agentId: agent.id });
  const child = store.createHandoff({ requestId: randomUUID(), goal: '合成子任务', cardId: card.id, agentId: agent.id });
  const otherChild = store.createHandoff({ requestId: randomUUID(), goal: '另一合成子任务', cardId: card.id, agentId: agent.id });
  const thirdChild = store.createHandoff({ requestId: randomUUID(), goal: '第三合成子任务', cardId: card.id, agentId: agent.id });
  const fourthChild = store.createHandoff({ requestId: randomUUID(), goal: '第四合成子任务', cardId: card.id, agentId: agent.id });
  return { root, child, otherChild, thirdChild, fourthChild };
}

function makeState(rootId, handoffId, overrides = {}) {
  const state = {
    ruleVersion: 'goal-workflow-continuation-v1', rootHandoffId: rootId, grantId: 'grant-a',
    planDigest: 'a'.repeat(64), stepId: 'step-a', attempt: 1, role: 'executor', handoffId,
    taskRequestId: `task-request-${handoffId}`, sourceExecutionRequestId: `source-request-${handoffId}`,
    sessionId: `session-${handoffId}`, authorizationId: `auth-${handoffId}`,
    taskStatus: 'completed', authorizationStatus: 'exhausted', authorizationExpiresAt: nowMs + 60_000,
    authorizationRevokedAt: null, authorizationModelRequests: 1, authorizationMaxModelRequests: 1,
    executionStatus: 'completed', startedAt: '2026-11-14T09:00:00.000Z', completedAt: '2026-11-14T09:01:00.000Z',
    queueState: 'completed', checkpointVersion: 1, checkpointUpdatedAt: null, packetVersion: 0,
    decisionId: null, decisionVersion: null, decisionStatus: null, decisionResultDigest: null,
    grantStatus: 'active', expiresAt: nowMs + 120_000, modelRequests: 1, maxModelRequests: 4, dispatches: 1, maxDispatches: 4,
    blockedReason: null, status: 'completed', captureEligible: overrides.captureEligible ?? !['pending','running','waiting_finalization'].includes(overrides.status ?? 'completed'),
    ...overrides,
  };
  state.changeKey = hash({ taskRequestId: state.taskRequestId, sourceExecutionRequestId: state.sourceExecutionRequestId,
    sessionId: state.sessionId, executionStatus: state.executionStatus,
    completedAt: state.completedAt, checkpointVersion: state.checkpointVersion, packetVersion: state.packetVersion,
    decisionVersion: state.decisionVersion, variation: overrides.variation ?? null });
  return state;
}

function driver(store, states, onChange, now = () => nowMs) {
  return createGoalWorkflowChangeDriver({ store, readState: (handoffId) => states.get(handoffId) ?? null, onChange, now });
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('goal workflow change driver', () => {
  it('does not call for unchanged nonterminal state and processes a stable terminal event once', async () => {
    const store = openStore();
    const { root, child } = await createTasks(store);
    const state = makeState(root.id, child.id, { status: 'running', executionStatus: 'running', completedAt: null });
    const states = new Map([[child.id, state]]);
    const onChange = vi.fn(async () => ({ continuationStatus: 'paused' }));
    const changeDriver = driver(store, states, onChange);

    expect((await changeDriver.notify(child.id)).status).toBe('observed');
    expect(await changeDriver.flush()).toEqual({ processed: 0, receipts: [] });
    expect(onChange).not.toHaveBeenCalled();

    states.set(child.id, makeState(root.id, child.id));
    expect((await changeDriver.notify(child.id)).status).toBe('queued');
    expect((await changeDriver.flush()).processed).toBe(1);
    expect((await changeDriver.notify(child.id)).status).toBe('completed');
    expect((await changeDriver.flush()).processed).toBe(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(child.id);
    expect(JSON.parse(store.db.prepare('SELECT result_json FROM workbench_goal_workflow_change_queue').get().result_json))
      .toEqual({ continuationStatus: 'paused' });
  });

  it('coalesces queued changes in one scope to the latest trusted state', async () => {
    const store = openStore();
    const { root, child } = await createTasks(store);
    const states = new Map([[child.id, makeState(root.id, child.id)]]);
    const onChange = vi.fn(async () => ({ ok: true }));
    const changeDriver = driver(store, states, onChange);
    await changeDriver.notify(child.id);
    states.set(child.id, makeState(root.id, child.id, { checkpointVersion: 2, variation: 'latest' }));
    await changeDriver.notify(child.id);

    const queued = store.db.prepare("SELECT count(*) AS count,state_json FROM workbench_goal_workflow_change_queue WHERE status='queued'").get();
    expect(queued.count).toBe(1);
    expect(JSON.parse(queued.state_json).checkpointVersion).toBe(2);
    expect((await changeDriver.flush()).processed).toBe(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('settles a shared queue while preserving each event identity on repeat notify', async () => {
    const store = openStore();
    const { root, child } = await createTasks(store);
    const states = new Map([[child.id, makeState(root.id, child.id)]]);
    const changeDriver = driver(store, states, vi.fn(async () => ({ ok: true })));
    await changeDriver.notify(child.id);
    states.set(child.id, makeState(root.id, child.id, { checkpointVersion: 2, variation: 'latest' }));
    await changeDriver.notify(child.id);

    const queue = store.db.prepare('SELECT scope_key,change_key FROM workbench_goal_workflow_change_queue').get();
    const latestEventKey = hash({ scopeKey: queue.scope_key, changeKey: queue.change_key });
    const eventsBefore = store.db.prepare('SELECT * FROM workbench_goal_workflow_change_events ORDER BY event_key').all();
    expect(eventsBefore).toHaveLength(2);
    const first = eventsBefore.find((event) => event.event_key !== latestEventKey);
    const latest = eventsBefore.find((event) => event.event_key === latestEventKey);
    expect(first).toBeDefined();
    expect(latest).toBeDefined();
    const firstReceipt = JSON.parse(first.receipt_json);
    expect(first.status).toBe('queued');
    expect(firstReceipt).toMatchObject({ eventKey: first.event_key, taskRequestId: `task-request-${child.id}`,
      sourceExecutionRequestId: `source-request-${child.id}`, status: 'queued' });

    expect((await changeDriver.flush()).processed).toBe(1);
    const settled = store.db.prepare('SELECT * FROM workbench_goal_workflow_change_events ORDER BY event_key').all();
    const settledFirst = settled.find((event) => event.event_key === first.event_key);
    expect(settledFirst.status).toBe('completed');
    expect(JSON.parse(settledFirst.receipt_json)).toMatchObject({ eventKey: first.event_key,
      taskRequestId: first.task_request_id, sourceExecutionRequestId: first.source_execution_request_id,
      status: 'completed', coalesced: true });
    const settledLatest = settled.find((event) => event.event_key === latestEventKey);
    const latestReceipt = JSON.parse(settledLatest.receipt_json);
    expect(settledLatest.status).toBe('completed');
    expect(latestReceipt).toMatchObject({ eventKey: settledLatest.event_key, taskRequestId: `task-request-${child.id}`,
      sourceExecutionRequestId: `source-request-${child.id}`, status: 'completed', reason: null, coalesced: false });

    store.db.prepare('UPDATE workbench_goal_workflow_change_events SET receipt_json=? WHERE event_key=?')
      .run(JSON.stringify({ queueId: settledLatest.queue_id, rootHandoffId: settledLatest.root_handoff_id,
        handoffId: child.id, status: 'completed', reason: null }), latestEventKey);
    const legacyReceipt = (await changeDriver.notify(child.id));
    expect(legacyReceipt).toMatchObject({ eventKey: latestEventKey, taskRequestId: `task-request-${child.id}`,
      sourceExecutionRequestId: `source-request-${child.id}`, status: 'completed' });
    expect((await changeDriver.flush()).processed).toBe(0);
    const afterRepeatNotify = store.db.prepare('SELECT * FROM workbench_goal_workflow_change_events ORDER BY event_key').all();
    expect(afterRepeatNotify.find((event) => event.event_key === first.event_key)).toEqual(settledFirst);
    expect(JSON.parse(afterRepeatNotify.find((event) => event.event_key === latestEventKey).receipt_json))
      .not.toHaveProperty('taskRequestId');
  });

  it('settles a reused queue when its new change key already belongs to an earlier queue', async () => {
    const store = openStore();
    const { root, child } = await createTasks(store);
    const initial = makeState(root.id, child.id, { checkpointVersion: 2, variation: 'previously-settled' });
    const states = new Map([[child.id, initial]]);
    const changeDriver = driver(store, states, vi.fn(async () => ({ ok: true })));
    await changeDriver.notify(child.id);
    await changeDriver.flush();

    states.set(child.id, makeState(root.id, child.id, { checkpointVersion: 1, variation: 'intermediate' }));
    await changeDriver.notify(child.id);
    const intermediateQueue = store.db.prepare("SELECT * FROM workbench_goal_workflow_change_queue WHERE status='queued'").get();
    states.set(child.id, initial);
    expect((await changeDriver.flush()).processed).toBe(1);

    const rows = store.db.prepare('SELECT event_key,queue_id,status,receipt_json FROM workbench_goal_workflow_change_events ORDER BY created_at,event_key').all();
    expect(store.db.prepare("SELECT status FROM workbench_goal_workflow_change_queue WHERE queue_id=?").get(intermediateQueue.queue_id).status)
      .toBe('completed');
    expect(rows).toHaveLength(2);
    const currentQueueEvents = rows.filter((event) => event.queue_id === intermediateQueue.queue_id);
    expect(currentQueueEvents).toHaveLength(1);
    expect(currentQueueEvents[0].status).toBe('completed');
    expect(JSON.parse(currentQueueEvents[0].receipt_json)).toMatchObject({
      eventKey: currentQueueEvents[0].event_key,
      taskRequestId: `task-request-${child.id}`,
      sourceExecutionRequestId: `source-request-${child.id}`,
      status: 'completed',
      coalesced: true,
    });
  });

  it('keeps different task, decision-version, and grant scopes in separate queue rows', async () => {
    const store = openStore();
    const { root, child, otherChild } = await createTasks(store);
    const states = new Map([
      [child.id, makeState(root.id, child.id, { decisionVersion: 1 })],
      [otherChild.id, makeState(root.id, otherChild.id, { decisionVersion: 1 })],
    ]);
    const changeDriver = driver(store, states, vi.fn(async () => null));
    await changeDriver.notify(child.id);
    states.set(child.id, makeState(root.id, child.id, { decisionVersion: 1, sourceExecutionRequestId: 'source-request-retry' }));
    await changeDriver.notify(child.id);
    states.set(child.id, makeState(root.id, child.id, { decisionVersion: 2, variation: 'next-version' }));
    await changeDriver.notify(child.id);
    states.set(otherChild.id, makeState(root.id, otherChild.id, { grantId: 'grant-b', decisionVersion: 1 }));
    await changeDriver.notify(otherChild.id);
    expect(store.db.prepare("SELECT count(*) AS count FROM workbench_goal_workflow_change_queue WHERE status='queued'").get().count).toBe(4);
    const distinctRequests = store.db.prepare('SELECT task_request_id,source_execution_request_id FROM workbench_goal_workflow_change_queue WHERE handoff_id=? ORDER BY rowid').all(child.id);
    expect(distinctRequests[0]).toEqual({ task_request_id: `task-request-${child.id}`, source_execution_request_id: `source-request-${child.id}` });
    expect(distinctRequests[1].source_execution_request_id).toBe('source-request-retry');
  });

  it('retains queued work across service recreation and marks an interrupted claim unknown without replay', async () => {
    const store = openStore();
    const { root, child, otherChild } = await createTasks(store);
    const states = new Map([[child.id, makeState(root.id, child.id)], [otherChild.id, makeState(root.id, otherChild.id, { decisionVersion: 2 })]]);
    const firstCallback = vi.fn(async () => ({ persisted: true }));
    const first = driver(store, states, firstCallback);
    await first.notify(child.id);
    const second = driver(store, states, firstCallback);
    expect((await second.flush()).processed).toBe(1);
    expect(firstCallback).toHaveBeenCalledTimes(1);

    await second.notify(otherChild.id);
    store.db.prepare("UPDATE workbench_goal_workflow_change_queue SET status='processing' WHERE handoff_id=?").run(otherChild.id);
    const afterRestartCallback = vi.fn(async () => null);
    const restarted = driver(store, states, afterRestartCallback);
    expect(store.db.prepare('SELECT status,reason FROM workbench_goal_workflow_change_queue WHERE handoff_id=?').get(otherChild.id))
      .toEqual({ status: 'unknown', reason: 'host-restarted-during-change' });
    expect((await restarted.flush()).processed).toBe(0);
    expect(afterRestartCallback).not.toHaveBeenCalled();
  });

  it('enforces a root-wide hard cap across observed waits, grants, and restarts', async () => {
    const store = openStore();
    const { root, child } = await createTasks(store);
    const states = new Map();
    const onChange = vi.fn(async () => null);
    const changeDriver = driver(store, states, onChange);
    for (let index = 0; index < 100; index += 1) {
      states.set(child.id, makeState(root.id, child.id, { status: 'running', executionStatus: 'running', completedAt: null,
        grantId: `grant-${index}`, variation: index }));
      await changeDriver.notify(child.id);
    }
    states.set(child.id, makeState(root.id, child.id, { grantId: 'renewed-grant', variation: 101 }));
    expect((await changeDriver.notify(child.id)).reason).toBe('root-change-limit-reached');
    const restarted = driver(store, states, onChange);
    states.set(child.id, makeState(root.id, child.id, { grantId: 'another-renewal', variation: 102 }));
    expect((await restarted.notify(child.id)).reason).toBe('root-change-limit-reached');
    expect((await restarted.flush()).processed).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('captures a final reviewer result at exact mother grant limits but rejects invalid source authorization', async () => {
    const store = openStore();
    const { root, child, otherChild, thirdChild } = await createTasks(store);
    const states = new Map();
    const onChange = vi.fn(async () => null);
    const changeDriver = driver(store, states, onChange);
    const finalReviewer = makeState(root.id, child.id, { role: 'reviewer', status: 'unknown', modelRequests: 4, dispatches: 4,
      blockedReason: 'dispatch-budget-exhausted', captureEligible: true, variation: 'exact-mother-grant-limit' });
    states.set(child.id, finalReviewer);
    expect((await changeDriver.notify(child.id)).status).toBe('queued');

    const expiredBeforeStart = makeState(root.id, otherChild.id, { authorizationExpiresAt: Date.parse('2026-11-14T08:00:00.000Z'),
      authorizationStatus: 'expired', variation: 'expired-before-start' });
    states.set(otherChild.id, expiredBeforeStart);
    expect((await changeDriver.notify(otherChild.id)).reason).toBe('native-authorization-expired-before-start');

    const revokedBeforeStart = makeState(root.id, thirdChild.id, { authorizationRevokedAt: '2026-11-14T08:30:00.000Z',
      authorizationStatus: 'revoked', variation: 'revoked-before-start' });
    states.set(thirdChild.id, revokedBeforeStart);
    expect((await changeDriver.notify(thirdChild.id)).reason).toBe('native-authorization-revoked-before-start');

    const failed = makeState(root.id, otherChild.id, { status: 'failed', executionStatus: 'failed', taskStatus: 'running',
      blockedReason: 'stage-failed', variation: 'terminal-failure' });
    states.set(otherChild.id, failed);
    expect((await changeDriver.notify(otherChild.id)).status).toBe('queued');
    expect((await changeDriver.flush()).processed).toBe(2);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledWith(child.id);
    expect(onChange).toHaveBeenCalledWith(otherChild.id);
  });

  it('rejects unbound state, captures at the budget edge, and never retries callback uncertainty', async () => {
    const store = openStore();
    const { root, child, otherChild } = await createTasks(store);
    const states = new Map([[child.id, makeState(root.id, child.id)], [otherChild.id, makeState(root.id, otherChild.id, { decisionVersion: 2 })]]);
    const onChange = vi.fn(async () => null);
    const changeDriver = driver(store, states, onChange);
    states.set(child.id, { ...makeState(root.id, child.id), handoffId: 'forged-source' });
    await expect(changeDriver.notify(child.id)).rejects.toThrow('goal-workflow-change-state-invalid');

    states.set(child.id, makeState(root.id, child.id));
    await changeDriver.notify(child.id);
    states.set(child.id, makeState(root.id, child.id, { modelRequests: 4 }));
    expect((await changeDriver.flush()).receipts[0].status).toBe('completed');
    expect(onChange).toHaveBeenCalledTimes(1);

    states.set(otherChild.id, makeState(root.id, otherChild.id, { decisionVersion: 2 }));
    const throwing = driver(store, states, vi.fn(async () => { throw new Error('synthetic-callback-unknown'); }));
    await throwing.notify(otherChild.id);
    expect((await throwing.flush()).receipts[0]).toMatchObject({ status: 'unknown', reason: 'synthetic-callback-unknown' });
    const retry = vi.fn(async () => null);
    const reopened = driver(store, states, retry);
    expect((await reopened.flush()).processed).toBe(0);
    expect(retry).not.toHaveBeenCalled();

    states.set(child.id, makeState(root.id, child.id, { status: 'unknown', captureEligible: false,
      blockedReason: 'continuation-scope-unverified', variation: 'unknown-state' }));
    expect((await reopened.notify(child.id)).status).toBe('unknown');
    expect((await reopened.flush()).processed).toBe(0);
    expect(retry).not.toHaveBeenCalled();
  });
});
