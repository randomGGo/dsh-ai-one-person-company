import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDshNativeSessionSettings, inspectDshSessionSettings, withinNativeFileContinuationScope } from '../src/host/dsh-session-settings.mjs';

const temporary = [];
function workspacePath() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-native-settings-'));
  temporary.push(folder);
  return folder;
}
afterEach(() => { for (const folder of temporary.splice(0)) fs.rmSync(folder, { recursive: true, force: true }); });

describe('native DSH session settings metadata', () => {
  it('reads native catalogs without creating sessions, changing permissions or exposing workspace paths', () => {
    const create = vi.fn();
    const set = vi.fn();
    const current = vi.fn();
    const setPolicy = vi.fn();
    const services = {
      workspaceRegistry: { list: () => [{ id: 'workspace-1', path: 'private-workspace', sessionIds: ['private-session'] }], get: vi.fn() },
      permissionPresets: { catalog: () => ({ options: [{ value: 'workspace-write', name: '工作区内修改', extra: 'private' }], defaultPreset: 'workspace-write' }), set, current },
      approval: { setPolicy } };
    const result = inspectDshSessionSettings({ sessionController: { create }, getService: (name) => services[name] });
    expect(result).toEqual({ sessionCreate: true, workspace: { available: true, count: 1 },
      permissions: { available: true, options: [{ value: 'workspace-write', name: '工作区内修改' }], defaultPreset: 'workspace-write', canSet: true, canRead: true },
      approval: { canSetPolicy: true }, executionVerified: false });
    for (const operation of [create, set, current, setPolicy]) expect(operation).not.toHaveBeenCalled();
  });

  it('reports optional services missing or failing without advertising execution acceptance', () => {
    expect(inspectDshSessionSettings().workspace).toEqual({ available: false, count: null });
    const services = { workspaceRegistry: { get() {}, list() { throw new Error('private-path'); } },
      permissionPresets: { catalog() { throw new Error('private-config'); } } };
    const broken = inspectDshSessionSettings({ getService: (name) => services[name] });
    expect(broken.workspace.reason).toBe('dsh-workspace-registry-unavailable');
    expect(broken.permissions.reason).toBe('dsh-permission-presets-unavailable');
    expect(JSON.stringify(broken)).not.toContain('private-');
    expect(broken.executionVerified).toBe(false);
    expect(inspectDshSessionSettings({ getService() { throw new Error('unregistered-service'); } }).permissions.available).toBe(false);
  });

  it('creates in the selected stable workspace, applies the selected preset, and reads it back', async () => {
    const session = { id: 'synthetic-session' };
    const workspace = { id: 'workspace-1', path: workspacePath(), title: 'Synthetic A' };
    const current = vi.fn(() => 'workspace-write');
    const create = vi.fn(async ({ workspaceId, sessionId }) => {
      expect(workspaceId).toBe('workspace-1');
      expect(sessionId).toBe('synthetic-session');
      return { sessionId };
    });
    const set = vi.fn();
    const services = {
      workspaceRegistry: { list: () => [workspace], get: () => ({ ...workspace, sessionIds: [session.id] }) },
      permissionPresets: { catalog: () => ({ options: [{ value: 'workspace-write', name: 'Workspace Write' }] }),
        resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set, current },
    };
    session.header = { cwd: workspace.path };
    const settings = createDshNativeSessionSettings({ sessionController: { create }, agentRegistry: { get: () => ({ id: session.id, session }) },
      getService: (name) => services[name] });
    expect(settings.options()).toEqual({ workspaces: [{ id: 'workspace-1', title: 'Synthetic A' }],
      permissionPresets: [{ value: 'workspace-write', name: 'Workspace Write', description: undefined }] });
    const selection = settings.bind({ workspaceId: 'workspace-1', permissionPreset: 'workspace-write' });
    await expect(settings.create({ selection, sessionId: session.id })).resolves.toEqual({
      sessionId: session.id, workspaceId: 'workspace-1', permissionPreset: 'workspace-write' });
    expect(set).toHaveBeenCalledWith(session, 'workspace-write');
    expect(current).toHaveBeenCalledWith(session);
    expect(settings.matches(selection)).toBe(true);
    expect(settings.verify({ selection, sessionId: session.id })).toBe(true);
  });

  it('limits file continuation to the original canonical directory and permission ceiling', () => {
    const original = { id: 'original', path: workspacePath(), title: 'Original' };
    const alias = { ...original, id: 'alias' };
    const outside = { ...original, id: 'outside', path: workspacePath() };
    const presets = {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'write-without-approval': { sandbox: 'workspace-write', approval: 'never' },
      'full-access': { sandbox: 'danger-full-access', approval: 'never' },
    };
    const workspaces = [original, alias, outside];
    const services = {
      workspaceRegistry: { list: () => workspaces, get: (id) => workspaces.find((workspace) => workspace.id === id) },
      permissionPresets: { catalog: () => ({ options: Object.keys(presets).map((value) => ({ value })) }),
        resolve: (value) => presets[value] },
    };
    const settings = createDshNativeSessionSettings({ getService: (name) => services[name] });
    const select = (workspaceId, permissionPreset) => settings.bind({ workspaceId, permissionPreset });
    const fileScope = select('original', 'workspace-write');
    const options = settings.options({ fileScope });
    expect(options.workspaces.map((workspace) => workspace.id)).toEqual(['original', 'alias']);
    expect(options.permissionPresets.map((preset) => preset.value)).toEqual(['read-only', 'workspace-write']);
    expect(settings.options({ fileScope, requiredSandbox: 'read-only' }).permissionPresets.map(preset => preset.value)).toEqual(['read-only']);
    const narrower = select('alias', 'read-only');
    expect(withinNativeFileContinuationScope(fileScope, narrower)).toBe(true);
    expect(withinNativeFileContinuationScope(narrower, fileScope)).toBe(false);
    expect(withinNativeFileContinuationScope(fileScope, select('outside', 'workspace-write'))).toBe(false);
    expect(withinNativeFileContinuationScope(fileScope, select('alias', 'write-without-approval'))).toBe(false);
    expect(withinNativeFileContinuationScope(fileScope, select('alias', 'full-access'))).toBe(false);
  });

  it('rejects changed workspace identity and permission readback mismatch', async () => {
    const session = { id: 'synthetic-session' };
    let workspacePathValue = workspacePath();
    const changedWorkspacePath = workspacePath();
    const workspace = () => ({ id: 'workspace-1', path: workspacePathValue, title: 'Synthetic A' });
    const services = {
      workspaceRegistry: { list: () => [workspace()], get: () => ({ ...workspace(), sessionIds: [session.id] }) },
      permissionPresets: { catalog: () => ({ options: [{ value: 'workspace-write', name: 'Workspace Write' }] }),
        resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set: vi.fn(), current: () => 'read-only' },
    };
    const create = vi.fn(async ({ sessionId }) => ({ sessionId }));
    session.header = { cwd: workspacePathValue };
    const settings = createDshNativeSessionSettings({ sessionController: { create },
      agentRegistry: { get: () => ({ id: session.id, session }) }, getService: (name) => services[name] });
    const selection = settings.bind({ workspaceId: 'workspace-1', permissionPreset: 'workspace-write' });
    workspacePathValue = changedWorkspacePath;
    expect(settings.matches(selection)).toBe(false);
    await expect(settings.create({ selection, sessionId: session.id })).rejects.toThrow('dsh-native-workspace-identity-changed');
    workspacePathValue = temporary[0];
    await expect(settings.create({ selection, sessionId: session.id })).rejects.toThrow('dsh-native-permission-preset-readback-mismatch');
    expect(settings.verify({ selection, sessionId: session.id })).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('includes the registered directory only when workspace titles are ambiguous', () => {
    const entries = [
      { id: 'first', title: 'workspace', path: '/synthetic/first/workspace' },
      { id: 'second', title: 'workspace', path: '/synthetic/second/workspace' },
      { id: 'unknown', title: 'workspace' },
      { id: 'unique', title: 'Unique', path: '/synthetic/unique' },
    ];
    const services = { workspaceRegistry: { list: () => entries, get: vi.fn() },
      permissionPresets: { catalog: () => ({ options: [] }), resolve: vi.fn() } };
    const settings = createDshNativeSessionSettings({ getService: (name) => services[name] });
    expect(settings.options().workspaces).toEqual([
      { id: 'first', title: 'workspace', label: 'workspace · /synthetic/first/workspace' },
      { id: 'second', title: 'workspace', label: 'workspace · /synthetic/second/workspace' },
      { id: 'unknown', title: 'workspace', label: 'workspace · unknown' },
      { id: 'unique', title: 'Unique' },
    ]);
  });
});
