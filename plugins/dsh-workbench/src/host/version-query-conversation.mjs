import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const toolName = 'workbench_update_status';
const version = value => typeof value === 'string' && value.length <= 64
  && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value) ? value : null;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;

export function describeUpdate(state) {
  const currentVersion = version(state?.currentVersion);
  if (!currentVersion || !['stable', 'test'].includes(state.channel)) throw new Error('update-status-unavailable');
  const publishedVersion = state.latestPublished?.channel === state.channel
    ? version(state.latestPublished.version) : null;
  const fromNotice = publishedVersion && state.latestPublished.source === 'notice';
  const retryAt = timestamp(state.releaseRetryAt);
  const checkedAt = timestamp(state.lastCheckAt);
  const fresh = state.lastCheckOutcome === 'checked' && checkedAt && !state.lastCheckDue && !retryAt;
  const available = fresh && state.updateAvailable === true && state.latest?.channel === state.channel
    ? version(state.latest.version) : null;
  const stage = state.staged;
  const stagedVersion = state.stagedVersionRelation === 'newer' && stage?.channel === state.channel
    && stage.status === 'pending-safe-install' && stage.sourceVerification === 'github-release-metadata-and-asset-digest'
    && stage.receipt?.reviewedRecovery === true && stage.receipt.dshCompatibility === state.dshCompatibility
    && /^sha256:[a-f0-9]{64}$/.test(stage.archiveDigest ?? '') ? version(stage.version) : null;

  let nextStep;
  if (state.maintenance?.active || ['closing', 'closed'].includes(state.operationStatus)) {
    nextStep = '请在「版本与更新」查看当前升级状态。';
  } else if (state.operationStatus !== 'idle') {
    nextStep = '正在处理版本或更新包。完成后可重新查看。';
  } else if (stagedVersion) {
    nextStep = '已暂存更新包。请打开「版本与更新」核对安装条件。';
  } else if (retryAt) {
    nextStep = '版本查询暂时受限。请按「版本与更新」提示的时间重试。已有适用的 ZIP 时，可先导入。';
  } else if (available) {
    nextStep = publishedVersion && available !== publishedVersion
      ? `在「版本与更新」先更新到 ${available}，再检查后续版本。`
      : '打开「版本与更新」，按页面提示下载适用的更新。';
  } else if (fresh && state.newerReleasePublished === true) {
    nextStep = '有更新的公开版本。请在「版本与更新」查看适用的升级方式。';
  } else if (fresh && state.latest?.channel === state.channel && state.latest.version === currentVersion
    && state.latest.status === 'up-to-date') {
    nextStep = '上次检查时已是所选渠道的最新版本。';
  } else {
    nextStep = '打开「版本与更新」，点击「检查更新」。';
  }
  return {
    currentVersion,
    dshCompatibility: version(state.dshCompatibility),
    channel: state.channel === 'stable' ? '稳定版' : '测试版',
    publishedVersion,
    publishedStatus: fromNotice ? '发行公告' : publishedVersion ? (fresh ? '最近查到' : '上次查到，待重新确认') : '未取得',
    nextVersion: available,
    stagedVersion,
    checkedAt,
    retryAt,
    nextStep,
  };
}

function readBinding(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 512) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof value?.id === 'string' && /^session-[0-9a-f-]{36}$/.test(value.id)
      && typeof value.workspaceId === 'string' && /^[0-9a-f-]{36}$/.test(value.workspaceId)
      && typeof value.enabled === 'boolean' ? value : null;
  } catch (error) {
    return error?.code === 'ENOENT' ? undefined : null;
  }
}

export function createVersionQueryConversation({ ctx, stateDir, workspaceDirectory, defineTool, hasNativeToolScope, hasNativeToolInvocation, readUpdateState }) {
  const bindingFile = path.join(stateDir, 'version-query-session.json');
  let directory;
  try { directory = path.join(fs.realpathSync.native(path.dirname(workspaceDirectory)), path.basename(workspaceDirectory)); }
  catch { return null; }
  const sameDirectory = value => typeof value === 'string' && path.isAbsolute(value) && path.relative(directory, value) === '';
  const tools = ctx.get('tools');
  const approval = ctx.get('approval');
  let binding = readBinding(bindingFile);
  let current;
  let creating;
  let closed = false;
  const live = entry => !closed && entry && ctx.agents.get(entry.id) === entry.agent;
  const workspaceForBinding = () => {
    if (!binding) return null;
    const workspace = ctx.get('workspaceRegistry')?.get(binding.workspaceId);
    return sameDirectory(workspace?.path) ? workspace : null;
  };
  const archived = () => binding && ctx.get('workspaceRegistry')?.archivedSessionIds.includes(binding.id);
  const isDedicated = agent => sameDirectory(agent?.session?.header?.cwd) && (!binding || agent.session.id === binding.id);
  const boundAgent = agent => binding && isDedicated(agent)
    && workspaceForBinding()?.sessionIds.includes(binding.id) && !archived() && directoryIsEmpty();
  const disposeGuard = tools?.guard?.(invocation => isDedicated(invocation.agent) && invocation.name !== toolName
    ? '此会话只提供 AI 一人公司版本查询。' : undefined);

  function saveBinding(value) {
    const temporary = bindingFile + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, bindingFile);
    }
    finally { fs.rmSync(temporary, { force: true }); }
    binding = value;
  }

  function directoryIsEmpty() {
    try { return fs.lstatSync(directory).isDirectory() && fs.readdirSync(directory).length === 0; }
    catch { return false; }
  }

  async function verifyRecoverySession(id) {
    const header = ctx.get('sessions')?.get(id)?.header ?? (await ctx.get('sessionPersistence')?.stat(id))?.header;
    if (closed || header?.id !== id || !sameDirectory(header.cwd) || !directoryIsEmpty()) {
      throw new Error('version-conversation-unavailable');
    }
  }

  function forget() {
    current?.disposeTool?.();
    current?.disposeRestriction?.();
    current = undefined;
  }

  function prepareAgent(agent) {
    if (closed || !isDedicated(agent)) return;
    if (!binding) {
      agent.ctx.tools.restrict({ allow: [] });
      return;
    }
    if (current?.agent !== agent) {
      forget();
      current = { agent, id: binding.id, disposeRestriction: agent.ctx.tools.restrict({ allow: [] }) };
    }
    if (binding.enabled && boundAgent(agent) && hasNativeToolScope(agent)) register(current);
  }

  ctx.on('agent/created', ({ agent }) => { prepareAgent(agent); });
  ctx.on('agent/disposed', ({ agent }) => { if (current?.agent === agent) forget(); });
  ctx.on('dispose', () => { closed = true; forget(); disposeGuard?.(); });
  if (binding) prepareAgent(ctx.agents.get(binding.id));

  async function create(recovery) {
    if (closed || binding === null || typeof disposeGuard !== 'function' || typeof approval?.request !== 'function') {
      throw new Error('version-conversation-unavailable');
    }
    if (live(current) && boundAgent(current.agent)) return { sessionId: current.id };
    if (creating) return creating;
    creating = (async () => {
      const controller = ctx.get('workspaceController');
      if (typeof controller?.create !== 'function') throw new Error('version-conversation-workspace-unavailable');
      fs.mkdirSync(directory, { recursive: true });
      if (!directoryIsEmpty()) throw new Error('version-conversation-directory-unavailable');
      if (!binding) {
        const { workspace } = await controller.create({ path: directory });
        if (closed || !workspace?.workspaceId || !sameDirectory(workspace.path)) {
          throw new Error('version-conversation-workspace-unavailable');
        }
        saveBinding({ id: 'session-' + randomUUID(), workspaceId: workspace.workspaceId, enabled: false });
      }
      const registry = ctx.get('workspaceRegistry');
      if (!registry) throw new Error('version-conversation-workspace-unavailable');
      if (!registry.get(binding.workspaceId)) {
        if (recovery !== 'workspace') throw new Error('version-conversation-workspace-removed');
        await verifyRecoverySession(binding.id);
        if (registry.list().some(workspace => workspace.sessionIds.includes(binding.id) && !sameDirectory(workspace.path))) {
          throw new Error('version-conversation-workspace-unavailable');
        }
        const { workspace } = await controller.create({ path: directory });
        const restored = registry.get(workspace?.workspaceId);
        if (closed || !sameDirectory(restored?.path) || !directoryIsEmpty()) throw new Error('version-conversation-workspace-unavailable');
        await restored.attachSession(binding.id);
        if (closed || !restored.sessionIds.includes(binding.id)) throw new Error('version-conversation-unavailable');
        saveBinding({ ...binding, workspaceId: restored.id });
      }
      const { id, workspaceId, enabled } = binding;
      const workspace = workspaceForBinding();
      if (!workspace) throw new Error('version-conversation-workspace-unavailable');
      if (archived()) {
        if (recovery !== 'archive') throw new Error('version-conversation-archived');
        if (!workspace.sessionIds.includes(id)) throw new Error('version-conversation-workspace-unavailable');
        await verifyRecoverySession(id);
        await controller.unarchiveSession({ sessionId: id });
        if (closed || archived()) throw new Error('version-conversation-archived');
      }
      if (workspace.sessionIds.includes(id)) {
        const restored = await ctx.sessionController.resolveAgent(id);
        if (!restored?.agent || restored.agent !== ctx.agents.get(id)) throw new Error('version-conversation-unavailable');
      } else {
        if (enabled) throw new Error('version-conversation-workspace-unavailable');
        const created = await ctx.sessionController.create({ sessionId: id, workspaceId });
        if (created?.sessionId !== id) throw new Error('version-conversation-unavailable');
        await ctx.sessionController.rename({ sessionId: id, title: 'AI 一人公司版本查询' });
      }
      const agent = ctx.agents.get(id);
      if (closed || !boundAgent(agent) || !hasNativeToolScope(agent)) throw new Error('version-conversation-unavailable');
      prepareAgent(agent);
      return { sessionId: id };
    })();
    try { return await creating; } finally { creating = undefined; }
  }

  function enable(sessionId) {
    const entry = current;
    if (!live(entry) || entry.id !== sessionId || !boundAgent(entry.agent) || !hasNativeToolScope(entry.agent)) {
      throw new Error('version-conversation-unavailable');
    }
    register(entry);
    if (!binding.enabled) saveBinding({ ...binding, enabled: true });
    return { enabled: true };
  }

  function register(entry) {
    if (entry.disposeTool || typeof approval?.request !== 'function') return;
    const sameAgent = agent => live(entry) && current === entry && agent === entry.agent && binding?.enabled && boundAgent(agent);
    const mayRead = exec => sameAgent(exec?.agent) && hasNativeToolInvocation(exec) && ctx.agents.currentInitiator() === entry.agent;
    entry.disposeTool = entry.agent.ctx.tools.register(defineTool({
      name: toolName,
      description: '读取 AI 一人公司已安装的版本、最近查到的更新版本及下一步。',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        if (!mayRead(exec) || Reflect.ownKeys(args).length) throw new Error('version-conversation-not-authorized');
        exec.signal.throwIfAborted();
        const answer = await approval.request({ agent: entry.agent, toolName, callId: exec.callId,
          reason: 'Read AI Workbench version and last update status once.',
          displayReason: { en: 'Read the Workbench version and last update status once.', zh: '仅本次读取 AI 一人公司版本和最近更新状态' },
          signal: exec.signal });
        if (answer !== 'allowed-once' || !mayRead(exec)) throw new Error('未获准读取工作台版本。');
        exec.signal.throwIfAborted();
        return JSON.stringify(describeUpdate(readUpdateState()));
      },
    }), { when: ({ agent }) => sameAgent(agent) && hasNativeToolScope(agent) });
  }

  return { create, enable };
}
