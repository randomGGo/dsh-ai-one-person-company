import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCeoScheduleAdapter } from '../src/host/ceo-schedule-adapter.mjs';
import { createCeoLifecyclePatrol } from '../src/host/ceo-lifecycle-patrol.mjs';
import { createDouyinObservationService } from '../src/host/douyin-observation.mjs';
import { afterEach, expect, it } from 'vitest';
import { liveUpdateHoldPath } from '../src/shared/live-update-hold.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { updateQueueCheckpoint } from '../src/host/live-update-queue.mjs';

const resources = [];
const previous = '2026-12-09T01:00:00.000Z';
const candidate = '2026-12-09T02:00:00.000Z';

afterEach(() => {
  for (const resource of resources.splice(0)) {
    resource.store.close();
    fs.rmSync(resource.root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-update-checkpoint-'));
  const resource = { root, store: new WorkbenchStore(root) };
  resources.push(resource);
  resource.store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
  const agent = await resource.store.createAgent({ name: '合成 Agent', instructions: '合成文本交付' });
  const card = resource.store.saveCard({ title: '合成卡片', responsibleAgentId: agent.id });
  const operationId = randomUUID();
  const maintenance = { active: true, operationId, inFlightActions: 0, execution: {
    watches: 0, operations: 0, preparing: 0, launching: 0, activeCount: 0,
  } };
  const versionState = { formatVersion: 1, id: operationId, hostPid: process.pid, phase: 'holding',
    previous: { buildTime: previous }, candidate: { buildTime: candidate } };
  fs.mkdirSync(path.join(root, 'safe-start'));
  const journal = (changes = {}) => fs.writeFileSync(path.join(root, 'safe-start', 'live-active.json'),
    JSON.stringify({ ...versionState, ...changes }));
  journal();
  fs.writeFileSync(liveUpdateHoldPath(root), JSON.stringify({ version: 1, operationId }));
  const addTask = (goal) => {
    const store = resource.store;
    const task = store.createHandoff({ requestId: randomUUID(), goal, cardId: card.id, agentId: agent.id });
    const p = store.previewNativeTextAuthorization({ handoffId: task.id, provider: 'synthetic', model: 'synthetic' });
    const grant = store.issueNativeTextAuthorization({ handoffId: task.id, authorizationId: randomUUID(), provider: 'synthetic', model: 'synthetic',
      modelSelection: p.modelSelection, expectedPreviewDigest: p.previewDigest({ allowArchiveExcerpts: false }),
      snapshotDigest: p.snapshotDigest, instructionsDigest: p.instructionsDigest,
      expiresAt: Date.now() + 120_000, maxModelRequests: 1, allowArchiveExcerpts: false });
    store.queueHandoffExecution(task.id);
    return { id: task.id, grant };
  };
  const call = (state, { build = previous, status = maintenance, resolveExecutionRoute = async () => ({ provider: 'synthetic', model: 'synthetic' }) } = {}) => updateQueueCheckpoint({
    store: resource.store, operationId, state, buildTime: build, maintenance: status, resolveExecutionRoute,
  });
  const park = async () => {
    const plan = await call('plan');
    journal({ queueCheckpoint: plan });
    expect(await call('park')).toEqual(plan);
    return plan;
  };
  const settle = (plan, outcome = 'accepted') => {
    journal({ queueCheckpoint: plan, phase: 'verified', outcome });
    fs.unlinkSync(liveUpdateHoldPath(root));
    return (resolveExecutionRoute) => call('resume', { build: outcome === 'accepted' ? candidate : previous, status: { active: false }, resolveExecutionRoute });
  };
  return { resource, addTask, call, park, settle, operationId, journal,
    restart() { resource.store.close(); resource.store = new WorkbenchStore(root, { deferCeoStorage: true }); } };
}

it('parks proved pre-dispatch work across a Store restart and preserves its identity through exactly one claim', async () => {
  const f = await fixture();
  const task = f.addTask('合成升级任务');
  const prior = f.resource.store.getHandoff(task.id).execution.queue;
  const plan = await f.park();
  expect(f.resource.store.getHandoff(task.id).execution).toMatchObject({ sessionId: null, requestId: null, queue: { state: 'queued_paused', seq: prior.seq } });
  expect(f.resource.store.claimNextQueuedExecution('test-request', 'test-session')).toBe(null);
  f.restart();
  const resume = f.settle(plan);
  expect(await resume()).toEqual({ status: 'settled', resumed: 1, needsReview: 0 });
  expect(await resume()).toEqual({ status: 'settled', resumed: 0, needsReview: 0 });
  expect(f.resource.store.getHandoff(task.id).execution.queue).toMatchObject({ state: 'queued', seq: prior.seq, requestedAt: prior.requestedAt });
  expect(f.resource.store.claimNextQueuedExecution('test-request', 'test-session')?.id).toBe(task.id);
  expect(f.resource.store.claimNextQueuedExecution('second-request', 'second-session')).toBe(null);
  expect((await resume()).resumed).toBe(0);
});

it('leaves a revoked grant paused while putting back a still-authorized task after rollback', async () => {
  const f = await fixture();
  const first = f.addTask('授权已撤回');
  const second = f.addTask('仍获授权');
  const plan = await f.park();
  f.resource.store.revokeNativeTextAuthorization(first.id, first.grant.authorizationId);
  const resume = f.settle(plan, 'restored');
  expect(await resume()).toEqual({ status: 'settled', resumed: 1, needsReview: 1 });
  expect(f.resource.store.getHandoff(first.id).execution.queue.state).toBe('queued_paused');
  expect(f.resource.store.getHandoff(second.id).execution.queue.state).toBe('queued');
  expect((await resume()).resumed).toBe(0);
});

it('keeps changed or unavailable model routes on their original paused tasks without attempting dispatch', async () => {
  const f = await fixture();
  const changed = f.addTask('默认模型线路已变化');
  const unavailable = f.addTask('默认模型线路不可用');
  const valid = f.addTask('默认模型线路仍匹配');
  const resume = f.settle(await f.park());
  const routeChecks = [];
  expect(await resume(async (agentId, selection) => {
    expect(agentId).toBe(changed.grant.employeeId);
    expect(selection).toEqual(changed.grant.modelSelection);
    routeChecks.push(agentId);
    if (routeChecks.length === 1) return { provider: 'changed', model: 'synthetic' };
    if (routeChecks.length === 2) throw new Error('dsh-default-model-route-unavailable');
    return { provider: 'synthetic', model: 'synthetic' };
  })).toEqual({ status: 'settled', resumed: 1, needsReview: 2 });
  expect(routeChecks).toHaveLength(3);
  for (const task of [changed, unavailable]) {
    expect(f.resource.store.getHandoff(task.id).execution).toMatchObject({
      sessionId: null, requestId: null,
      queue: { state: 'queued_paused', pauseReason: '升级后原模型线路不可用或已变化；请在原任务核对模型和授权' },
    });
  }
  expect(f.resource.store.claimNextQueuedExecution('authorized-request', 'authorized-session')?.id).toBe(valid.id);
  expect(f.resource.store.claimNextQueuedExecution('second-request', 'second-session')).toBeNull();
  expect(await resume(async () => routeChecks.push('unexpected'))).toEqual({ status: 'settled', resumed: 0, needsReview: 0 });
  expect(routeChecks).toHaveLength(3);
});

it('rechecks the grant after async model resolution before returning a task to the queue', async () => {
  const f = await fixture();
  const task = f.addTask('读模型目录期间撤回原授权');
  const resume = f.settle(await f.park());
  expect(await resume(async () => {
    f.resource.store.revokeNativeTextAuthorization(task.id, task.grant.authorizationId);
    return { provider: 'synthetic', model: 'synthetic' };
  })).toEqual({ status: 'settled', resumed: 0, needsReview: 1 });
  expect(f.resource.store.getHandoff(task.id).execution.queue).toMatchObject({
    state: 'queued_paused', pauseReason: '升级后原授权需重新核对；在原任务继续',
  });
});

it('keeps changed checkpoint identities paused with a readable review reason', async () => {
  const f = await fixture();
  const first = f.addTask('原队列绑定已变化');
  const second = f.addTask('同批任务须核对');
  const plan = await f.park();
  f.resource.store.db.prepare('UPDATE workbench_execution_queue SET scope_binding_sha256=? WHERE handoff_id=?').run('f'.repeat(64), first.id);
  const resume = f.settle(plan);
  const routeChecks = [];
  expect(await resume(async () => routeChecks.push('unexpected'))).toEqual({ status: 'settled', resumed: 0, needsReview: 2 });
  expect(routeChecks).toEqual([]);
  for (const task of [first, second]) {
    expect(f.resource.store.db.prepare('SELECT state,pause_reason FROM workbench_execution_queue WHERE handoff_id=?').get(task.id))
      .toMatchObject({ state: 'queued_paused', pause_reason: '升级后队列身份需重新核对；在原任务继续' });
  }
  expect(await resume()).toEqual({ status: 'settled', resumed: 0, needsReview: 0 });
});

it('requires the exact live operation for the Python backup gate and still blocks unrelated live grants', async () => {
  const f = await fixture();
  const { store, root } = f.resource;
  createCeoScheduleAdapter({ store, runPatrol() {} });
  createCeoLifecyclePatrol({ store, getGrant() {}, getBusinessFingerprint() {}, runControlledTick() {}, isOwnerAction: () => false });
  createDouyinObservationService({ store, reader() {} });
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS workbench_goal_workflow_continuation_tasks(status TEXT,handoff_id TEXT);
    CREATE TABLE IF NOT EXISTS workbench_goal_workflow_change_queue(status TEXT);
    CREATE TABLE IF NOT EXISTS workbench_ceo_controlled_occurrences(status TEXT,handoff_id TEXT);
    CREATE TABLE IF NOT EXISTS workbench_ceo_controlled_grants(revoked_at INTEGER,expires_at INTEGER,model_requests INTEGER,max_model_requests INTEGER);
    CREATE TABLE IF NOT EXISTS workbench_goal_workflow_continuations(status TEXT,expires_at INTEGER,dispatches INTEGER,max_dispatches INTEGER,model_requests INTEGER,max_model_requests INTEGER);
  `);
  f.addTask('合成原队列');
  await f.park();
  const helper = fileURLToPath(new URL('../scripts/safe-start-sqlite.py', import.meta.url));
  const inspect = (operation, flags = []) => JSON.parse(execFileSync('python',
    [helper, operation, store.databasePath, ...flags], { encoding: 'utf8', windowsHide: true }));
  expect(inspect('inspect').blockers).toContain('workbench_native_text_authorizations');
  expect(inspect('inspect', ['--live-checkpoint', randomUUID()]).blockers).toContain('workbench_native_text_authorizations');
  expect(inspect('inspect', ['--live-checkpoint', f.operationId]).blockers).toEqual([]);
  const snapshot = path.join(root, 'backup.sqlite3');
  expect(inspect('backup', [snapshot, '--live-checkpoint', f.operationId])).toMatchObject({ backupCreated: true, blockers: [] });
  f.addTask('未列入此次检查点');
  expect(inspect('inspect', ['--live-checkpoint', f.operationId]).blockers)
    .toEqual(expect.arrayContaining(['workbench_native_text_authorizations', 'workbench_execution_queue']));
});

it('leaves unsafe queues unchanged when work is still active or a prompt identity exists', async () => {
  const f = await fixture();
  const queued = f.addTask('不能自动续作的合成任务');
  await expect(f.call('plan', { status: { active: true, operationId: f.operationId, inFlightActions: 1 } }))
    .rejects.toThrow('live-update-queue-checkpoint-not-quiet');
  f.resource.store.db.prepare('UPDATE workbench_handoffs SET execution_prompt_intent_at=? WHERE id=?')
    .run(new Date().toISOString(), queued.id);
  await expect(f.call('plan')).rejects.toThrow('live-update-queue-checkpoint-unavailable');
  expect(f.resource.store.getHandoff(queued.id).execution.queue.state).toBe('queued');
});
