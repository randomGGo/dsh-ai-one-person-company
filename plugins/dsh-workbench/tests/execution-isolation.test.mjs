import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { WorkbenchStore } from '../src/host/store.mjs';
import { resolveOsExecutionPlan } from '../src/host/os-isolation-runner.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { executionPermissionRequestInput } from '../src/client/schemas.mjs';
import { ExecutionPermissionPanel } from '../src/client/WorkspacePages.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';

const temporary = [];
const stores = [];
const testExecutionIsolation = () => true;
const fixedScopeProofExpiresAt = Date.now() + 60_000;

function openStore(syntheticExecutionIsolation = () => false) {
  return openStoreWithOptions({ syntheticExecutionIsolation });
}

function openStoreWithOptions(options) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-execution-isolation-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, options);
  stores.push(store);
  return { store, stateDir };
}

async function createHandoff(store, goal = '整理测试数据') {
  const card = store.saveCard({ title: '合成测试卡', projectName: '合成项目' });
  const agent = await store.createAgent({ name: '合成测试 Agent', projectName: '合成项目' });
  return store.createHandoff({ requestId: crypto.randomUUID(), goal, cardId: card.id, agentId: agent.id });
}

function permissionInput(handoffId, override = {}) {
  return {
    handoffId, tools: ['project_files', 'browser'], directories: ['reports/quarterly summary'], domains: ['docs.example.org'],
    sideEffects: ['write_project_files'], terminalCommands: [], ...override,
  };
}

function closeStore(store) {
  store.close();
  stores.splice(stores.indexOf(store), 1);
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('task-bound permission scope and production execution gate', () => {
  it('records an unverified scope idempotently, persists it without changing the handoff, and remains owner-only', async () => {
    const { store, stateDir } = openStore();
    const handoff = await createHandoff(store, '只汇总合成报表');
    const before = store.getHandoff(handoff.id);
    const request = store.createExecutionPermissionRequest(permissionInput(handoff.id));
    expect(request).toMatchObject({ handoffId: handoff.id, handoffGoal: before.goal, status: 'recorded_unverified' });
    expect(store.createExecutionPermissionRequest(permissionInput(handoff.id, {
      tools: ['browser', 'project_files'], directories: ['reports/quarterly summary'], domains: ['docs.example.org'], sideEffects: ['write_project_files'],
    }))).toEqual(request);
    // Creation returns the immutable scope receipt; workspace listing enriches it with the current grant.
    expect(Object.hasOwn(request, 'grant')).toBe(false);
    expect(store.listExecutionPermissionRequests()).toEqual([{ ...request, grant: null }]);
    expect(store.getHandoff(handoff.id)).toEqual(before);
    const dbRows = store.db.prepare('SELECT count(*) AS count FROM workbench_execution_queue').get();
    expect(dbRows.count).toBe(0);

    class Base { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const guest = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.createExecutionPermissionRequest(permissionInput(handoff.id))).rejects.toThrow('owner-required');
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    expect(await owner.createExecutionPermissionRequest(permissionInput(handoff.id))).toEqual(request);

    closeStore(store);
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(reopened.getHandoff(handoff.id)).toEqual(before);
    expect(reopened.listExecutionPermissionRequests()).toEqual([{ ...request, grant: null }]);
  });

  it('enriches only the list with exact approval history while neither a receipt nor an unverified grant permits execution', async () => {
    const projectRoot = fs.mkdtempSync(path.join(process.cwd(), '.permission-projection-'));
    temporary.push(projectRoot);
    fs.mkdirSync(path.join(projectRoot, 'work'));
    const script = path.join(projectRoot, 'work', 'synthetic.mjs');
    fs.writeFileSync(script, 'console.log("synthetic fixture, never executed");\n');
    const { store, stateDir } = openStoreWithOptions({
      osExecutionPlanResolver: (scope, root) => resolveOsExecutionPlan(scope, { projectRoot: root, hostPlatform: 'win32' }),
    });
    const handoff = await createHandoff(store, 'Projection-only synthetic permission test');
    const input = permissionInput(handoff.id, { tools: ['project_files', 'terminal'], directories: ['work'],
      domains: [], sideEffects: ['read_only'], terminalCommands: [[process.execPath, script]] });
    const receipt = store.createExecutionPermissionRequest(input);
    const listed = () => store.listExecutionPermissionRequests().find(item => item.id === receipt.id);
    expect(Object.hasOwn(receipt, 'grant')).toBe(false);
    expect(listed()).toEqual({ ...receipt, grant: null });
    expect(() => store.queueHandoffExecution(handoff.id)).toThrow('execution-isolation-unverified');
    const preview = store.getExecutionPermissionApprovalPreview({ handoffId: handoff.id, permissionRequestId: receipt.id, projectRoot });
    const approval = { handoffId: handoff.id, permissionRequestId: receipt.id, projectRoot,
      expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, confirmed: true };
    expect(() => store.approveExecutionPermissionRequest({ ...approval, confirmed: false })).toThrow();
    expect(listed().grant).toBeNull();
    const grant = store.approveExecutionPermissionRequest(approval);
    expect(listed()).toEqual({ ...receipt, grant: store.getExecutionPermissionGrant(handoff.id, receipt.id) });
    expect(listed().grant).toMatchObject({ grantId: grant.grantId, handoffId: handoff.id, permissionRequestId: receipt.id,
      status: 'active', expired: false, revokedAt: null });
    expect(store.createExecutionPermissionRequest(input)).toEqual(receipt);
    // Owner approval is not OS enforcement evidence. Reading/mutating a projection cannot supply it.
    listed().grant.status = 'consumed';
    expect(listed().grant.status).toBe('active');
    expect(() => store.queueHandoffExecution(handoff.id)).toThrow('execution-isolation-unverified');
    expect(store.getHandoff(handoff.id).execution.status).toBe('pending');
    expect(store.getHandoff(handoff.id).execution.sessionId).toBeNull();
    expect(store.db.prepare('SELECT count(*) n FROM workbench_execution_queue').get().n).toBe(0);
    expect(store.getNativeTextAuthorization(handoff.id)).toBeNull();
    store.revokeExecutionPermissionGrant({ handoffId: handoff.id, permissionRequestId: receipt.id, grantId: grant.grantId, confirmed: true });
    const revoked = listed();
    expect(revoked).toMatchObject({ ...receipt, grant: { grantId: grant.grantId, status: 'revoked' } });
    expect(revoked.grant.revokedAt).toBeTruthy();
    expect(store.getOsExecutionPreparedPlan(handoff.id)).toBeNull();
    expect(() => store.queueHandoffExecution(handoff.id)).toThrow('execution-isolation-unverified');
    closeStore(store);
    const reopened = new WorkbenchStore(stateDir); stores.push(reopened);
    expect(reopened.listExecutionPermissionRequests()).toEqual([revoked]);
    expect(reopened.createExecutionPermissionRequest(input)).toEqual(receipt);
  });

  it('batch lists the latest grant by created time and rowid while preserving grantless requests', async () => {
    const { store } = openStore();
    const handoff = await createHandoff(store, 'Batch listing synthetic permission history');
    const request = store.createExecutionPermissionRequest(permissionInput(handoff.id));
    const grantlessRequest = store.createExecutionPermissionRequest(permissionInput(handoff.id, {
      tools: ['browser'], directories: [], domains: ['docs.example.org'], sideEffects: ['read_only'], terminalCommands: [],
    }));
    const insertGrant = store.db.prepare(`INSERT INTO workbench_execution_permission_grants
      (grant_id,handoff_id,permission_request_id,snapshot_digest,scope_signature,runner_id,policy_signature,
        host_platform,project_root,plan_digest,expires_at,status,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const createdAt = '2026-01-02T00:00:00.000Z';
    const addGrant = (grantId, createdAt, expiresAt) => insertGrant.run(grantId, handoff.id, request.id,
      'a'.repeat(64), 'synthetic-scope', 'synthetic-runner', 'b'.repeat(64), 'win32', 'C:/synthetic',
      'c'.repeat(64), expiresAt, 'revoked', createdAt);
    addGrant('tie-first', createdAt, Date.now() + 60_000);
    addGrant('tie-last', createdAt, Date.now() - 1);
    addGrant('older-time-later-rowid', '2026-01-01T00:00:00.000Z', Date.now() + 60_000);

    const listed = store.listExecutionPermissionRequests();
    expect(listed).toHaveLength(2);
    expect(listed.find((item) => item.id === request.id).grant).toEqual(
      store.getExecutionPermissionGrant(handoff.id, request.id));
    expect(listed.find((item) => item.id === request.id).grant).toMatchObject({
      grantId: 'tie-last', status: 'revoked', expired: true, revokedAt: null,
    });
    expect(listed.find((item) => item.id === grantlessRequest.id).grant).toBeNull();
  });

  it('rejects unsafe or retroactive scope input and cannot queue, claim, create, or prompt in the production default', async () => {
    const { store } = openStore();
    const handoff = await createHandoff(store);
    const dto = executionPermissionRequestInput();
    expect(dto.safeParse(permissionInput(handoff.id)).success).toBe(true);
    expect(dto.safeParse({ ...permissionInput(handoff.id), credentials: 'token' }).success).toBe(false);
    const invalid = [
      permissionInput(handoff.id, { directories: ['../secret'] }),
      permissionInput(handoff.id, { directories: ['C:/private'] }),
      permissionInput(handoff.id, { directories: [' reports'] }),
      permissionInput(handoff.id, { directories: ['reports/folder.'] }),
      permissionInput(handoff.id, { domains: ['127.0.0.1'] }),
      permissionInput(handoff.id, { domains: ['user@docs.example.org'] }),
      permissionInput(handoff.id, { domains: ['https://docs.example.org'] }),
      permissionInput(handoff.id, { sideEffects: ['read_only', 'publish_or_send'] }),
    ];
    for (const input of invalid) expect(() => store.createExecutionPermissionRequest(input)).toThrow();
    expect(store.listExecutionPermissionRequests()).toEqual([]);

    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed', execution_session_id='old-session', execution_request_id='old-request' WHERE id=?`).run(handoff.id);
    expect(() => store.createExecutionPermissionRequest(permissionInput(handoff.id))).toThrow('execution-permission-request-requires-unstarted-handoff');
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='pending', execution_session_id=NULL, execution_request_id=NULL WHERE id=?`).run(handoff.id);

    const { store: legacy } = openStoreWithOptions({ executionIsolation: () => true });
    const legacyHandoff = await createHandoff(legacy);
    expect(() => legacy.queueHandoffExecution(legacyHandoff.id)).toThrow('execution-isolation-unverified');

    const calls = { create: 0, prompt: 0 };
    const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create() { calls.create++; return { sessionId: 'unexpected' }; },
      async prompt() { calls.prompt++; return { accepted: true }; },
      async *follow() {},
    } });
    await expect(executor.start(handoff.id)).rejects.toThrow('execution-isolation-unverified');
    expect(() => store.queueHandoffExecution(handoff.id)).toThrow('execution-isolation-unverified');
    expect(() => store.claimHandoffExecution(handoff.id, 'request-test')).toThrow('execution-isolation-unverified');
    expect(store.claimNextQueuedExecution('request-test', 'session-test')).toBeNull();
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null, queue: null });
    expect(calls).toEqual({ create: 0, prompt: 0 });
    await executor.dispose();
  });

  it('binds queue, claim, create, and prompt checks to the same authorized handoff', async () => {
    const checkpoints = [];
    let allowedHandoffId;
    const { store } = openStore((context) => { checkpoints.push(context); return context?.handoffId === allowedHandoffId; });
    const allowed = await createHandoff(store, '任务 A');
    const denied = await createHandoff(store, '任务 B');
    allowedHandoffId = allowed.id;
    const calls = { create: 0, prompt: 0 };
    let promptRequestId;
    const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create({ sessionId }) { calls.create++; return { sessionId }; },
      async prompt({ requestId }) { calls.prompt++; promptRequestId = requestId; return { accepted: true }; },
      async *follow() {},
    } });
    await executor.start(allowed.id);
    await expect(executor.start(denied.id)).rejects.toThrow('execution-isolation-unverified');
    expect(checkpoints.filter((item) => item.handoffId === allowed.id).map((item) => item.phase)).toEqual(['queue', 'claim', 'create', 'prompt']);
    const allowedChecks = checkpoints.filter((item) => item.handoffId === allowed.id);
    expect(allowedChecks[0]).toEqual({ handoffId: allowed.id, phase: 'queue' });
    expect(allowedChecks[1]).toMatchObject({ handoffId: allowed.id, phase: 'claim', requestId: expect.any(String), sessionId: expect.any(String) });
    expect(allowedChecks[2]).toEqual({ ...allowedChecks[1], phase: 'create' });
    expect(allowedChecks[3]).toEqual({ ...allowedChecks[1], phase: 'prompt' });
    expect(promptRequestId).toBe(allowedChecks[1].requestId);
    expect(checkpoints.at(-1)).toEqual({ handoffId: denied.id, phase: 'queue' });
    expect(calls).toEqual({ create: 1, prompt: 1 });
    expect(store.getHandoff(denied.id).execution).toMatchObject({ status: 'pending', queue: null });
    await executor.dispose();
  });

  it('pauses claim and create denials, continues the queue, and sends no prompt if the gate closes after create', async () => {
    const claimContexts = [];
    const { store: claimStore } = openStore((context) => {
      claimContexts.push(context);
      if (context?.phase === 'claim' && context.handoffId === claimDenied.id) throw new Error('synthetic gate lookup failed');
      if (context?.phase === 'create' && context.handoffId === createDenied.id) return false;
      return true;
    });
    const claimDenied = await createHandoff(claimStore, 'claim 阶段拒绝');
    const createDenied = await createHandoff(claimStore, 'create 阶段拒绝');
    const following = await createHandoff(claimStore, '下一个任务仍可调度');
    claimStore.queueHandoffExecution(claimDenied.id);
    claimStore.queueHandoffExecution(createDenied.id);
    claimStore.queueHandoffExecution(following.id);
    const blockedCalls = { create: 0, prompt: 0 };
    const blockedExecutor = new HandoffExecutor({ store: claimStore, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create({ sessionId }) { blockedCalls.create++; return { sessionId }; },
      async prompt() { blockedCalls.prompt++; return { accepted: true }; },
      async *follow() {},
    } });
    await blockedExecutor.start(claimDenied.id);
    expect(claimStore.getHandoff(claimDenied.id).execution).toMatchObject({ status: 'queued_paused', queue: { state: 'queued_paused', pauseReason: '独立隔离未验证；任务未启动' } });
    expect(claimStore.getHandoff(createDenied.id).execution).toMatchObject({ status: 'queued_paused', requestId: null, sessionId: null, queue: { state: 'queued_paused', pauseReason: '独立隔离未验证；任务未启动' } });
    expect(claimStore.getHandoff(following.id).execution.status).not.toBe('pending');
    const deniedClaimChecks = claimContexts.filter((item) => item.handoffId === claimDenied.id);
    expect(deniedClaimChecks.map((item) => item.phase)).toEqual(['queue', 'claim']);
    expect(deniedClaimChecks[1]).toMatchObject({ handoffId: claimDenied.id, requestId: expect.any(String), sessionId: expect.any(String) });
    const deniedCreateChecks = claimContexts.filter((item) => item.handoffId === createDenied.id);
    expect(deniedCreateChecks.map((item) => item.phase)).toEqual(['queue', 'claim', 'create']);
    expect(deniedCreateChecks[2]).toMatchObject({ handoffId: createDenied.id, requestId: expect.any(String), sessionId: expect.any(String) });
    expect(claimContexts.filter((item) => item.handoffId === following.id).map((item) => item.phase)).toEqual(['queue', 'claim', 'create', 'prompt']);
    expect(blockedCalls).toEqual({ create: 1, prompt: 1 });
    await blockedExecutor.dispose();

    let enabled = true;
    const promptContexts = [];
    const { store: changedStore } = openStore((context) => { promptContexts.push(context); return enabled; });
    const afterCreate = await createHandoff(changedStore, 'create 后撤权');
    const calls = { create: 0, prompt: 0, follow: 0 };
    const executor = new HandoffExecutor({ store: changedStore, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create({ sessionId }) { calls.create++; enabled = false; return { sessionId }; },
      async prompt() { calls.prompt++; return { accepted: true }; },
      async *follow() { calls.follow++; },
    } });
    await executor.start(afterCreate.id);
    expect(changedStore.getHandoff(afterCreate.id).execution).toMatchObject({
      status: 'failed', sessionId: expect.stringMatching(/^session-/), requestId: expect.any(String),
      error: '隔离条件在会话创建后变化；已创建空会话但未发送任务提示',
    });
    expect(promptContexts.map((item) => item.phase)).toEqual(['queue', 'claim', 'create', 'prompt']);
    expect(promptContexts[3]).toEqual({ ...promptContexts[1], phase: 'prompt' });
    expect(promptContexts[2]).toEqual({ ...promptContexts[1], phase: 'create' });
    expect(calls).toEqual({ create: 1, prompt: 0, follow: 0 });
    await executor.dispose();
  });

  it('blocks an old queue, allows safe cancellation and read-only refresh, and retains the injected synthetic execution path', async () => {
    const { store: seeded, stateDir } = openStore(testExecutionIsolation);
    const queued = await createHandoff(seeded, '旧队列任务');
    const running = await createHandoff(seeded, '既有 Session 追读');
    seeded.queueHandoffExecution(queued.id);
    seeded.claimHandoffExecution(running.id, 'old-request');
    seeded.setHandoffSession(running.id, 'session-existing');
    seeded.markHandoffRunning(running.id);
    seeded.failHandoffExecution(running.id, '旧 Host 中断', 'interrupted');
    closeStore(seeded);

    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    const calls = { create: 0, prompt: 0, follow: 0 };
    const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create() { calls.create++; return {}; },
      async prompt() { calls.prompt++; return { accepted: true }; },
      async *follow({ address }) {
        calls.follow++;
        const events = [
          { type: 'turn/start', seq: 1, data: { turn: 2 } },
          { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: 'old-request' } } },
          { type: 'assistant/message', seq: 3, data: { turn: 2, message: { content: [{ type: 'text', text: '{"version":1,"summary":"旧会话追读结果","metrics":[]}' }] } } },
          { type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'completed' } } },
        ];
        expect(address).toEqual({ kind: 'session', sessionId: 'session-existing' });
        for (const event of events) yield { type: 'event', event };
      },
    } });
    const before = store.getHandoff(queued.id);
    await expect(executor.start(queued.id)).rejects.toThrow('execution-isolation-unverified');
    expect(store.getHandoff(queued.id).execution).toMatchObject({ status: 'queued_paused', sessionId: null, requestId: null, queue: { state: 'queued_paused' } });
    expect(store.getHandoff(queued.id).execution).toMatchObject({ queue: { pauseReason: 'Host 已重启；需用户明确继续' } });
    expect((await executor.cancelQueued(queued.id)).execution.status).toBe('cancelled');
    await executor.refresh(running.id);
    for (let attempt = 0; attempt < 50 && store.getHandoff(running.id).execution.status !== 'completed'; attempt++) await new Promise((resolve) => setImmediate(resolve));
    expect(store.getHandoff(running.id).execution.result.summary).toBe('旧会话追读结果');
    expect(calls).toEqual({ create: 0, prompt: 0, follow: 1 });
    expect(store.getHandoff(queued.id).goal).toBe(before.goal);

    await executor.dispose();
    closeStore(store);
    const { store: synthetic } = openStore(testExecutionIsolation);
    const ordinary = await createHandoff(synthetic, '合成执行仍可回归');
    let requestId;
    const testExecutor = new HandoffExecutor({ store: synthetic, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create({ sessionId }) { return { sessionId }; },
      async prompt(input) { requestId = input.requestId; return { accepted: true }; },
      async *follow() {
        yield { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } };
        yield { type: 'event', event: { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } } };
        yield { type: 'event', event: { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: '{"version":1,"summary":"合成回归完成","metrics":[]}' }] } } } };
        yield { type: 'event', event: { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } } };
      },
    } });
    await testExecutor.start(ordinary.id);
    for (let attempt = 0; attempt < 50 && synthetic.getHandoff(ordinary.id).execution.status !== 'completed'; attempt++) await new Promise((resolve) => setImmediate(resolve));
    expect(synthetic.getHandoff(ordinary.id).execution.status).toBe('completed');
    await testExecutor.dispose();
  });

  it('requires an explicit, current proof bound to the selected task scope and never treats bare true as trusted', async () => {
    let selectedId;
    const adapter = {
      selectPermissionRequestId: () => selectedId,
      proveExecutionScope: (evidence) => ({
        verified: true, authorizationVerified: true, authorizationRef: 'synthetic-authorization', isolationApplied: true, phase: evidence.phase, handoffId: evidence.handoffId,
        requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature,
        expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-scope-runner-v1',
      }),
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
    const handoff = await createHandoff(store, '精确范围合成任务');
    const permission = store.createExecutionPermissionRequest(permissionInput(handoff.id));
    selectedId = permission.id;
    expect(store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'queue' })).toMatchObject({
      mode: 'trusted-scope-proof', permissionRequestId: permission.id,
      permissionRequestStatus: 'recorded_unverified', scopeSignature: expect.any(String),
    });
    store.queueHandoffExecution(handoff.id);
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'claim', requestId: 'r', sessionId: 's' })).not.toThrow();

    const other = await createHandoff(store, '另一任务');
    expect(() => store.assertExecutionIsolation({ handoffId: other.id, phase: 'queue' })).toThrow('execution-isolation-unverified');
    const secondPermission = store.createExecutionPermissionRequest(permissionInput(handoff.id, { directories: ['reports/other'] }));
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='starting', execution_request_id='r', execution_session_id='s' WHERE id=?").run(handoff.id);
    store.db.prepare("UPDATE workbench_execution_queue SET state='claimed' WHERE handoff_id=?").run(handoff.id);
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'create', requestId: 'r', sessionId: 's' })).not.toThrow();
    selectedId = secondPermission.id;
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'prompt', requestId: 'r', sessionId: 's' })).toThrow('execution-isolation-unverified');
  });

  it('routes all four trusted checks and scoped creation/prompt through one exact permission record', async () => {
    let permissionId;
    const phases = [];
    const adapter = {
      selectPermissionRequestId: () => permissionId,
      proveExecutionScope: (evidence) => {
        phases.push(evidence);
        return {
          verified: true, authorizationVerified: true, authorizationRef: 'synthetic-authorization', isolationApplied: true,
          phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
          permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-scope-runner-v1',
        };
      },
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
    const handoff = await createHandoff(store, '同一范围四阶段验证');
    const permission = store.createExecutionPermissionRequest(permissionInput(handoff.id));
    store.createExecutionPermissionRequest(permissionInput(handoff.id, { directories: ['reports/other'] }));
    permissionId = permission.id;
    const calls = { scopedCreate: 0, scopedPrompt: 0, unscopedCreate: 0, unscopedPrompt: 0 };
    const received = [];
    const executor = new HandoffExecutor({
      store, cwd: 'C:\\synthetic\\sessions',
      sessionController: {
        async create() { calls.unscopedCreate++; return {}; },
        async prompt() { calls.unscopedPrompt++; return { accepted: true }; },
        async *follow() {},
      },
      scopedRunner: {
        runnerId: 'synthetic-scope-runner-v1',
        async *follow() {},
        async page() { return { records: [], hasMore: false }; },
        async create({ sessionId, scopeProof }) { calls.scopedCreate++; received.push(scopeProof); return { sessionId }; },
        async prompt({ scopeProof }) { calls.scopedPrompt++; received.push(scopeProof); return { accepted: true }; },
      },
    });
    await executor.start(handoff.id);
    expect(phases.map((item) => item.phase)).toEqual(['queue', 'claim', 'create', 'prompt']);
    expect(phases.every((item) => item.handoffId === handoff.id && item.permissionRequestId === permission.id
      && item.permissionRequestStatus === 'recorded_unverified' && item.scopeSignature === received[0].scopeSignature)).toBe(true);
    expect(received.map((item) => item.scope.directories)).toEqual([['reports/quarterly summary'], ['reports/quarterly summary']]);
    expect(received.map((item) => item.scope.domains)).toEqual([['docs.example.org'], ['docs.example.org']]);
    expect(calls).toEqual({ scopedCreate: 1, scopedPrompt: 1, unscopedCreate: 0, unscopedPrompt: 0 });
    await executor.dispose();
  });

  it('keeps the queue-time permission and authorization binding through claim and create', async () => {
    let selectedId;
    let authorizationRef = 'approved-ref-v1';
    let mutateSelectionAfterQueue = false;
    let mutateAuthorizationAfterClaim = false;
    const adapter = {
      selectPermissionRequestId: () => selectedId,
      proveExecutionScope: (evidence) => {
        const proof = {
          authorizationVerified: true, authorizationRef, isolationApplied: true,
          phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
          permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-queue-proof-v1',
        };
        if (evidence.phase === 'queue' && mutateSelectionAfterQueue) selectedId = alternateId;
        if (evidence.phase === 'claim' && mutateAuthorizationAfterClaim) authorizationRef = 'changed-ref-v2';
        return proof;
      },
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
    const handoff = await createHandoff(store, '排队时范围固定');
    const original = store.createExecutionPermissionRequest(permissionInput(handoff.id));
    const alternate = store.createExecutionPermissionRequest(permissionInput(handoff.id, { directories: ['reports/other'] }));
    let alternateId = alternate.id;
    selectedId = original.id;
    const calls = { create: 0, prompt: 0, scopedCreate: 0, scopedPrompt: 0 };
    const phases = [];
    const originalProve = adapter.proveExecutionScope;
    adapter.proveExecutionScope = (evidence) => { phases.push(evidence.phase); return originalProve(evidence); };
    const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create({ sessionId }) { calls.create++; return { sessionId }; },
      async prompt() { calls.prompt++; return { accepted: true }; },
      async *follow() {},
    }, scopedRunner: {
      runnerId: 'synthetic-queue-proof-v1',
      async create({ sessionId }) { calls.scopedCreate++; return { sessionId }; },
      async prompt() { calls.scopedPrompt++; return { accepted: true }; },
      async *follow() {},
      async page() { return { records: [], hasMore: false }; },
    } });
    mutateSelectionAfterQueue = true;
    await executor.start(handoff.id);
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'queued_paused', requestId: null, sessionId: null, queue: { state: 'queued_paused' } });
    expect(phases).toEqual(['queue', 'claim']);
    expect(calls).toEqual({ create: 0, prompt: 0, scopedCreate: 0, scopedPrompt: 0 });

    mutateSelectionAfterQueue = false;
    selectedId = alternate.id;
    expect(store.queueHandoffExecution(handoff.id).execution.queue.state).toBe('queued');
    mutateAuthorizationAfterClaim = true;
    phases.length = 0;
    await executor.start(handoff.id);
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'queued_paused', requestId: null, sessionId: null, queue: { state: 'queued_paused' } });
    expect(phases).toEqual(['claim', 'create']);
    expect(calls).toEqual({ create: 0, prompt: 0, scopedCreate: 0, scopedPrompt: 0 });
    await executor.dispose();
  });

  it('binds exact expiry and runner ID across the queued claim before any create or prompt', async () => {
    for (const changedField of ['expiresAt', 'runnerId']) {
      let permissionId;
      let changed = false;
      let expiresAt = fixedScopeProofExpiresAt;
      let runnerId = 'synthetic-bound-runner-v1';
      const phases = [];
      const adapter = {
        selectPermissionRequestId: () => permissionId,
        proveExecutionScope: (evidence) => {
          phases.push(evidence.phase);
          const proof = { authorizationVerified: true, authorizationRef: 'same-auth-ref', isolationApplied: true,
            phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
            permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, expiresAt, runnerId };
          if (evidence.phase === 'queue') {
            changed = true;
            if (changedField === 'expiresAt') expiresAt += 1;
            else runnerId = 'synthetic-other-runner-v1';
          }
          return proof;
        },
      };
      const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
      const handoff = await createHandoff(store, '队列 proof 字段绑定');
      permissionId = store.createExecutionPermissionRequest(permissionInput(handoff.id)).id;
      const calls = { scopedCreate: 0, scopedPrompt: 0, ordinaryCreate: 0, ordinaryPrompt: 0 };
      const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: {
        async create() { calls.ordinaryCreate++; return {}; }, async prompt() { calls.ordinaryPrompt++; return { accepted: true }; }, async *follow() {},
      }, scopedRunner: {
        runnerId: 'synthetic-bound-runner-v1', async *follow() {}, async page() { return { records: [], hasMore: false }; },
        async create() { calls.scopedCreate++; return {}; }, async prompt() { calls.scopedPrompt++; return { accepted: true }; },
      } });
      await executor.start(handoff.id);
      expect(changed).toBe(true);
      expect(phases).toEqual(['queue', 'claim']);
      expect(store.getHandoff(handoff.id).execution.status).toBe('queued_paused');
      expect(calls).toEqual({ scopedCreate: 0, scopedPrompt: 0, ordinaryCreate: 0, ordinaryPrompt: 0 });
      await executor.dispose();
    }
  });

  it('rejects a proof runner ID that differs from the actual scoped runner before create', async () => {
    let permissionId;
    const adapter = {
      selectPermissionRequestId: () => permissionId,
      proveExecutionScope: (evidence) => ({ verified: true, authorizationVerified: true, authorizationRef: 'synthetic-authorization', isolationApplied: true,
        phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature,
        expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-proof-runner-v1' }),
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
    const handoff = await createHandoff(store, 'proof runner 与实际 runner 不匹配');
    permissionId = store.createExecutionPermissionRequest(permissionInput(handoff.id)).id;
    const calls = { scopedCreate: 0, scopedPrompt: 0, ordinaryCreate: 0, ordinaryPrompt: 0 };
    const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create() { calls.ordinaryCreate++; return {}; }, async prompt() { calls.ordinaryPrompt++; return { accepted: true }; }, async *follow() {},
    }, scopedRunner: {
      runnerId: 'synthetic-actual-runner-v1', async *follow() {}, async page() { return { records: [], hasMore: false }; },
      async create() { calls.scopedCreate++; return {}; }, async prompt() { calls.scopedPrompt++; return { accepted: true }; },
    } });
    await executor.start(handoff.id);
    expect(store.getHandoff(handoff.id).execution.status).toBe('queued_paused');
    expect(calls).toEqual({ scopedCreate: 0, scopedPrompt: 0, ordinaryCreate: 0, ordinaryPrompt: 0 });
    await executor.dispose();
  });

  it('migrates an old queued row without a binding as paused and never auto-claims it', async () => {
    const { store, stateDir } = openStore(testExecutionIsolation);
    const handoff = await createHandoff(store, '存量未绑定队列');
    store.queueHandoffExecution(handoff.id);
    closeStore(store);
    const legacyDb = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    legacyDb.exec('ALTER TABLE workbench_execution_queue DROP COLUMN scope_binding_sha256');
    legacyDb.close();

    const migrated = new WorkbenchStore(stateDir);
    stores.push(migrated);
    expect(migrated.db.prepare('PRAGMA table_info(workbench_execution_queue)').all().map((column) => column.name)).toContain('scope_binding_sha256');
    expect(migrated.getHandoff(handoff.id).execution).toMatchObject({ status: 'queued_paused', requestId: null, sessionId: null, queue: { state: 'queued_paused' } });
    expect(migrated.db.prepare('SELECT scope_binding_sha256 FROM workbench_execution_queue WHERE handoff_id=?').get(handoff.id).scope_binding_sha256).toBeNull();
    expect(migrated.claimNextQueuedExecution('legacy-request', 'legacy-session', handoff.id)).toBeNull();
  });

  it('clears the persisted runner ID when an unstarted claim is released for safe retry', async () => {
    const { store } = openStore(testExecutionIsolation);
    const handoff = await createHandoff(store);
    store.queueHandoffExecution(handoff.id);
    const claim = store.claimNextQueuedExecution('request-synthetic', 'session-synthetic', handoff.id);
    expect(claim.execution.status).toBe('starting');
    store.bindExecutionSource(handoff.id, 'request-synthetic', 'session-synthetic', 'synthetic-runner-v1');
    store.releaseUnstartedExecutionClaim(handoff.id, 'request-synthetic', 'session-synthetic');
    expect(store.db.prepare('SELECT execution_source_id, execution_status FROM workbench_handoffs WHERE id=?').get(handoff.id))
      .toEqual({ execution_source_id: null, execution_status: 'pending' });
    expect(() => store.bindExecutionSource(handoff.id, 'request-synthetic', 'session-synthetic', 'runner/with/path')).toThrow('invalid-execution-source-id');
  });

  it('does not let a valid scope proof fall through to the unscoped DSH controller', async () => {
    let permissionId;
    const adapter = {
      selectPermissionRequestId: () => permissionId,
      proveExecutionScope: (evidence) => ({
        verified: true, authorizationVerified: true, authorizationRef: 'synthetic-authorization', isolationApplied: true,
        phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-scope-runner-v1',
      }),
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
    const handoff = await createHandoff(store);
    permissionId = store.createExecutionPermissionRequest(permissionInput(handoff.id)).id;
    const calls = { create: 0, prompt: 0 };
    const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create() { calls.create++; return {}; },
      async prompt() { calls.prompt++; return { accepted: true }; },
      async *follow() {},
    } });
    const result = await executor.start(handoff.id);
    expect(result.execution).toMatchObject({ status: 'queued_paused', requestId: null, sessionId: null });
    expect(calls).toEqual({ create: 0, prompt: 0 });
    await executor.dispose();
  });

  it('does not create or prompt when persistent scoped-source binding fails', async () => {
    let permissionId;
    const adapter = {
      selectPermissionRequestId: () => permissionId,
      proveExecutionScope: (evidence) => ({
        verified: true, authorizationVerified: true, authorizationRef: 'synthetic-authorization', isolationApplied: true,
        phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-scoped-runner-v1',
      }),
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
    const handoff = await createHandoff(store);
    permissionId = store.createExecutionPermissionRequest(permissionInput(handoff.id)).id;
    store.bindExecutionSource = () => { throw new Error('synthetic SQLite bind failure'); };
    const calls = { create: 0, prompt: 0 };
    const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: {
      async create() { calls.create++; return {}; },
      async prompt() { calls.prompt++; return { accepted: true }; },
      async *follow() {},
    }, scopedRunner: {
      runnerId: 'synthetic-scoped-runner-v1', async create() { calls.create++; return {}; }, async prompt() { calls.prompt++; return { accepted: true }; },
      async *follow() {}, async page() { return { records: [], hasMore: false }; },
    } });
    const result = await executor.start(handoff.id);
    expect(result.execution).toMatchObject({ status: 'queued_paused', requestId: null, sessionId: null });
    expect(calls).toEqual({ create: 0, prompt: 0 });
    await executor.dispose();
  });

  it('rejects asynchronous proof adapters and observes rejected promises', async () => {
    const rejected = Promise.reject(new Error('synthetic async adapter failure'));
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: {
      selectPermissionRequestId: () => rejected,
      proveExecutionScope() { throw new Error('unreachable'); },
    } });
    const handoff = await createHandoff(store);
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'queue' })).toThrow('execution-isolation-unverified');
    await expect(rejected).rejects.toThrow('synthetic async adapter failure');
  });

  it('refuses changed task authorization after create and does not use the unscoped session controller', async () => {
    let permissionId;
    let authorizationRef = 'synthetic-authorization-before';
    const proofAdapter = {
      selectPermissionRequestId: () => permissionId,
      proveExecutionScope: (evidence) => ({
        verified: true, authorizationVerified: true, authorizationRef, isolationApplied: true,
        phase: evidence.phase, handoffId: evidence.handoffId,
        requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature,
        expiresAt: fixedScopeProofExpiresAt, runnerId: 'synthetic-scope-runner-v1',
      }),
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: proofAdapter });
    const handoff = await createHandoff(store, '创建后授权状态变化');
    permissionId = store.createExecutionPermissionRequest(permissionInput(handoff.id)).id;
    const calls = { scopedCreate: 0, scopedPrompt: 0, unscopedCreate: 0, unscopedPrompt: 0 };
    const executor = new HandoffExecutor({
      store, cwd: 'C:\\synthetic\\sessions',
      sessionController: {
        async create() { calls.unscopedCreate++; return {}; },
        async prompt() { calls.unscopedPrompt++; return { accepted: true }; },
        async *follow() {},
      },
      scopedRunner: {
        runnerId: 'synthetic-scope-runner-v1',
        async *follow() {},
        async page() { return { records: [], hasMore: false }; },
        async create({ sessionId }) {
          calls.scopedCreate++;
          authorizationRef = 'synthetic-authorization-after';
          return { sessionId };
        },
        async prompt() { calls.scopedPrompt++; return { accepted: true }; },
      },
    });
    await executor.start(handoff.id);
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'failed', error: '隔离条件在会话创建后变化；已创建空会话但未发送任务提示' });
    expect(calls).toEqual({ scopedCreate: 1, scopedPrompt: 0, unscopedCreate: 0, unscopedPrompt: 0 });
    await executor.dispose();
  });

  it('rejects expired and mismatched proofs', async () => {
    let selectedId;
    let expiresAt = Date.now() + 60_000;
    let wrongPhase = false;
    const adapter = {
      selectPermissionRequestId: () => selectedId,
      proveExecutionScope: (evidence) => ({
        verified: true, authorizationVerified: true, authorizationRef: 'synthetic-authorization', isolationApplied: true,
        phase: wrongPhase ? 'prompt' : evidence.phase, handoffId: evidence.handoffId,
        requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, expiresAt, runnerId: 'synthetic-scope-runner-v1',
      }),
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
    const handoff = await createHandoff(store);
    selectedId = store.createExecutionPermissionRequest(permissionInput(handoff.id)).id;
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'queue' })).not.toThrow();
    wrongPhase = true;
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'claim', requestId: 'r', sessionId: 's' })).toThrow('execution-isolation-unverified');
    wrongPhase = false;
    expiresAt = Date.now() - 1;
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'claim', requestId: 'r', sessionId: 's' })).toThrow('execution-isolation-unverified');
  });

  it('records fixture scopes idempotently and shows an explicitly unverified task-bound receipt', async () => {
    const adapter = createFixtureAdapter();
    const workspace = await adapter.getWorkspace();
    const handoff = workspace.handoffs.find((item) => item.id === 'fixture-handoff-queued-paused');
    const input = permissionInput(handoff.id);
    const request = await adapter.createExecutionPermissionRequest(input);
    expect(await adapter.createExecutionPermissionRequest({ ...input, tools: [...input.tools].reverse() })).toEqual(request);
    expect((await adapter.getWorkspace()).executionPermissionRequests).toEqual([request]);
    expect((await adapter.getWorkspace()).handoffs).toEqual(workspace.handoffs);
    const markup = renderToStaticMarkup(React.createElement(ExecutionPermissionPanel, {
      handoff, requests: [request], busy: false, formatDate: (value) => value, onSubmit: async () => request,
    }));
    expect(markup).toContain('未验证 / 未授权');
    expect(markup).toContain('继续已批准的队列任务');
    expect(markup).toContain('reports/quarterly summary');
    expect(markup).toContain('docs.example.org');
    expect(markup).not.toContain('记录接受');
  });

  it('keeps revocation separate from the outcome of the original execution when rendering a saved grant', async () => {
    const adapter = createFixtureAdapter();
    const workspace = await adapter.getWorkspace();
    const handoff = workspace.handoffs.find((item) => item.id === 'fixture-handoff-queued-paused');
    const request = await adapter.createExecutionPermissionRequest(permissionInput(handoff.id));
    const grant = { status: 'revoked', expiresAt: Date.now() + 60_000, requestId: 'original-execution-request' };
    const render = (savedGrant) => renderToStaticMarkup(React.createElement(ExecutionPermissionPanel, {
      handoff, requests: [{ ...request, grant: savedGrant }], busy: false, formatDate: (value) => value,
    }));
    expect(render(grant)).toContain('原执行请求 <code>original-execution-request</code> 的结果请在任务详情核对');
    expect(render({ ...grant, requestId: null })).not.toContain('原执行请求');
  });

  it('preserves exact terminal argv, distinguishes parameter changes, and remains idempotent after reopen', async () => {
    const { store, stateDir } = openStore();
    const handoff = await createHandoff(store, '记录合成终端范围');
    const commands = [['git', 'status', '--short'], ['node', 'path with spaces', '']];
    const input = permissionInput(handoff.id, {
      tools: ['terminal'], directories: ['project root/src'], domains: [],
      sideEffects: ['write_project_files'], terminalCommands: commands,
    });
    const first = store.createExecutionPermissionRequest(input);
    expect(first.terminalCommands).toEqual(commands);
    expect(store.createExecutionPermissionRequest(input)).toEqual(first);

    const changedCommands = [['git', 'status', '--short', ''], commands[1]];
    const changed = store.createExecutionPermissionRequest({ ...input, terminalCommands: changedCommands });
    expect(changed.id).not.toBe(first.id);
    expect(changed.terminalCommands).toEqual(changedCommands);
    expect(store.listExecutionPermissionRequests()).toHaveLength(2);

    closeStore(store);
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(reopened.listExecutionPermissionRequests()).toEqual(expect.arrayContaining([
      { ...changed, grant: null }, { ...first, grant: null },
    ]));
    expect(reopened.listExecutionPermissionRequests()).toHaveLength(2);
    expect(reopened.createExecutionPermissionRequest(input)).toEqual(first);
  });

  it('rejects missing or mismatched permission resources and migrates rows from a schema without terminal argv', async () => {
    const { store, stateDir } = openStore();
    const handoff = await createHandoff(store, '校验权限范围');
    const dto = executionPermissionRequestInput();
    const invalid = [
      permissionInput(handoff.id, {
        tools: ['terminal'], directories: ['src'], domains: [], sideEffects: ['write_project_files'], terminalCommands: [],
      }),
      permissionInput(handoff.id, {
        tools: ['terminal'], directories: [], domains: [], sideEffects: ['write_project_files'], terminalCommands: [['git', 'status']],
      }),
      permissionInput(handoff.id, { tools: ['browser'], directories: [], domains: [], sideEffects: ['read_only'] }),
      permissionInput(handoff.id, { tools: ['browser'], directories: [], domains: ['docs.example.org'], sideEffects: ['write_project_files'] }),
      permissionInput(handoff.id, { tools: ['project_files'], directories: ['reports'], domains: [], sideEffects: ['contact_external_service'] }),
      permissionInput(handoff.id, { terminalCommands: [['git', 'status']] }),
    ];
    for (const input of invalid) {
      expect(dto.safeParse(input).success).toBe(false);
      expect(() => store.createExecutionPermissionRequest(input)).toThrow();
    }
    expect(store.listExecutionPermissionRequests()).toEqual([]);

    const nonterminalInput = permissionInput(handoff.id);
    const nonterminal = store.createExecutionPermissionRequest(nonterminalInput);
    const terminal = store.createExecutionPermissionRequest(permissionInput(handoff.id, {
      tools: ['terminal'], directories: ['src'], domains: [], sideEffects: ['write_project_files'], terminalCommands: [['git', 'status']],
    }));
    const databasePath = store.databasePath;
    closeStore(store);

    const legacyDb = new DatabaseSync(databasePath);
    legacyDb.exec('ALTER TABLE workbench_execution_permission_requests DROP COLUMN terminal_commands_json');
    legacyDb.close();

    const migrated = new WorkbenchStore(stateDir);
    stores.push(migrated);
    expect(migrated.listExecutionPermissionRequests().find((item) => item.id === terminal.id)).toMatchObject({
      id: terminal.id, tools: ['terminal'], terminalCommands: [],
    });
    expect(migrated.createExecutionPermissionRequest(nonterminalInput)).toEqual(nonterminal);
    expect(migrated.listExecutionPermissionRequests()).toHaveLength(2);
  });
});
