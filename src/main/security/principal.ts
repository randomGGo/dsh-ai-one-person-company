/**
 * M2-B2A 调用上下文与可信身份绑定。
 *
 * 设计要求（本包合同）：
 * - **身份由主进程决定，不由请求 payload 决定**。renderer/Agent 传上来的任何
 *   `agentId` / `role` / `isCeo` 之类字段一律**不参与**身份判定。
 * - 两种上下文：
 *   1. `owner`：Owner 管理通道。只有工作台主窗口（既有 BrowserWindow）可以取得。
 *   2. `agent`：Agent 通道。必须由主进程**登记**过、并且当前注入该 Agent 身份的
 *      受控 WebContents 才能取得；未登记 / 已登记但 agentId 为空 / 已停用的都会拒绝。
 * - 不提供"切换身份"的能力：每个 WebContents 的绑定在登记时固定，请求无法改变。
 *
 * 边界（不得夸大）：这不是 OS 沙箱，也不是多用户隔离。它只保证
 * 「在同一个 Electron 进程里，谁能调用哪些 IPC」由主进程登记的事实决定。
 */

/** 调用方身份种类 */
export type PrincipalKind = 'owner' | 'agent';

export interface Principal {
  kind: PrincipalKind;
  /** Agent 上下文才有；由主进程绑定，不来自请求 */
  agentId: string | null;
  /** 该 principal 对应的 WebContents id（用于审计与断言） */
  webContentsId: number;
}

export class PrincipalError extends Error {
  readonly code:
    | 'unauthorized'
    | 'unbound-principal'
    | 'unknown-agent'
    | 'agent-disabled'
    | 'forbidden';

  constructor(code: PrincipalError['code'], message: string) {
    super(message);
    this.name = 'PrincipalError';
    this.code = code;
  }
}

/** 主进程登记的 Agent 通道绑定 */
interface AgentBinding {
  agentId: string;
  /** 绑定创建时间，仅用于审计 */
  boundAt: string;
}

/**
 * 可信身份登记表。
 *
 * Owner 通道只认主窗口 WebContents；Agent 通道只认显式登记过的 WebContents。
 * 未登记的一律按「未绑定」拒绝——没有任何"默认身份"。
 */
export class PrincipalRegistry {
  private readonly ownerWebContentsIds = new Set<number>();
  private readonly agentBindings = new Map<number, AgentBinding>();

  /** 登记 Owner 管理通道（主窗口）。 */
  registerOwner(webContentsId: number): void {
    this.ownerWebContentsIds.add(webContentsId);
  }

  /** 主窗口重建 / 销毁时撤销，避免旧 id 被复用后仍被视为 Owner。 */
  unregisterOwner(webContentsId: number): void {
    this.ownerWebContentsIds.delete(webContentsId);
  }

  /**
   * 登记一个受控 Agent 通道。
   *
   * 只有主进程自己创建的、用于承载某个 Agent 的 WebContents 才应该调用它。
   * 绑定后该 WebContents 的请求永远是 `agent` 身份；它无法改成 Owner，也无法换成别的 Agent。
   */
  bindAgent(webContentsId: number, agentId: string): void {
    if (this.ownerWebContentsIds.has(webContentsId)) {
      // Owner 窗口不允许同时是 Agent 通道
      throw new PrincipalError('forbidden', 'Owner 窗口不能被登记为 Agent 通道');
    }
    if (typeof agentId !== 'string' || agentId.trim().length === 0) {
      throw new PrincipalError('unbound-principal', 'Agent 绑定必须给出非空 agentId');
    }
    this.agentBindings.set(webContentsId, { agentId, boundAt: new Date().toISOString() });
  }

  unbindAgent(webContentsId: number): void {
    this.agentBindings.delete(webContentsId);
  }

  /** 该 WebContents 是否是已登记的 Owner 通道 */
  isOwner(webContentsId: number): boolean {
    return this.ownerWebContentsIds.has(webContentsId);
  }

  /**
   * 解析调用方身份。**不读取请求参数**。
   *
   * - 已登记的 Owner → owner
   * - 已登记的 Agent → agent（带绑定的 agentId）
   * - 其他（含未登记、已解绑）→ 抛 unbound-principal
   */
  resolve(webContentsId: number): Principal {
    if (this.ownerWebContentsIds.has(webContentsId)) {
      return { kind: 'owner', agentId: null, webContentsId };
    }
    const binding = this.agentBindings.get(webContentsId);
    if (binding) {
      return { kind: 'agent', agentId: binding.agentId, webContentsId };
    }
    throw new PrincipalError('unbound-principal', '调用方未绑定可信身份，拒绝');
  }

  /** 仅 Owner 可用的守卫 */
  requireOwner(webContentsId: number): Principal {
    const principal = this.resolve(webContentsId);
    if (principal.kind !== 'owner') {
      throw new PrincipalError('forbidden', '该操作仅限 Owner 管理通道');
    }
    return principal;
  }

  /** 仅 Agent 通道可用的守卫（拿到绑定的 agentId） */
  requireAgent(webContentsId: number): Principal & { agentId: string } {
    const principal = this.resolve(webContentsId);
    if (principal.kind !== 'agent' || !principal.agentId) {
      throw new PrincipalError('forbidden', '该操作仅限已绑定的 Agent 通道');
    }
    return principal as Principal & { agentId: string };
  }

  /** 当前登记数量，供自检与测试观察 */
  describe(): { owners: number; agents: number } {
    return { owners: this.ownerWebContentsIds.size, agents: this.agentBindings.size };
  }
}
