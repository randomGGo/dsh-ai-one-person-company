import fs from 'node:fs';

// Read native service metadata only. This probe never creates a session or changes permissions.
export function inspectDshSessionSettings({ sessionController, getService = () => null } = {}) {
  const optionalService = (name) => { try { return getService(name); } catch { return null; } };
  const workspaceRegistry = optionalService('workspaceRegistry');
  const permissionPresets = optionalService('permissionPresets');
  const approval = optionalService('approval');
  const result = {
    sessionCreate: typeof sessionController?.create === 'function',
    workspace: { available: false, count: null },
    permissions: { available: false, options: [], defaultPreset: null, canSet: false, canRead: false },
    approval: { canSetPolicy: typeof approval?.setPolicy === 'function' },
    executionVerified: false,
  };
  if (typeof workspaceRegistry?.list === 'function' && typeof workspaceRegistry?.get === 'function') {
    try { result.workspace = { available: true, count: workspaceRegistry.list().length }; }
    catch { result.workspace.reason = 'dsh-workspace-registry-unavailable'; }
  }
  if (typeof permissionPresets?.catalog === 'function') {
    try {
      const catalog = permissionPresets.catalog();
      result.permissions = {
        available: true,
        options: catalog.options.map((option) => ({ value: option.value, name: option.name })),
        defaultPreset: catalog.defaultPreset,
        canSet: typeof permissionPresets.set === 'function',
        canRead: typeof permissionPresets.current === 'function',
      };
    } catch { result.permissions.reason = 'dsh-permission-presets-unavailable'; }
  }
  return result;
}

export function withinNativeFileContinuationScope(source, candidate) {
  const original = source?.presetSpec;
  const next = candidate?.presetSpec;
  return typeof source?.workspaceCanonicalPath === 'string' && Boolean(source.workspaceCanonicalPath)
    && candidate?.workspaceCanonicalPath === source.workspaceCanonicalPath
    && ['read-only', 'workspace-write'].includes(original?.sandbox)
    && (next?.sandbox === original.sandbox || next?.sandbox === 'read-only')
    && ['ask', 'never'].includes(original.approval)
    && (next?.approval === original.approval || next?.approval === 'ask');
}

export function createDshNativeSessionSettings({ sessionController, agentRegistry, getService = () => null } = {}) {
  const optionalService = (name) => { try { return getService(name); } catch { return null; } };
  function options({ excludeFullAccess = false, fileScope = null, requiredSandbox = null } = {}) {
    const workspaces = optionalService('workspaceRegistry');
    const permissions = optionalService('permissionPresets');
    if (typeof workspaces?.list !== 'function' || typeof workspaces?.get !== 'function'
      || typeof permissions?.catalog !== 'function' || typeof permissions?.resolve !== 'function') throw new Error('dsh-native-session-settings-unavailable');
    const catalog = permissions.catalog();
    const entries = workspaces.list().filter(({ path }) => {
      if (!fileScope) return true;
      try { return fs.realpathSync.native(path) === fileScope.workspaceCanonicalPath; }
      catch { return false; }
    });
    const titleCounts = new Map();
    for (const { title } of entries) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    return {
      workspaces: entries.map(({ id, title, path }) => ({ id, title,
        ...(titleCounts.get(title) > 1 ? { label: `${title} · ${path || id}` } : {}) })),
      permissionPresets: catalog.options.filter(({ value }) => {
        if (!excludeFullAccess && !fileScope) return true;
        try {
          const presetSpec = permissions.resolve(value);
          if (requiredSandbox && presetSpec?.sandbox !== requiredSandbox) return false;
          return fileScope ? withinNativeFileContinuationScope(fileScope, {
            workspaceCanonicalPath: fileScope.workspaceCanonicalPath, presetSpec,
          }) : ['read-only', 'workspace-write'].includes(presetSpec?.sandbox);
        } catch { return false; }
      }).map(({ value, name, description }) => ({ value, name, description })),
    };
  }
  function bind({ workspaceId, permissionPreset } = {}) {
    if (typeof workspaceId !== 'string' || !workspaceId || typeof permissionPreset !== 'string' || !permissionPreset) {
      throw new Error('dsh-native-session-settings-selection-required');
    }
    const workspaceRegistry = optionalService('workspaceRegistry');
    const permissionPresets = optionalService('permissionPresets');
    if (typeof workspaceRegistry?.get !== 'function' || typeof permissionPresets?.catalog !== 'function'
      || typeof permissionPresets?.resolve !== 'function') {
      throw new Error('dsh-native-session-settings-unavailable');
    }
    const workspace = workspaceRegistry.get(workspaceId);
    if (!workspace || typeof workspace.path !== 'string' || !workspace.path) throw new Error('dsh-native-workspace-unavailable');
    const workspaceCanonicalPath = fs.realpathSync.native(workspace.path);
    if (!fs.statSync(workspaceCanonicalPath).isDirectory()) throw new Error('dsh-native-workspace-unavailable');
    const available = permissionPresets.catalog().options.some((item) => item.value === permissionPreset);
    if (!available) throw new Error('dsh-native-permission-preset-unavailable');
    const spec = permissionPresets.resolve(permissionPreset);
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(spec?.sandbox)
      || !['ask', 'never'].includes(spec?.approval)) throw new Error('dsh-native-permission-preset-invalid');
    return { workspaceId: workspace.id, workspacePath: workspace.path, workspaceCanonicalPath, workspaceTitle: workspace.title, permissionPreset,
      presetSpec: { sandbox: spec.sandbox, approval: spec.approval } };
  }
  function matches(selection) {
    try {
      const current = bind(selection);
      return current.workspacePath === selection.workspacePath
        && current.workspaceCanonicalPath === selection.workspaceCanonicalPath
        && JSON.stringify(current.presetSpec) === JSON.stringify(selection.presetSpec);
    } catch { return false; }
  }
  async function create({ selection, sessionId } = {}) {
    if (typeof sessionController?.create !== 'function' || typeof agentRegistry?.get !== 'function'
      || typeof optionalService('workspaceRegistry')?.get !== 'function'
      || typeof optionalService('permissionPresets')?.set !== 'function'
      || typeof optionalService('permissionPresets')?.current !== 'function'
      || typeof optionalService('permissionPresets')?.resolve !== 'function') {
      throw new Error('dsh-native-session-settings-unavailable');
    }
    const checked = bind(selection);
    const workspaceRegistry = optionalService('workspaceRegistry');
    const permissionPresets = optionalService('permissionPresets');
    if (selection.workspacePath !== checked.workspacePath || selection.workspaceCanonicalPath !== checked.workspaceCanonicalPath
      || JSON.stringify(selection.presetSpec) !== JSON.stringify(checked.presetSpec)
      || workspaceRegistry.get(checked.workspaceId)?.path !== checked.workspacePath) {
      throw new Error('dsh-native-workspace-identity-changed');
    }
    const created = await sessionController.create({ workspaceId: checked.workspaceId, sessionId });
    const workspace = workspaceRegistry.get(checked.workspaceId);
    if (created?.sessionId !== sessionId || workspace?.path !== checked.workspacePath
      || fs.realpathSync.native(workspace.path) !== checked.workspaceCanonicalPath || !workspace.sessionIds?.includes(sessionId)) {
      throw new Error('dsh-native-session-workspace-binding-changed');
    }
    const agent = agentRegistry.get(sessionId);
    if (!agent || agent.id !== sessionId || agent.session?.id !== sessionId
      || agent.session?.header?.cwd !== checked.workspacePath) throw new Error('dsh-native-session-workspace-binding-changed');
    permissionPresets.set(agent.session, checked.permissionPreset);
    const applied = permissionPresets.current(agent.session);
    const appliedSpec = permissionPresets.resolve(applied);
    if (applied !== checked.permissionPreset || appliedSpec?.sandbox !== checked.presetSpec.sandbox
      || appliedSpec?.approval !== checked.presetSpec.approval) throw new Error('dsh-native-permission-preset-readback-mismatch');
    const verifiedWorkspace = workspaceRegistry.get(checked.workspaceId);
    if (verifiedWorkspace?.path !== checked.workspacePath || fs.realpathSync.native(verifiedWorkspace.path) !== checked.workspaceCanonicalPath
      || !verifiedWorkspace.sessionIds?.includes(sessionId)
      || agent.session.header?.cwd !== checked.workspacePath) throw new Error('dsh-native-session-workspace-binding-changed');
    return { sessionId, workspaceId: checked.workspaceId, permissionPreset: checked.permissionPreset };
  }
  function verify({ selection, sessionId } = {}) {
    try {
      const checked = bind(selection);
      const workspaceRegistry = optionalService('workspaceRegistry');
      const permissionPresets = optionalService('permissionPresets');
      const workspace = workspaceRegistry?.get(checked.workspaceId);
      const agent = agentRegistry?.get(sessionId);
      const session = agent?.session;
      const currentPreset = permissionPresets?.current(session);
      const currentSpec = permissionPresets?.resolve(currentPreset);
      const matches = checked.workspacePath === selection.workspacePath
        && checked.workspaceCanonicalPath === selection.workspaceCanonicalPath
        && JSON.stringify(checked.presetSpec) === JSON.stringify(selection.presetSpec)
        && workspace?.path === checked.workspacePath && workspace.sessionIds?.includes(sessionId)
        && agent?.id === sessionId && session?.id === sessionId && session.header?.cwd === checked.workspacePath
        && currentPreset === checked.permissionPreset
        && currentSpec?.sandbox === checked.presetSpec.sandbox && currentSpec?.approval === checked.presetSpec.approval;
      return matches;
    } catch { return false; }
  }
  return { options, bind, matches, create, verify };
}
