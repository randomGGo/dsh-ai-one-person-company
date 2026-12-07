import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { physicalPath } from './archive-workspace.mjs';

const ALLOWED_DSH_FILE_TOOLS = new Set(['read', 'write', 'edit']);
const SEARCH_DSH_FILE_TOOLS = new Set(['glob', 'grep']);
const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;

function safeOrdinaryPath(value) {
  if (typeof value !== 'string' || !value || /[\0-\x1f\x7f]/.test(value)) return false;
  if (process.platform !== 'win32') return !value.startsWith('//');
  const normalized = value.replaceAll('/', '\\');
  if (normalized.startsWith('\\\\') || /^[a-z]:[^\\]/i.test(normalized)) return false;
  if (path.win32.isAbsolute(normalized) && !/^[a-z]:\\/i.test(normalized)) return false;
  const drivePrefixLength = /^[a-z]:\\/i.test(normalized) ? 3 : 0;
  if (normalized.slice(drivePrefixLength).includes(':')) return false;
  for (const part of normalized.slice(drivePrefixLength).split('\\')) {
    if (/[. ]$/.test(part) || WINDOWS_RESERVED_NAMES.test(part)) return false;
  }
  return true;
}

function pathWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLocaleLowerCase('en-US') === b.toLocaleLowerCase('en-US') : a === b;
}

export function createNativeDshFileToolAccess({ store, agentRegistry, authorizeNativeTaskRequest, nativeSessionSettings,
  isNativeFileToolSummaryCurrent = () => false, authorizeNativeFileTool = async () => false,
  getWorkingDirectory = () => null, fsApi = fs, resolvePhysicalPath = physicalPath } = {}) {
  const preflightBindings = new WeakMap();

  function executionFingerprint(exec, bound) {
    return JSON.stringify([bound.sessionId, bound.binding.handoffId, bound.binding.requestId, bound.grant.authorizationId,
      bound.choice.nativeAuthorizationId, bound.settings, bound.grant.goalWorkflowStage?.onlyWriteFile,
      bound.grant.goalWorkflowStage?.invalidWriteScope, exec.turn, exec.name, exec.arguments]);
  }
  function workflowRoleAllows(grant, toolName) {
    const stage = grant?.goalWorkflowStage;
    if (!stage) return true;
    if (!grant.allowDshFileTools || !stage.fileTools) return false;
    if (stage.role === 'reviewer') return toolName === 'read';
    return stage.role === 'executor' && ALLOWED_DSH_FILE_TOOLS.has(toolName);
  }
  function resolveBoundExecution(exec) {
    const sessionId = exec?.agent?.session?.id;
    if (typeof sessionId !== 'string' || !store?.isWorkbenchSession?.(sessionId)
      || agentRegistry?.get?.(sessionId) !== exec.agent) return null;
    const binding = store.getNativeModelRequestBinding?.(sessionId);
    if (!binding || typeof binding.handoffId !== 'string' || typeof binding.requestId !== 'string') return null;
    const handoff = store.getHandoff?.(binding.handoffId);
    const grant = store.getNativeTextAuthorization?.(binding.handoffId);
    const choice = store.getManagedSessionExecutionChoice?.(binding.handoffId);
    const settings = choice?.nativeSessionSettings;
    if (!handoff || !grant || !choice || !settings || choice.nativeSessionSettingsInvalid
      || !grant.allowDshFileTools || !['active', 'exhausted'].includes(grant.status) || grant.revokedAt
      || Date.now() >= grant.expiresAt || grant.employeeId !== handoff.agentId || handoff.snapshot?.purpose === 'query'
      || handoff.snapshot?.temporaryAssignment || choice.employeeId !== handoff.agentId
      || (exec.name !== 'read' && settings.presetSpec?.sandbox === 'read-only')
      || !workflowRoleAllows(grant, exec.name)
      || choice.nativeAuthorizationId !== grant.authorizationId || settings.nativeAuthorizationId !== grant.authorizationId
      || typeof settings.workspaceCanonicalPath !== 'string' || !settings.workspaceCanonicalPath
      || !['starting', 'running'].includes(handoff.execution?.status)
      || handoff.execution.sessionId !== sessionId || handoff.execution.requestId !== binding.requestId
      || authorizeNativeTaskRequest?.({ agent: exec.agent, handoffId: binding.handoffId, sessionId, requestId: binding.requestId,
        ...(Number.isSafeInteger(exec.turn) ? { turn: exec.turn } : {}) }) !== true
      || isNativeFileToolSummaryCurrent?.({ handoffId: binding.handoffId, sessionId, requestId: binding.requestId,
        authorizationId: grant.authorizationId, employeeId: handoff.agentId, toolName: exec.name }) !== true
      || nativeSessionSettings?.verify?.({ selection: settings, sessionId }) !== true) return null;
    return { sessionId, binding, handoff, grant, choice, settings };
  }

  function allowedWritePath(exec, bound, target) {
    const stage = bound.grant.goalWorkflowStage;
    return exec.name === 'read' || !stage?.invalidWriteScope && (!stage?.onlyWriteFile
      || samePath(path.resolve(bound.settings.workspaceCanonicalPath, stage.onlyWriteFile), target));
  }

  function allows(exec) {
    if (!ALLOWED_DSH_FILE_TOOLS.has(exec?.name)) return false;
    const preflight = preflightBindings.get(exec);
    const bound = resolveBoundExecution(exec);
    if (!preflight || !bound || executionFingerprint(exec, bound) !== preflight.fingerprint) return false;
    try { return allowedWritePath(exec, bound, preflight.physicalTarget) && samePath(checkPathSync(exec, bound.settings), preflight.physicalTarget); }
    catch { return false; }
  }

  async function checkPath(exec, settings) {
    const raw = exec?.arguments?.file_path;
    if (!safeOrdinaryPath(raw) || !safeOrdinaryPath(settings.workspacePath)
      || !safeOrdinaryPath(settings.workspaceCanonicalPath)) return null;
    try {
      const root = await resolvePhysicalPath(settings.workspaceCanonicalPath);
      if (!samePath(root, settings.workspaceCanonicalPath) || !(await fsApi.stat(root)).isDirectory()) return null;
      const cwd = await getWorkingDirectory()?.ensure?.(exec.agent, exec.signal);
      if (!safeOrdinaryPath(cwd)) return null;
      const physicalCwd = await resolvePhysicalPath(cwd);
      if (!samePath(physicalCwd, root)) return null;
      const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
      const physicalTarget = await resolvePhysicalPath(candidate);
      if (!pathWithin(root, physicalTarget)) return null;
      try {
        const info = await fsApi.stat(physicalTarget, { bigint: true });
        if (info.isFile() && info.nlink > 1n) return null;
      } catch (error) {
        if (error?.code !== 'ENOENT') return null;
      }
      return physicalTarget;
    } catch {
      return null;
    }
  }

  function resolvePhysicalPathSync(target) {
    let cursor = path.resolve(target);
    const suffix = [];
    while (true) {
      try { return path.join(fsSync.realpathSync.native(cursor), ...suffix.reverse()); }
      catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        const parent = path.dirname(cursor);
        if (parent === cursor) throw error;
        suffix.push(path.basename(cursor));
        cursor = parent;
      }
    }
  }

  function checkPathSync(exec, settings) {
    const raw = exec?.arguments?.file_path;
    if (!safeOrdinaryPath(raw) || !safeOrdinaryPath(settings.workspacePath)
      || !safeOrdinaryPath(settings.workspaceCanonicalPath)) throw new Error('native-dsh-file-tool-path-invalid');
    const root = fsSync.realpathSync.native(settings.workspaceCanonicalPath);
    if (!samePath(root, settings.workspaceCanonicalPath) || !fsSync.statSync(root).isDirectory()) throw new Error('native-dsh-workspace-changed');
    const cwd = getWorkingDirectory()?.get?.(exec.agent?.session);
    if (!safeOrdinaryPath(cwd) || !samePath(resolvePhysicalPathSync(cwd), root)) throw new Error('native-dsh-working-directory-changed');
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
    const physicalTarget = resolvePhysicalPathSync(candidate);
    if (!pathWithin(root, physicalTarget)) throw new Error('native-dsh-file-tool-path-outside-workspace');
    try {
      const info = fsSync.statSync(physicalTarget, { bigint: true });
      if (info.isFile() && info.nlink > 1n) throw new Error('native-dsh-file-tool-hardlink-unsupported');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return physicalTarget;
  }

  async function recheckAuthorization(exec, bound, fingerprint) {
    let valid = false;
    try {
      valid = await authorizeNativeFileTool({ handoffId: bound.binding.handoffId, sessionId: bound.sessionId,
        requestId: bound.binding.requestId, authorizationId: bound.grant.authorizationId, employeeId: bound.handoff.agentId,
        toolName: exec.name }) === true;
    } catch {}
    const current = valid && resolveBoundExecution(exec);
    return current && executionFingerprint(exec, current) === fingerprint ? current : null;
  }

  async function preExecute(exec) {
    if (SEARCH_DSH_FILE_TOOLS.has(exec?.name)) return { kind: 'deny', reason: 'native-dsh-file-search-unavailable' };
    if (!ALLOWED_DSH_FILE_TOOLS.has(exec?.name)) return null;
    const bound = resolveBoundExecution(exec);
    if (!bound) return { kind: 'deny', reason: 'native-dsh-file-tool-scope-denied' };
    const fingerprint = executionFingerprint(exec, bound);
    const argumentsJson = JSON.stringify(exec.arguments);
    const physicalTarget = await checkPath(exec, bound.settings);
    const current = resolveBoundExecution(exec);
    if (!physicalTarget || !current || !allowedWritePath(exec, current, physicalTarget) || executionFingerprint(exec, current) !== fingerprint
      || JSON.stringify(exec.arguments) !== argumentsJson) {
      return { kind: 'deny', reason: 'native-dsh-file-tool-scope-denied' };
    }
    const afterAuthorization = await recheckAuthorization(exec, current, fingerprint);
    if (!afterAuthorization || JSON.stringify(exec.arguments) !== argumentsJson) {
      return { kind: 'deny', reason: 'native-dsh-file-tool-scope-denied' };
    }
    try {
      if (!samePath(checkPathSync(exec, afterAuthorization.settings), physicalTarget)) return { kind: 'deny', reason: 'native-dsh-file-tool-scope-denied' };
    } catch { return { kind: 'deny', reason: 'native-dsh-file-tool-scope-denied' }; }
    preflightBindings.set(exec, { fingerprint, physicalTarget });
    return null;
  }

  async function postExecute(exec, isClosing = () => false) {
    const preflight = preflightBindings.get(exec);
    if (!preflight) return null;
    preflightBindings.delete(exec);
    try {
      const bound = !isClosing() && !exec.signal?.aborted && resolveBoundExecution(exec);
      if (bound && executionFingerprint(exec, bound) === preflight.fingerprint
        && await recheckAuthorization(exec, bound, preflight.fingerprint) && !isClosing() && !exec.signal?.aborted) return null;
    } catch {}
    return { kind: 'block', feedback: [{ type: 'text', text: '文件工具完成时已无法确认授权，结果已拦截。已发生的文件变更需核对。' }] };
  }

  return Object.freeze({ allows, preExecute, postExecute });
}
