import type { CardLink, CardSettings } from '../shared/card-types';
import { contextBridge, ipcRenderer } from 'electron';

import type {
  ApiResult,
  AppInfo,
  ArchiveCategoryId,
  DocDetail,
  DocMeta,
  LocalResource,
  OverviewData,
  ProjectDetail,
  ProjectSummary,
  SearchHit,
} from '../shared/types';
import type {
  AgentConfig,
  AgentStatus,
  CreateAgentInput,
  CreatePositionInput,
  CreateSkillInput,
  OrgConfigSnapshot,
  PositionConfig,
  SkillConfig,
  UpdateAgentInput,
  UpdatePositionInput,
  UpdateSkillInput,
} from '../shared/org-types';
import type { AgentBrokerResult, GrantRecord } from '../shared/security-types';
import type {
  ConcurrencyState,
  TaskDetail,
  TaskListResult,
} from '../shared/task-types';

async function invoke<T>(channel: string, arg?: unknown): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, arg)) as ApiResult<T>;
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & { code?: string };
    error.code = result.error.code;
    throw error;
  }
  return result.data;
}

const api = {
  info: () => invoke<AppInfo>('app:info'),
  overview: () => invoke<OverviewData>('archive:overview'),
  projects: () => invoke<ProjectSummary[]>('archive:projects'),
  projectDetail: (name: string) => invoke<ProjectDetail>('archive:project', name),
  categoryDocs: (category: ArchiveCategoryId) => invoke<DocMeta[]>('archive:category', category),
  search: (query: string) => invoke<SearchHit[]>('archive:search', query),
  readDoc: (relPath: string) => invoke<DocDetail>('archive:doc', relPath),
  /** 正文内本地图片：由主进程校验后返回 data URL，渲染层不接触可读取的 file 路径 */
  readResource: (fromDocRelPath: string, src: string) =>
    invoke<LocalResource>('archive:resource', { fromDocRelPath, src }),
  resolveLink: (fromRelPath: string, target: string) =>
    invoke<string | null>('archive:resolve', { fromRelPath, target }),
  rebuild: () => invoke<OverviewData>('archive:rebuild'),

  // ---------------------------------------------------------- M2-A 模拟任务
  // 只暴露任务层的具体操作；没有通用 fs / SQL / shell / 工具执行入口。
  tasks: {
    list: () => invoke<TaskListResult>('tasks:list'),
    detail: (taskId: string) => invoke<TaskDetail>('tasks:detail', taskId),
    create: (goal: string, projectName: string | null) =>
      invoke<TaskDetail>('tasks:create', { goal, projectName }),
    action: (taskId: string, action: 'pause' | 'resume' | 'cancel' | 'retry', reason?: string) =>
      invoke<TaskDetail>('tasks:action', { taskId, action, reason: reason ?? null }),
    simulateFailure: (taskId: string, reason: string) =>
      invoke<TaskDetail>('tasks:simulate-failure', { taskId, reason }),
    addArtifact: (taskId: string, label: string, content: string) =>
      invoke<TaskDetail>('tasks:artifact', { taskId, label, content }),
    setConcurrency: (limit: number) => invoke<ConcurrencyState>('tasks:concurrency', { limit }),
  },

  // ------------------------------------------------------------ M2-B1 组织配置
  // 仅配置记录：没有执行、工具、模型或档案入口。
  org: {
    snapshot: () => invoke<OrgConfigSnapshot>('org:snapshot'),

    createPosition: (input: CreatePositionInput) =>
      invoke<PositionConfig>('org:position-create', input),
    updatePosition: (input: UpdatePositionInput) =>
      invoke<PositionConfig>('org:position-update', input),
    deletePosition: (id: string) => invoke<{ ok: true; id: string }>('org:position-delete', id),

    createSkill: (input: CreateSkillInput) => invoke<SkillConfig>('org:skill-create', input),
    updateSkill: (input: UpdateSkillInput) => invoke<SkillConfig>('org:skill-update', input),
    deleteSkill: (id: string) => invoke<{ ok: true; id: string }>('org:skill-delete', id),

    createAgent: (input: CreateAgentInput) => invoke<AgentConfig>('org:agent-create', input),
    updateAgent: (input: UpdateAgentInput) => invoke<AgentConfig>('org:agent-update', input),
    detail: (id: string) => invoke<AgentConfig>('org:agent-detail', id),
    setStatus: (id: string, status: AgentStatus) =>
      invoke<AgentConfig>('org:agent-status', { id, status }),
    deleteAgent: (id: string) => invoke<{ ok: true; id: string }>('org:agent-delete', id),
  },

  /**
   * M2-B2A 策略管理（**仅 Owner 主窗口**）。
   *
   * Agent 通道调用这些通道会被主进程拒绝（unauthorized），因此界面隐藏不是控制手段。
   */
  security: {
    grants: () =>
      invoke<{ grants: GrantRecord[]; count: number }>('security:grants'),
    grantsForAgent: (agentId: string) => invoke<GrantRecord[]>('security:grants-for-agent', agentId),
    setGrant: (input: {
      agentId: string;
      projectName: string;
      action: 'list' | 'read';
      resource: string;
      effect: 'allow' | 'require-approval' | 'deny';
    }) => invoke<GrantRecord>('security:grant-set', input),
    removeGrant: (id: string) => invoke<{ ok: true; id: string }>('security:grant-remove', id),
    /**
     * Owner 专用：创建一个**受控 Agent 通道**窗口（主进程绑定 agentId）。
     * Agent 通道无法调用它（会得到 unauthorized）。
     */
    openAgentSession: (agentId: string) =>
      invoke<{ webContentsId: number; agentId: string; agentName: string }>('agent:session-open', agentId),
  },
  /**
   * M2-C1 本机项目卡片显示设置（**仅 Owner 主窗口**）。
   *
   * Agent 通道调用这些会被主进程拒绝（unauthorized），界面隐藏不是控制手段。
   * 这些设置只影响总览显示，不回写项目 Markdown、不改正式名称或来源路径。
   */
  cards: {
    settings: () => invoke<{ settings: CardSettings[] }>('cards:settings'),
    saveOrder: (order: string[], visible: Record<string, boolean>) =>
      invoke<{ settings: CardSettings[] }>('cards:save-order', { order, visible }),
    update: (input: {
      projectName: string;
      visible: boolean;
      displayTitle?: string | null;
      localNote?: string | null;
    }) => invoke<CardSettings>('cards:update', input),
    move: (projectName: string, direction: 'up' | 'down') =>
      invoke<{ settings: CardSettings[] }>('cards:move', { projectName, direction }),
    reset: () => invoke<{ settings: CardSettings[] }>('cards:reset'),

    /**
     * M2-C3 本机「相关项目」引用（**仅 Owner 主窗口**）。
     *
     * 无向引用，键为正式项目名称；`displayTitle` 不参与身份判定。
     * 只保存本机配置：不创建/删除项目、不改档案、不表示权限或依赖。
     */
    links: () => invoke<{ links: CardLink[] }>('cards:links'),
    addLink: (input: { projectName: string; relatedName: string }) =>
      invoke<CardLink>('cards:link-add', input),
    removeLink: (input: { projectName: string; relatedName: string }) =>
      invoke<{ removed: CardLink | null }>('cards:link-remove', input),
  },

  /**
   * M2-B2A 受控文本只读 broker（**仅已绑定的 Agent 通道**）。
   *
   * 只提供 list / read；没有写、搜索、图片或任意路径入口。
   * agentId 不在参数里 —— 身份由主进程绑定决定。
   */
  agent: {
    listDocs: (projectName: string) =>
      invoke<AgentBrokerResult>('agent:docs-list', { projectName }),
    readDoc: (projectName: string, resource: string) =>
      invoke<AgentBrokerResult>('agent:docs-read', { projectName, resource }),
  },
};

export type WorkbenchApi = typeof api;

contextBridge.exposeInMainWorld('aiwb', Object.freeze(api));
