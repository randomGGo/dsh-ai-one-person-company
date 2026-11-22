import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';

import type { ApiResult, ArchiveCategoryId } from '../shared/types';
import { ORG_LIMITS } from '../shared/org-types';
import { TASK_LIMITS } from '../shared/task-types';
import { ArchiveService } from './archive/archive-service';
import { ArchiveAccessError } from './archive/guard';
import { OrgConfigError, type OrgConfigService } from './org/org-service';
import {
  GRANT_ACTIONS,
  GRANT_EFFECTS,
  GRANT_LIMITS,
  GrantError,
  type GrantStore,
} from './security/grants';
import { CardSettingsError, type CardSettingsService } from './cards/card-settings';
import { CARD_LIMITS } from '../shared/card-types';
import { PrincipalError, type Principal, type PrincipalRegistry } from './security/principal';
import { BrokerError, type TextBroker } from './security/text-broker';
import { TaskStoreError } from './tasks/task-store';
import type { TaskEngine } from './tasks/task-engine';

const ALLOWED_CATEGORIES: ArchiveCategoryId[] = [
  'navigation',
  'personal',
  'experience',
  'pitfalls',
  'projects',
  'promotion',
  'history',
  'blocked',
  'other',
];

function fail(code: string, message: string): ApiResult<never> {
  return { ok: false, error: { code, message } };
}

function toFailure(error: unknown): ApiResult<never> {
  if (error instanceof ArchiveAccessError) return fail(error.code, error.message);
  if (error instanceof TaskStoreError) return fail(error.code, error.message);
  if (error instanceof PrincipalError) return fail(error.code, error.message);
  if (error instanceof BrokerError) {
    // broker 的拒绝/待审批都带结构化 detail（**不含正文**），便于界面说明原因
    return {
      ok: false,
      error: { code: error.code, message: error.message, detail: error.detail },
    } as ApiResult<never>;
  }
  if (error instanceof CardSettingsError) return fail(error.code, error.message);
  if (error instanceof GrantError) return fail(error.code, error.message);
  if (error instanceof OrgConfigError) {
    // 引用冲突类错误把「被谁引用」也带出去，便于界面说明原因
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        detail: error.detail,
      },
    } as ApiResult<never>;
  }
  const message = error instanceof Error ? error.message : '未知错误';
  return fail('internal', message);
}

function requireString(value: unknown, maxLength: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ArchiveAccessError('invalid-path', `参数 ${field} 必须是非空字符串`);
  }
  if (value.length > maxLength) {
    throw new ArchiveAccessError('invalid-path', `参数 ${field} 超出长度限制`);
  }
  return value;
}

/** 任务相关参数仍沿用同一套「类型 + 长度 + 枚举」校验，错误统一按 invalid-input 返回 */
function requireTaskString(value: unknown, maxLength: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TaskStoreError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  if (value.length > maxLength) {
    throw new TaskStoreError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return value;
}

function requireOptionalTaskString(value: unknown, maxLength: number, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new TaskStoreError('invalid-input', `参数 ${field} 必须是字符串或空值`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLength) {
    throw new TaskStoreError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return trimmed;
}

const TASK_ACTIONS = ['pause', 'resume', 'cancel', 'retry'] as const;

/** 组织配置参数校验：非空字符串 + 长度上限 */
function requireOrgString(value: unknown, maxLength: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrgConfigError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  if (value.length > maxLength) {
    throw new OrgConfigError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return value;
}

/**
 * 注册 IPC。所有调用都必须来自工作台主窗口，
 * 且只暴露注册过的能力（档案只读 + M2-A 模拟任务），不提供通用 fs / shell / 工具执行。
 */
/**
 * skillIds 输入约定（2026-10-26 R1 修正）：
 * - **缺省**（undefined / null 都没出现这个键）：不带技能字段，由 service 决定默认；
 *   对 create 等价于空列表，对 update 等价于"不改"（这里按合同要求两者都传数组语义，
 *   因此缺省统一按「空列表」处理——但绝不把**非法类型**也当成空列表）。
 * - **合法数组**：逐项校验后使用；空数组 `[]` 是有效输入，表示显式清空。
 * - **非法类型**（false、字符串、对象、数字等）：直接拒绝，不做归一化。
 *
 * 原实现 `Array.isArray(payload.skillIds) ? payload.skillIds : []` 会把任何非法类型
 * 静默投影成 `[]`，导致 IPC 层"更新成功并清空已有技能"。
 */
function requireSkillIds(value: unknown, present: boolean): string[] {
  if (!present) return [];
  if (!Array.isArray(value)) {
    throw new OrgConfigError(
      'invalid-input',
      `参数 skillIds 必须是数组（收到 ${value === null ? 'null' : typeof value}）；空数组 [] 表示清空`,
    );
  }
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new OrgConfigError('invalid-input', '参数 skillIds 的每一项必须是非空字符串');
    }
  }
  return value as string[];
}

function hasKey(payload: unknown, key: string): boolean {
  return typeof payload === 'object' && payload !== null && key in (payload as object);
}

export interface IpcSecurityDeps {
  /** 可信身份登记表（Owner / Agent 通道） */
  principals: PrincipalRegistry;
  /** 策略存储（仅 Owner 可改） */
  grants: () => GrantStore | null;
  /** 受控文本只读 broker（Agent 唯一档案通路） */
  broker: () => TextBroker | null;
  /** 查 Agent 配置用于启停校验；返回 null 表示不存在 */
  lookupAgent: (agentId: string) => Promise<{ status: 'enabled' | 'disabled' } | null>;
  /** M2-C1 本机卡片显示设置（仅 Owner 读写；Agent 通道一律拒绝） */
  cards: () => CardSettingsService | null;
}

export function registerIpc(
  service: ArchiveService,
  getWindow: () => BrowserWindow | null,
  appVersion: string,
  tasks: TaskEngine,
  getOrgService: () => OrgConfigService | null = () => null,
  security?: IpcSecurityDeps,
): void {
  // 身份解析完全由主进程登记决定（见 security/principal.ts），不读取任何请求字段。
  // 未提供 security 依赖时（既有单测/探针沿用旧调用方式），Owner 通道退化为「只认主窗口」，
  // 且不注册任何 broker / 策略通道。
  /** Owner 通道：只允许绑定的 Owner WebContents（通常是主窗口） */
  const handleOwner = <T>(channel: string, handler: (arg: unknown) => Promise<T> | T) => {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, arg: unknown) => {
      const win = getWindow();
      if (security) {
        let principal: Principal;
        try {
          principal = security.principals.requireOwner(event.sender.id);
        } catch {
          // Agent 或未绑定身份尝试 Owner 通道 → 拒绝（不能靠隐藏按钮）
          return fail('unauthorized', '该操作仅限 Owner 管理通道');
        }
        void principal;
      } else if (!win || win.isDestroyed() || event.sender.id !== win.webContents.id) {
        return fail('unauthorized', '非法调用来源');
      }
      try {
        return { ok: true, data: await handler(arg) } satisfies ApiResult<T>;
      } catch (error) {
        return toFailure(error);
      }
    });
  };

  const handle = handleOwner;

  handle('app:info', () => service.appInfo(appVersion));
  handle('archive:overview', () => service.overview());
  handle('archive:projects', () => service.projects());
  handle('archive:project', (arg) => service.projectDetail(requireString(arg, 120, 'project')));
  handle('archive:category', (arg) => {
    const category = requireString(arg, 40, 'category') as ArchiveCategoryId;
    if (!ALLOWED_CATEGORIES.includes(category)) {
      throw new ArchiveAccessError('invalid-path', '未知分类');
    }
    return service.listCategory(category);
  });
  handle('archive:search', (arg) => service.search(requireString(arg, 120, 'query')));
  handle('archive:doc', (arg) => service.readDoc(requireString(arg, 500, 'relPath')));
  handle('archive:resource', (arg) => {
    const payload = arg as { fromDocRelPath?: unknown; src?: unknown };
    const fromDocRelPath = requireString(payload?.fromDocRelPath, 500, 'fromDocRelPath');
    const src = requireString(payload?.src, 300, 'src');
    return service.readResource(fromDocRelPath, src);
  });
  handle('archive:resolve', (arg) => {
    const payload = arg as { fromRelPath?: unknown; target?: unknown };
    const fromRelPath = requireString(payload?.fromRelPath, 500, 'fromRelPath');
    const target = requireString(payload?.target, 300, 'target');
    return service.resolveLink(fromRelPath, target);
  });
  handle('archive:rebuild', async () => {
    await service.rebuild();
    return service.overview();
  });

  // ------------------------------------------------------------ M2-A 模拟任务
  handle('tasks:list', () => {
    const state = tasks.list();
    return { ...state, store: tasks.storeInfo() };
  });
  handle('tasks:create', async (arg) => {
    const payload = arg as { goal?: unknown; projectName?: unknown };
    const goal = requireTaskString(payload?.goal, TASK_LIMITS.maxGoalLength, 'goal');
    const projectName = requireOptionalTaskString(
      payload?.projectName,
      TASK_LIMITS.maxProjectNameLength,
      'projectName',
    );
    // 项目归属必须对应已纳管项目，避免渲染层塞入任意路径或伪造项目名。
    // hasProject 是异步的（依赖档案索引），必须 await，否则 Promise 恒真、校验失效。
    if (projectName && !(await service.hasProject(projectName))) {
      throw new TaskStoreError('invalid-input', `未纳管的项目：${projectName}`);
    }
    return tasks.create(goal, projectName);
  });
  handle('tasks:detail', (arg) => tasks.detail(requireTaskString(arg, 120, 'taskId')));
  handle('tasks:action', (arg) => {
    const payload = arg as { taskId?: unknown; action?: unknown; reason?: unknown };
    const taskId = requireTaskString(payload?.taskId, 120, 'taskId');
    const action = requireTaskString(payload?.action, 20, 'action');
    if (!TASK_ACTIONS.includes(action as (typeof TASK_ACTIONS)[number])) {
      throw new TaskStoreError('invalid-input', '不支持的任务操作');
    }
    const reason = requireOptionalTaskString(payload?.reason, 300, 'reason') ?? undefined;
    switch (action) {
      case 'pause':
        return tasks.pause(taskId, reason);
      case 'resume':
        return tasks.resume(taskId, reason);
      case 'cancel':
        return tasks.cancel(taskId, reason);
      default:
        return tasks.retry(taskId, reason);
    }
  });
  handle('tasks:simulate-failure', (arg) => {
    const payload = arg as { taskId?: unknown; reason?: unknown };
    const taskId = requireTaskString(payload?.taskId, 120, 'taskId');
    const reason = requireOptionalTaskString(payload?.reason, 300, 'reason') ?? '用户标记模拟失败';
    return tasks.simulateFailure(taskId, reason);
  });
  handle('tasks:artifact', (arg) => {
    const payload = arg as { taskId?: unknown; label?: unknown; content?: unknown };
    const taskId = requireTaskString(payload?.taskId, 120, 'taskId');
    const label = requireTaskString(payload?.label, TASK_LIMITS.maxArtifactLabelLength, 'label');
    const content = requireTaskString(
      payload?.content,
      TASK_LIMITS.maxArtifactContentLength,
      'content',
    );
    return tasks.addArtifact(taskId, label, content);
  });
  handle('tasks:concurrency', (arg) => {
    const payload = arg as { limit?: unknown };
    if (typeof payload?.limit !== 'number' || !Number.isInteger(payload.limit)) {
      throw new TaskStoreError('invalid-input', '并发上限必须是整数');
    }
    return tasks.setConcurrency(payload.limit);
  });

  // ------------------------------------------------------------ M2-B1 组织配置
  // 只读写配置记录；不提供执行、工具、模型或档案能力。
  const requireOrg = (): OrgConfigService => {
    const current = getOrgService();
    if (!current) {
      throw new OrgConfigError('store-unavailable', '组织配置服务不可用（任务库未打开）');
    }
    return current;
  };

  handle('org:snapshot', () => requireOrg().snapshot());

  handle('org:position-create', (arg) => {
    const payload = arg as Record<string, unknown>;
    requireOrgString(payload?.name, ORG_LIMITS.maxNameLength, 'name');
    return requireOrg().createPosition({
      name: payload.name as string,
      description: payload?.description as string | undefined,
      isTemplate: payload?.isTemplate === true,
    });
  });
  handle('org:position-update', (arg) => {
    const payload = arg as Record<string, unknown>;
    requireOrgString(payload?.id, ORG_LIMITS.maxIdLength, 'id');
    requireOrgString(payload?.name, ORG_LIMITS.maxNameLength, 'name');
    return requireOrg().updatePosition({
      id: payload.id as string,
      name: payload.name as string,
      description: payload?.description as string | undefined,
      isTemplate: payload?.isTemplate === true,
    });
  });
  handle('org:position-delete', (arg) =>
    requireOrg().deletePosition(requireOrgString(arg, ORG_LIMITS.maxIdLength, 'id')),
  );

  handle('org:skill-create', (arg) => {
    const payload = arg as Record<string, unknown>;
    requireOrgString(payload?.name, ORG_LIMITS.maxNameLength, 'name');
    return requireOrg().createSkill({
      name: payload.name as string,
      description: payload?.description as string | undefined,
      isTemplate: payload?.isTemplate === true,
    });
  });
  handle('org:skill-update', (arg) => {
    const payload = arg as Record<string, unknown>;
    requireOrgString(payload?.id, ORG_LIMITS.maxIdLength, 'id');
    requireOrgString(payload?.name, ORG_LIMITS.maxNameLength, 'name');
    return requireOrg().updateSkill({
      id: payload.id as string,
      name: payload.name as string,
      description: payload?.description as string | undefined,
      isTemplate: payload?.isTemplate === true,
    });
  });
  handle('org:skill-delete', (arg) =>
    requireOrg().deleteSkill(requireOrgString(arg, ORG_LIMITS.maxIdLength, 'id')),
  );

  handle('org:agent-create', (arg) => {
    const payload = arg as Record<string, unknown>;
    requireOrgString(payload?.name, ORG_LIMITS.maxNameLength, 'name');
    return requireOrg().createAgent({
      name: payload.name as string,
      description: payload?.description as string | undefined,
      projectName: (payload?.projectName as string | null | undefined) ?? null,
      positionId: (payload?.positionId as string | null | undefined) ?? null,
      skillIds: requireSkillIds(payload?.skillIds, hasKey(payload, 'skillIds')),
      managerId: (payload?.managerId as string | null | undefined) ?? null,
      roleLabel: (payload?.roleLabel as string | null | undefined) ?? null,
    });
  });
  handle('org:agent-update', (arg) => {
    const payload = arg as Record<string, unknown>;
    requireOrgString(payload?.id, ORG_LIMITS.maxIdLength, 'id');
    requireOrgString(payload?.name, ORG_LIMITS.maxNameLength, 'name');
    return requireOrg().updateAgent({
      id: payload.id as string,
      name: payload.name as string,
      description: payload?.description as string | undefined,
      projectName: (payload?.projectName as string | null | undefined) ?? null,
      positionId: (payload?.positionId as string | null | undefined) ?? null,
      skillIds: requireSkillIds(payload?.skillIds, hasKey(payload, 'skillIds')),
      managerId: (payload?.managerId as string | null | undefined) ?? null,
      roleLabel: (payload?.roleLabel as string | null | undefined) ?? null,
    });
  });
  handle('org:agent-detail', (arg) =>
    requireOrg().getAgent(requireOrgString(arg, ORG_LIMITS.maxIdLength, 'id')),
  );
  handle('org:agent-status', (arg) => {
    const payload = arg as Record<string, unknown>;
    const id = requireOrgString(payload?.id, ORG_LIMITS.maxIdLength, 'id');
    const status = requireOrgString(payload?.status, 20, 'status');
    if (status !== 'enabled' && status !== 'disabled') {
      throw new OrgConfigError('invalid-input', '未知的 Agent 状态');
    }
    return requireOrg().setAgentStatus(id, status);
  });
  handle('org:agent-delete', (arg) =>
    requireOrg().deleteAgent(requireOrgString(arg, ORG_LIMITS.maxIdLength, 'id')),
  );

  // ------------------------------------------------------ M2-B2A 策略（仅 Owner）
  // Agent 通道调用这些会得到 unauthorized —— 不是靠界面隐藏按钮。
  const requireGrants = (): GrantStore => {
    const store = security?.grants() ?? null;
    if (!store) throw new GrantError('store-unavailable', '策略存储不可用');
    return store;
  };

  handle('security:grants', () => ({ grants: requireGrants().listAll(), count: requireGrants().count() }));

  handle('security:grants-for-agent', (arg) => {
    const agentId = requireGrantString(arg, GRANT_LIMITS.maxIdLength, 'agentId');
    return requireGrants().listForAgent(agentId);
  });

  handle('security:grant-set', (arg) => {
    const payload = arg as Record<string, unknown>;
    const action = requireGrantString(payload?.action, 20, 'action');
    if (!GRANT_ACTIONS.includes(action as (typeof GRANT_ACTIONS)[number])) {
      throw new GrantError('invalid-input', `未知动作：${action}`);
    }
    const effect = requireGrantString(payload?.effect, 20, 'effect');
    if (!GRANT_EFFECTS.includes(effect as (typeof GRANT_EFFECTS)[number])) {
      throw new GrantError('invalid-input', `未知策略效果：${effect}`);
    }
    return requireGrants().upsert({
      agentId: requireGrantString(payload?.agentId, GRANT_LIMITS.maxIdLength, 'agentId'),
      projectName: requireGrantString(
        payload?.projectName,
        GRANT_LIMITS.maxProjectNameLength,
        'projectName',
      ),
      action: action as (typeof GRANT_ACTIONS)[number],
      resource: requireGrantString(payload?.resource, GRANT_LIMITS.maxResourceLength, 'resource'),
      effect: effect as (typeof GRANT_EFFECTS)[number],
    });
  });

  handle('security:grant-remove', (arg) =>
    requireGrants().remove(requireGrantString(arg, GRANT_LIMITS.maxIdLength, 'id')),
  );

  // ------------------------------------------------------ M2-C1 本机项目卡片显示设置（仅 Owner）
  // Agent 通道调用这些会得到 unauthorized —— 不是靠界面隐藏按钮。
  const requireCards = (): CardSettingsService => {
    const service = security?.cards() ?? null;
    if (!service) throw new CardSettingsError('store-unavailable', '卡片设置存储不可用');
    return service;
  };

  handle('cards:settings', () => ({ settings: requireCards().list() }));

  handle('cards:save-order', async (arg) => {
    const payload = arg as { order?: unknown; visible?: unknown };
    if (!Array.isArray(payload?.order)) {
      throw new CardSettingsError('invalid-input', '参数 order 必须是数组');
    }
    const visible: Record<string, boolean> = {};
    const rawVisible = payload?.visible;
    if (rawVisible !== undefined && rawVisible !== null) {
      if (typeof rawVisible !== 'object' || Array.isArray(rawVisible)) {
        throw new CardSettingsError('invalid-input', '参数 visible 必须是对象');
      }
      for (const [key, value] of Object.entries(rawVisible as Record<string, unknown>)) {
        if (typeof value !== 'boolean') {
          throw new CardSettingsError('invalid-input', `visible.${key} 必须是布尔值`);
        }
        visible[key] = value;
      }
    }
    return {
      settings: await requireCards().saveOrder(payload.order as string[], visible),
    };
  });

  handle('cards:update', async (arg) => {
    const payload = arg as Record<string, unknown>;
    if (typeof payload?.visible !== 'boolean') {
      throw new CardSettingsError('invalid-input', '参数 visible 必须是布尔值');
    }
    if (hasKey(payload, 'displayTitle') && payload.displayTitle !== null && typeof payload.displayTitle !== 'string') {
      throw new CardSettingsError('invalid-input', '参数 displayTitle 必须是字符串或 null');
    }
    if (hasKey(payload, 'localNote') && payload.localNote !== null && typeof payload.localNote !== 'string') {
      throw new CardSettingsError('invalid-input', '参数 localNote 必须是字符串或 null');
    }
    return requireCards().update({
      projectName: requireCardString(payload?.projectName, CARD_LIMITS.maxProjectName, 'projectName'),
      visible: payload.visible,
      displayTitle: hasKey(payload, 'displayTitle') ? (payload.displayTitle as string | null) : undefined,
      localNote: hasKey(payload, 'localNote') ? (payload.localNote as string | null) : undefined,
    });
  });

  handle('cards:move', (arg) => {
    const payload = arg as Record<string, unknown>;
    const direction = requireCardString(payload?.direction, 10, 'direction');
    if (direction !== 'up' && direction !== 'down') {
      throw new CardSettingsError('invalid-input', '方向只能是 up 或 down');
    }
    return {
      settings: requireCards().move(
        requireCardString(payload?.projectName, CARD_LIMITS.maxProjectName, 'projectName'),
        direction,
      ),
    };
  });

  handle('cards:reset', () => ({ settings: requireCards().reset() }));

  // ------------------------------------------------------ M2-C3 本机相关项目引用（仅 Owner）
  // 无向引用，键为**正式项目名称**；C1 displayTitle 不参与身份判定。
  // Agent 通道调用这些同样会得到 unauthorized（沿用 handleOwner 的既有守卫）。
  handle('cards:links', () => ({ links: requireCards().listLinks() }));

  handle('cards:link-add', async (arg) => {
    const payload = arg as Record<string, unknown>;
    return requireCards().addLink({
      projectName: requireCardString(payload?.projectName, CARD_LIMITS.maxProjectName, 'projectName'),
      relatedName: requireCardString(payload?.relatedName, CARD_LIMITS.maxProjectName, 'relatedName'),
    });
  });

  handle('cards:link-remove', (arg) => {
    const payload = arg as Record<string, unknown>;
    // 删除不校验 knownProjects（孤儿引用必须可删），因此这里只做字符串校验
    return requireCards().removeLink({
      projectName: requireCardString(payload?.projectName, CARD_LIMITS.maxProjectName, 'projectName'),
      relatedName: requireCardString(payload?.relatedName, CARD_LIMITS.maxProjectName, 'relatedName'),
    });
  });

  // ------------------------------------------------------ M2-B2A 受控文本只读 broker
  // 只有**已登记的 Agent 通道**能调用；agentId 取自主进程绑定，绝不取自 payload。
  const handleAgent = <T>(channel: string, handler: (arg: unknown, agentId: string) => Promise<T> | T) => {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, arg: unknown) => {
      if (!security) return fail('unauthorized', '该通道未启用');
      let agentId: string;
      try {
        const principal = security.principals.requireAgent(event.sender.id);
        agentId = principal.agentId;
      } catch {
        return fail('unauthorized', '调用方不是已绑定的 Agent 通道');
      }

      // Agent 启停与存在性：每次请求都重新核验，停用后下一次即拒绝
      const agent = await security.lookupAgent(agentId);
      if (!agent) return fail('unknown-agent', '绑定的 Agent 不存在');
      if (agent.status !== 'enabled') return fail('agent-disabled', '绑定的 Agent 已停用');

      const broker = security.broker();
      if (!broker) return fail('unauthorized', 'broker 不可用');

      try {
        // payload 只允许 action/projectName/resource；任何 agentId/role 字段都被忽略
        return { ok: true, data: await handler(arg, agentId) } satisfies ApiResult<T>;
      } catch (error) {
        return toFailure(error);
      }
    });
  };

  handleAgent('agent:docs-list', (arg, agentId) => {
    const payload = arg as Record<string, unknown>;
    return security!.broker()!.list({
      agentId,
      action: 'list',
      projectName: requireBrokerString(payload?.projectName, 120, 'projectName'),
    });
  });

  handleAgent('agent:docs-read', (arg, agentId) => {
    const payload = arg as Record<string, unknown>;
    return security!.broker()!.read({
      agentId,
      action: 'read',
      projectName: requireBrokerString(payload?.projectName, 120, 'projectName'),
      resource: requireBrokerString(payload?.resource, 400, 'resource'),
    });
  });
}

function requireGrantString(value: unknown, maxLength: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GrantError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  if (value.length > maxLength) {
    throw new GrantError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return value;
}
function requireCardString(value: unknown, maxLength: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CardSettingsError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  if (value.length > maxLength) {
    throw new CardSettingsError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return value;
}

function requireBrokerString(value: unknown, maxLength: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BrokerError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  if (value.length > maxLength) {
    throw new BrokerError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return value;
}
