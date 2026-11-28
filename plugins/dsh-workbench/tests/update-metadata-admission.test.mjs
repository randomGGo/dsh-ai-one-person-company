import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';

vi.mock('../src/host/desktop-product.mjs', () => ({ invokeDesktopProductAction: vi.fn(), formTeamForUnassignedTarget: vi.fn() }));

describe('automatic update metadata admission', () => {
  it('keeps automatic update discovery owner-only, bound to the current native Host, and out of the browser bridge', async () => {
    const methods = [];
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({
      Remote: (name) => () => { methods.push(name); }, TypertRemoteService: RemoteBase,
    });
    const ctx = { invocation: { peer: { principal: { kind: 'owner' } } } };
    const result = { updateAvailable: true, latest: { version: '0.1.2' } };
    const updater = { getState: vi.fn(() => ({})), checkIfDue: vi.fn(async () => result), refreshMetadata: vi.fn(async () => result), checkNow: vi.fn(), isClosing: () => false };
    const service = new Service(ctx, {}, {}, {}, updater, 'synthetic-build');
    const { hostInstanceId } = await service.getUpdateState();
    expect(methods).toContain('pageCheckForUpdateMetadata');
    expect(methods).toContain('pageRefreshUpdateMetadata');
    await expect(service.checkForUpdateMetadata(randomUUID())).rejects.toThrow('workbench-host-instance-changed');
    await expect(service.invokeBrowserBridge('checkForUpdateMetadata', [])).rejects.toThrow('unknown-browser-bridge-method');
    await expect(service.invokeBrowserBridge('refreshUpdateMetadata', [])).rejects.toThrow('unknown-browser-bridge-method');
    await expect(service.refreshUpdateMetadata(randomUUID())).rejects.toThrow('workbench-host-instance-changed');
    ctx.invocation.peer.principal.kind = 'guest';
    await expect(service.checkForUpdateMetadata(hostInstanceId)).rejects.toThrow('owner-required');
    await expect(service.refreshUpdateMetadata(hostInstanceId)).rejects.toThrow('owner-required');
    ctx.invocation.peer.principal.kind = 'owner';
    await expect(service.checkForUpdateMetadata(hostInstanceId)).resolves.toBe(result);
    await expect(service.refreshUpdateMetadata(hostInstanceId)).resolves.toBe(result);
    expect(updater.checkIfDue).toHaveBeenCalledOnce();
    expect(updater.refreshMetadata).toHaveBeenCalledOnce();
    expect(updater.checkNow).not.toHaveBeenCalled();
  });

  it('admits the imported package source check only for the current native owner and an exact digest', async () => {
    const methods = [];
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({
      Remote: (name) => () => { methods.push(name); }, TypertRemoteService: RemoteBase,
    });
    const ctx = { invocation: { peer: { principal: { kind: 'owner' } } } };
    const result = { staged: { status: 'pending-safe-install' } };
    const updater = { getState: () => ({}), verifyImportedPackage: vi.fn(async () => result), checkNow: vi.fn(), isClosing: () => false };
    const service = new Service(ctx, {}, {}, {}, updater, 'synthetic-build');
    const { hostInstanceId } = await service.getUpdateState();
    const input = { expectedArchiveDigest: 'sha256:' + 'a'.repeat(64) };
    expect(methods).toContain('pageVerifyImportedUpdatePackage');
    await expect(service.invokeBrowserBridge('verifyImportedUpdatePackage', [input])).rejects.toThrow('unknown-browser-bridge-method');
    await expect(service.verifyImportedUpdatePackage(input, randomUUID())).rejects.toThrow('workbench-host-instance-changed');
    await expect(service.verifyImportedUpdatePackage({ ...input, tag: 'v0.1.1' }, hostInstanceId)).rejects.toThrow('update-offline-stage-changed');
    ctx.invocation.peer.principal.kind = 'guest';
    await expect(service.verifyImportedUpdatePackage(input, hostInstanceId)).rejects.toThrow('owner-required');
    expect(updater.verifyImportedPackage).not.toHaveBeenCalled();
    ctx.invocation.peer.principal.kind = 'owner';
    await expect(service.verifyImportedUpdatePackage(input, hostInstanceId)).resolves.toBe(result);
    expect(updater.verifyImportedPackage).toHaveBeenCalledExactlyOnceWith(input.expectedArchiveDigest);
    expect(updater.checkNow).not.toHaveBeenCalled();
  });

});
