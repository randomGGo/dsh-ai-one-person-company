import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startBrowserBridge } from '../src/host/browser-bridge.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { createUpdateMaintenance } from '../src/host/update-maintenance.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';

const temporary = [];
const bridges = [];
const stores = [];

function tempStateDir() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-browser-bridge-'));
  temporary.push(stateDir);
  return stateDir;
}

afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.close();
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('DSH workbench Host remote admission', () => {
  it('blocks new actions on both transports and lets accepted actions settle under the same maintenance operation', async () => {
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const updater = { getState: () => ({ runningBuildTime: 'fixture-build' }), isClosing: () => false };
    let automaticActivity = true;
    let reworkOperations = 1;
    const maintenance = createUpdateMaintenance({ hasAutomaticActivity: () => automaticActivity });
    const executor = { getUpdateMaintenanceActivity: () => ({ watches: 1, operations: 0 }), resumeAfterUpdateMaintenance: vi.fn(() => Promise.resolve()) };
    const pageWrite = Promise.withResolvers();
    const bridgeWrite = Promise.withResolvers();
    const taskAdmission = Promise.withResolvers();
    const store = {
      db: { prepare: vi.fn(() => ({ all: () => [] })) },
      saveCard: vi.fn(() => bridgeWrite.promise),
      saveProjectProgress: vi.fn(() => pageWrite.promise),
    };
    const product = { invokeOwnerAction: vi.fn(() => taskAdmission.promise), getPendingRecoveredReworkOperations: () => reworkOperations };
    const ctx = { invocation: { peer: { principal: { kind: 'owner' } } } };
    const owner = new Service(ctx, store, executor, product, updater, 'fixture-build', maintenance);
    const { hostInstanceId } = await owner.getUpdateState();
    const operation = { operationId: randomUUID() };
    const other = { operationId: randomUUID() };
    const input = { method: 'saveFixture', args: [] };

    await expect(owner.beginUpdateMaintenance(operation, hostInstanceId)).rejects.toThrow('workbench-update-automation-active');
    expect((await owner.getUpdateState()).maintenance.active).toBe(false);
    automaticActivity = false;
    const admitting = owner.invokeProductAction(input, hostInstanceId);
    await expect(owner.beginUpdateMaintenance(operation, hostInstanceId)).rejects.toThrow('workbench-update-product-action-in-progress');
    taskAdmission.resolve({ saved: true });
    await admitting;
    const acceptedPage = owner.saveProjectProgress({ phase: '合成' }, hostInstanceId);
    const acceptedBridge = owner.invokeBrowserBridge('saveCard', [{ title: '合成' }]);
    const failedBridge = expect(acceptedBridge).rejects.toThrow('synthetic-write-failure');
    expect(await owner.beginUpdateMaintenance(operation, hostInstanceId)).toEqual({
      active: true, inFlightActions: 2, operationId: operation.operationId, execution: { watches: 1, operations: 1 },
    });
    await expect(owner.beginUpdateMaintenance(other, hostInstanceId)).rejects.toThrow('workbench-update-maintenance-already-owned');
    await expect(owner.endUpdateMaintenance(other, hostInstanceId)).rejects.toThrow('workbench-update-maintenance-owner-mismatch');
    await expect(owner.invokeProductAction(input, hostInstanceId)).rejects.toThrow('workbench-update-maintenance-active');
    await expect(owner.saveCard({ title: '合成' }, hostInstanceId)).rejects.toThrow('workbench-update-maintenance-active');
    await expect(owner.invokeBrowserBridge('saveCard', [{ title: '合成' }])).rejects.toThrow('workbench-update-maintenance-active');
    await expect(owner.invokeBrowserBridge('getUpdateState', [])).resolves.toHaveProperty('runningBuildTime', 'fixture-build');
    expect(product.invokeOwnerAction).toHaveBeenCalledOnce();
    expect(store.saveCard).toHaveBeenCalledOnce();

    pageWrite.resolve({ saved: true });
    bridgeWrite.reject(new Error('synthetic-write-failure'));
    reworkOperations = 0;
    await expect(acceptedPage).resolves.toEqual({ saved: true });
    await failedBridge;
    expect((await owner.getUpdateState()).maintenance).toMatchObject({ active: true, inFlightActions: 0, execution: { operations: 0 } });

    ctx.invocation.peer.principal.kind = 'guest';
    await expect(owner.endUpdateMaintenance(operation, hostInstanceId)).rejects.toThrow('owner-required');
    ctx.invocation.peer.principal.kind = 'owner';
    expect(await owner.beginUpdateMaintenance(operation, hostInstanceId)).toMatchObject({ active: true, inFlightActions: 0 });
    await expect(owner.endUpdateMaintenance(operation, hostInstanceId)).resolves.toEqual({ active: false, inFlightActions: 0 });
    await owner.endUpdateMaintenance(operation, hostInstanceId);
    expect(executor.resumeAfterUpdateMaintenance).toHaveBeenCalledOnce();
    await expect(owner.invokeProductAction(input, hostInstanceId)).resolves.toEqual({ value: { saved: true } });
  });

  it('rejects missing and stale Host instances before dispatch, even on the same build', async () => {
    const markers = [];
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({
      Remote: (name) => (_method, context) => { markers.push([name, context.name]); },
      TypertRemoteService: RemoteBase,
    });
    const ctx = { invocation: { peer: { principal: { kind: 'owner' } } } };
    const runningBuildTime = '2026-11-21T00:00:00.000Z';
    let closing = false;
    const updater = { getState: () => ({ runningBuildTime }), isClosing: () => closing };
    const store = { saveCard: vi.fn((input) => input) };
    const executor = { start: vi.fn() };
    const product = { invokeOwnerAction: vi.fn() };
    const oldHost = new Service(ctx, store, executor, product, updater, runningBuildTime);
    const host = new Service(ctx, store, executor, product, updater, runningBuildTime);
    const oldId = (await oldHost.getUpdateState()).hostInstanceId;
    const hostId = (await host.getUpdateState()).hostInstanceId;
    expect(oldId).not.toBe(hostId);
    expect(markers).toContainEqual(['pageSaveCard', 'saveCard']);
    expect(markers).not.toContainEqual(['saveCard', 'saveCard']);

    const input = { id: 'synthetic-card' };
    await expect(host.saveCard(input)).rejects.toThrow('workbench-host-instance-changed');
    await expect(host.saveCard(input, oldId)).rejects.toThrow('workbench-host-instance-changed');
    await expect(host.invokeProductAction({ method: 'test', args: [] }, oldId)).rejects.toThrow('workbench-host-instance-changed');
    await expect(host.executeHandoff('synthetic-job', oldId)).rejects.toThrow('workbench-host-instance-changed');
    closing = true;
    await expect(host.saveCard(input, hostId)).rejects.toThrow('workbench-host-closing');
    expect(store.saveCard).not.toHaveBeenCalled();
    expect(executor.start).not.toHaveBeenCalled();
    expect(product.invokeOwnerAction).not.toHaveBeenCalled();

    closing = false;
    await expect(host.saveCard(input, hostId)).resolves.toBe(input);
    expect(store.saveCard).toHaveBeenCalledOnce();
    ctx.invocation.peer.principal.kind = 'guest';
    await expect(host.saveCard(input, hostId)).rejects.toThrow('owner-required');
    expect(store.saveCard).toHaveBeenCalledOnce();
  });
});

describe('DSH local browser bridge', () => {
  it('stays disabled unless the explicit marker exists', async () => {
    const stateDir = tempStateDir();
    const bridge = await startBrowserBridge({ stateDir, dispatch: () => null });
    expect(bridge.enabled).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'browser-bridge.json'))).toBe(false);
  });

  it.each([1, 5])('handles %i denied loopback bind attempts without publishing an unusable descriptor', async (denials) => {
    const stateDir = tempStateDir();
    const descriptorPath = path.join(stateDir, 'browser-bridge.json');
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const listen = vi.spyOn(Server.prototype, 'listen');
    for (let attempt = 0; attempt < denials; attempt++) {
      listen.mockImplementationOnce(function () {
        expect(fs.existsSync(descriptorPath)).toBe(false);
        process.nextTick(() => this.emit('error', Object.assign(new Error('fixture denied bind'), { code: 'EACCES' })));
        return this;
      });
    }
    try {
      const starting = startBrowserBridge({ stateDir, dispatch: () => null });
      if (denials === 5) {
        await expect(starting).rejects.toMatchObject({ code: 'EACCES' });
        expect(listen).toHaveBeenCalledTimes(5);
        expect(fs.existsSync(descriptorPath)).toBe(false);
      } else {
        const bridge = await starting;
        bridges.push(bridge);
        expect(listen.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(listen.mock.calls.every(([, address]) => address === '127.0.0.1')).toBe(true);
        expect(fs.existsSync(descriptorPath)).toBe(true);
      }
    } finally {
      listen.mockRestore();
    }
  });

  it('requires bearer auth, rejects browser origins and unknown methods, and removes its descriptor on close', async () => {
    const stateDir = tempStateDir();
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const calls = [];
    const bridge = await startBrowserBridge({ stateDir, dispatch: async (...args) => { calls.push(args); return { cards: [] }; } });
    bridges.push(bridge);
    const descriptor = JSON.parse(fs.readFileSync(path.join(stateDir, 'browser-bridge.json'), 'utf8'));
    expect(descriptor.port).toBeGreaterThan(0);
    expect(descriptor.port).toBeGreaterThanOrEqual(49152);
    expect(descriptor.port).toBeLessThanOrEqual(65535);
    expect(Buffer.from(descriptor.token, 'base64url')).toHaveLength(32);
    const endpoint = `http://127.0.0.1:${descriptor.port}/workbench`;
    const post = (body, headers = {}) => fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
    });
    const auth = { authorization: `Bearer ${descriptor.token}` };

    expect((await post(JSON.stringify({ method: 'getWorkspace', args: [] }))).status).toBe(401);
    expect((await post(JSON.stringify({ method: 'getWorkspace', args: [] }), { ...auth, origin: 'http://localhost:4317' })).status).toBe(403);
    expect((await post(JSON.stringify({ method: 'executeHandoff', args: ['handoff-1'] }), auth)).status).toBe(400);
    expect((await post(JSON.stringify({ method: 'listDshAgentModels', args: ['unexpected'] }), auth)).status).toBe(400);
    expect((await post(JSON.stringify({ method: 'getDshAgentModel', args: [] }), auth)).status).toBe(400);
    expect((await post(JSON.stringify({ method: 'setDshAgentModel', args: [] }), auth)).status).toBe(400);
    expect((await post('{"method":"getWorkspace","args":[],"__proto__":{}}', auth)).status).toBe(400);

    const response = await post(JSON.stringify({ method: 'getWorkspace', args: [] }), auth);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, value: { cards: [] } });
    expect(calls).toEqual([['getWorkspace', []]]);

    expect((await post(JSON.stringify({ method: 'searchArchiveEntries', args: ['name-only'] }), auth)).status).toBe(200);
    expect((await post(JSON.stringify({ method: 'searchArchiveEntries', args: ['body-hit', { searchContent: true, relativePath: '02-项目档案' }] }), auth)).status).toBe(200);
    expect(calls.slice(1)).toEqual([
      ['searchArchiveEntries', ['name-only']],
      ['searchArchiveEntries', ['body-hit', { searchContent: true, relativePath: '02-项目档案' }]],
    ]);

    await bridge.close();
    expect(fs.existsSync(path.join(stateDir, 'browser-bridge.json'))).toBe(false);
  });

  it('round-trips Native text authorization Owner actions with their exact bridge arity', async () => {
    const stateDir = tempStateDir();
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const calls = [];
    const bridge = await startBrowserBridge({ stateDir, dispatch: async (method, args) => { calls.push([method, args]); return { method }; } });
    bridges.push(bridge);
    const descriptor = JSON.parse(fs.readFileSync(path.join(stateDir, 'browser-bridge.json'), 'utf8'));
    const endpoint = `http://127.0.0.1:${descriptor.port}/workbench`;
    const call = async (method, args) => fetch(endpoint, { method: 'POST',
      headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method, args }) });
    const input = { handoffId: 'handoff-synthetic' };
    for (const [method, args] of [
      ['getNativeTextAuthorizationPreview', [input]], ['issueNativeTextAuthorization', [input]],
      ['getNativeTextAuthorization', ['handoff-synthetic']], ['revokeNativeTextAuthorization', [input]],
    ]) {
      const response = await call(method, args);
      expect(response.status, method).toBe(200);
      expect(await response.json()).toEqual({ ok: true, value: { method } });
    }
    expect(calls).toEqual([
      ['getNativeTextAuthorizationPreview', [input]], ['issueNativeTextAuthorization', [input]],
      ['getNativeTextAuthorization', ['handoff-synthetic']], ['revokeNativeTextAuthorization', [input]],
    ]);
    expect((await call('getNativeTextAuthorization', [])).status).toBe(400);
  });

  it('allows only the lifecycle Owner configuration action with one bridge argument', async () => {
    const stateDir = tempStateDir();
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const calls = [];
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, {}, {}, {
      invokeOwnerAction: async (method, args) => { calls.push([method, args]); return { enabled: true }; },
    });
    const bridge = await startBrowserBridge({ stateDir, dispatch: (method, args) => owner.invokeBrowserBridge(method, args) });
    bridges.push(bridge);
    const descriptor = JSON.parse(fs.readFileSync(path.join(stateDir, 'browser-bridge.json'), 'utf8'));
    const endpoint = `http://127.0.0.1:${descriptor.port}/workbench`;
    const call = (args) => fetch(endpoint, { method: 'POST',
      headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'configureCeoLifecyclePatrol', args }) });
    const input = { enabled: true, intervalMinutes: 60, grantId: 'synthetic-grant' };
    expect((await call([input])).status).toBe(200);
    expect((await call([])).status).toBe(400);
    expect((await call([input, 'extra'])).status).toBe(400);
    expect((await fetch(endpoint, { method: 'POST', headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'startCeoLifecyclePatrol', args: [] }) })).status).toBe(400);
    expect(calls).toEqual([['configureCeoLifecyclePatrol', [input]]]);
  });

  it('routes optional semantic operation identity through the Owner bridge', async () => {
    const stateDir = tempStateDir();
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const product = await createDesktopProduct({ store, stateDir });
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const bridge = await startBrowserBridge({ stateDir, dispatch: (method, args) => owner.invokeBrowserBridge(method, args) });
    bridges.push(bridge);
    const descriptor = JSON.parse(fs.readFileSync(path.join(stateDir, 'browser-bridge.json'), 'utf8'));
    const endpoint = `http://127.0.0.1:${descriptor.port}/workbench`;
    const call = (args) => fetch(endpoint, { method: 'POST',
      headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'cancelSemanticOperation', args }) });
    try {
      const response = await call([]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, value: { cancelled: false } });
      const identified = await call(['f49503dc-9a74-4aaa-807f-af556ab85741']);
      expect(identified.status).toBe(200);
      expect(await identified.json()).toEqual({ ok: true, value: { cancelled: false } });
      expect((await call(['arbitrary-process-id'])).status).toBe(400);
    } finally { await product.close(); }
  });

  it('rejects bodies over one mebibyte', async () => {
    const stateDir = tempStateDir();
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const bridge = await startBrowserBridge({ stateDir, dispatch: () => null });
    bridges.push(bridge);
    const descriptor = JSON.parse(fs.readFileSync(path.join(stateDir, 'browser-bridge.json'), 'utf8'));
    const response = await fetch(`http://127.0.0.1:${descriptor.port}/workbench`, {
      method: 'POST',
      headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'getWorkspace', args: [], padding: 'x'.repeat(1024 * 1024) }),
    });
    expect(response.status).toBe(413);
  });

  it('round-trips one synthetic card between the bridge and the DSH Owner service', async () => {
    const stateDir = tempStateDir();
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {
      setExecutionConcurrency: (value) => store.setExecutionConcurrency(value),
    });
    const bridge = await startBrowserBridge({ stateDir, dispatch: (method, args) => owner.invokeBrowserBridge(method, args) });
    bridges.push(bridge);
    owner.sharedWorkspace = bridge.enabled;
    const descriptor = JSON.parse(fs.readFileSync(path.join(stateDir, 'browser-bridge.json'), 'utf8'));
    const endpoint = `http://127.0.0.1:${descriptor.port}/workbench`;
    const call = async (method, args) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).value;
    };
    const post = (method, args) => fetch(endpoint, {
      method: 'POST', headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method, args }),
    });

    const created = await call('saveCard', [{ title: '合成桥接卡', projectName: '测试项目' }]);
    const stopped = await store.createAgent({
      name: '自定义岗位名', description: '合成岗位', projectName: '测试项目',
      instructions: '<!-- dsh-team-preset:video-script-storyboard:编剧 -->\n岗位草案',
    });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(stopped.id);
    const workspace = await owner.getWorkspace();
    expect(workspace.organizationCatalog).toMatchObject({ positions: expect.any(Array), skills: expect.any(Array) });
    expect(await call('getWorkspace', [])).not.toHaveProperty('organizationCatalog');
    expect(workspace.cards.find((card) => card.id === created.id)?.title).toBe('合成桥接卡');
    expect(workspace.sharedWorkspace).toBe(true);
    expect(workspace.teamProposalAgents).toContainEqual({
      id: stopped.id, name: '自定义岗位名', projectName: '测试项目', roleLabel: null,
      status: 'disabled', teamRoleMarkers: ['编剧'],
    });
    expect(workspace.agents.some((agent) => agent.id === stopped.id)).toBe(false);
    expect(workspace.teamProposalAgents.find((agent) => agent.id === stopped.id)).not.toHaveProperty('instructions');

    await owner.saveCard({ ...(await owner.getCard(created.id)), title: 'Owner 更新后的合成卡' });
    expect((await call('getCard', [created.id])).title).toBe('Owner 更新后的合成卡');
    expect(await call('setExecutionConcurrency', [{ maxConcurrent: 2 }])).toEqual({ maxConcurrent: 2, activeCount: 0, parkedCount: 0 });
    expect((await owner.getWorkspace()).executionSettings).toEqual({ maxConcurrent: 2, activeCount: 0, parkedCount: 0 });
    const malformed = await post('setExecutionConcurrency', [{ maxConcurrent: 3, unexpected: true }]);
    expect(malformed.status).toBe(400);
    expect(store.getExecutionSettings()).toEqual({ maxConcurrent: 2, activeCount: 0, parkedCount: 0 });
  });

  it('round-trips the CEO manual patrol through the authenticated Owner bridge', async () => {
    const stateDir = tempStateDir();
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const product = await createDesktopProduct({ store, stateDir });
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const bridge = await startBrowserBridge({ stateDir, dispatch: (method, args) => owner.invokeBrowserBridge(method, args) });
    bridges.push(bridge);
    const descriptor = JSON.parse(fs.readFileSync(path.join(stateDir, 'browser-bridge.json'), 'utf8'));
    const call = async (method) => {
      const response = await fetch(`http://127.0.0.1:${descriptor.port}/workbench`, {
        method: 'POST', headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method, args: [] }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).value;
    };
    try {
      const patrol = await call('runCeoManualPatrol');
      expect(patrol).toMatchObject({ kind: 'manual_read_only_patrol', source: 'workbench_host_persistent_state', id: expect.any(String) });
      expect(await call('getCeoManualPatrol')).toMatchObject({ id: patrol.id, counts: patrol.counts });
    } finally {
      await product.close();
    }
  });

  it('round-trips a context handoff through a temporary Host bridge', async () => {
    const stateDir = tempStateDir();
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const card = store.saveCard({ title: '合成接续卡', projectName: '测试项目', description: '' });
    const agent = await store.createAgent({ name: '接续测试Agent', projectName: '测试项目' });
    store.saveCard({ ...card, responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成接续测试', cardId: card.id, agentId: agent.id });
    const product = await createDesktopProduct({ store, stateDir });
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const bridge = await startBrowserBridge({ stateDir, dispatch: (method, args) => owner.invokeBrowserBridge(method, args) });
    bridges.push(bridge);
    const descriptor = JSON.parse(fs.readFileSync(path.join(stateDir, 'browser-bridge.json'), 'utf8'));
    const call = async (method, args) => {
      const response = await fetch(`http://127.0.0.1:${descriptor.port}/workbench`, {
        method: 'POST', headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).value;
    };
    try {
      const saved = await call('saveContextCheckpoint', [{ handoffId: handoff.id, expectedVersion: 0, stage: '合成阶段', progress: '已保存', blockers: [], nextStep: '读取新会话包', archiveDisposition: 'no-content-change' }]);
      expect(saved.version).toBe(1);
      const prepared = await call('prepareContextRotation', [{ handoffId: handoff.id, expectedVersion: saved.version }]);
      expect(prepared.status).toBe('ready');
      expect(await call('readContextResumePacket', [{ handoffId: handoff.id, packetVersion: prepared.packetVersion, expectedStateVersion: saved.version }]))
        .toMatchObject({ status: 'ready', checkpoint: { progress: '已保存', nextStep: '读取新会话包' } });
    } finally {
      await product.close();
    }
  });
});
