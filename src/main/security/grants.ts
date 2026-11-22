import type { DatabaseSync } from 'node:sqlite';

/**
 * M2-B2A 运行时权限策略。
 *
 * 语义（本包合同）：
 * - 按 **(agentId, project, action, resource)** 四元组限定；
 * - 三态：`allow` / `require-approval` / `deny`；
 * - **没有明确策略 = deny**（默认拒绝），不存在"继承"或"组织关系自动授权"；
 * - 生产环境从**空配置**开始，本包不预置任何真实资料 grant；
 * - 只有 Owner 通道能改；Agent 通道不能读写策略。
 *
 * 存储：runtime 数据库（与任务库同一 SQLite 文件）的 `agent_grants` 表。
 * 更新使用单事务；失败保持旧的持久与内存状态，不产生部分授权。
 */

export type GrantEffect = 'allow' | 'require-approval' | 'deny';
export type GrantAction = 'list' | 'read';

export interface GrantRecord {
  id: string;
  agentId: string;
  /** 已纳管项目名；本包策略只按项目 + 文档粒度授权 */
  projectName: string;
  action: GrantAction;
  /** 文档相对路径；`*` 表示该项目下全部文档（仍受 D052 与项目归属约束） */
  resource: string;
  effect: GrantEffect;
  createdAt: string;
  updatedAt: string;
}

export interface GrantInput {
  agentId: string;
  projectName: string;
  action: GrantAction;
  resource: string;
  effect: GrantEffect;
}

export class GrantError extends Error {
  readonly code:
    | 'invalid-input'
    | 'not-found'
    | 'write-failed'
    | 'store-unavailable';

  constructor(code: GrantError['code'], message: string) {
    super(message);
    this.name = 'GrantError';
    this.code = code;
  }
}

/** 允许的动作集合；本包只有 list 与 read */
export const GRANT_ACTIONS: GrantAction[] = ['list', 'read'];
export const GRANT_EFFECTS: GrantEffect[] = ['allow', 'require-approval', 'deny'];

export const GRANT_LIMITS = {
  maxIdLength: 80,
  maxProjectNameLength: 120,
  maxResourceLength: 400,
} as const;

/** 通配资源标记：表示该项目下全部文档（D052 仍硬拒绝仅登记目录） */
export const WILDCARD_RESOURCE = '*';

export const GRANT_DDL = `
  CREATE TABLE IF NOT EXISTS agent_grants (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    project_name TEXT NOT NULL,
    action TEXT NOT NULL,
    resource TEXT NOT NULL,
    effect TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (agent_id, project_name, action, resource)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_grants_agent ON agent_grants(agent_id, project_name);
`;

function nowIso(): string {
  return new Date().toISOString();
}

function requireText(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GrantError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new GrantError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return trimmed;
}

interface Row {
  [key: string]: unknown;
}

export class GrantStore {
  private readonly db: DatabaseSync;
  /** 仅测试用：写入前抛出，验证失败不产生部分授权 */
  private readonly simulateWriteFailure: boolean;

  constructor(db: DatabaseSync, options: { simulateWriteFailure?: boolean } = {}) {
    this.db = db;
    this.simulateWriteFailure = options.simulateWriteFailure === true;
    // 建表是幂等的；runtime 库在 open 时已建好，这里只保证存在
    this.db.exec(GRANT_DDL);
  }

  private guard(): void {
    if (this.simulateWriteFailure) {
      throw new GrantError('write-failed', '模拟策略写入失败（测试注入）');
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* 回滚失败不掩盖原始错误 */
      }
      throw error;
    }
  }

  listAll(): GrantRecord[] {
    return (this.db.prepare('SELECT * FROM agent_grants ORDER BY created_at, id').all() as Row[]).map(
      mapGrant,
    );
  }

  /** 仅列出某个 Agent 的策略（Owner 管理页用） */
  listForAgent(agentId: string): GrantRecord[] {
    return (
      this.db.prepare('SELECT * FROM agent_grants WHERE agent_id = ? ORDER BY created_at, id').all(
        agentId,
      ) as Row[]
    ).map(mapGrant);
  }

  /**
   * 设置（新增或覆盖）一条策略。同一 (agent, project, action, resource) 唯一。
   * 原子：upsert 在单事务内，失败不改动既有策略。
   */
  upsert(input: GrantInput): GrantRecord {
    this.guard();
    const agentId = requireText(input?.agentId, GRANT_LIMITS.maxIdLength, 'agentId');
    const projectName = requireText(
      input?.projectName,
      GRANT_LIMITS.maxProjectNameLength,
      'projectName',
    );
    const action = requireText(input?.action, 20, 'action') as GrantAction;
    if (!GRANT_ACTIONS.includes(action)) {
      throw new GrantError('invalid-input', `未知动作：${action}`);
    }
    const effect = requireText(input?.effect, 20, 'effect') as GrantEffect;
    if (!GRANT_EFFECTS.includes(effect)) {
      throw new GrantError('invalid-input', `未知策略效果：${effect}`);
    }
    const resource = requireText(input?.resource, GRANT_LIMITS.maxResourceLength, 'resource');

    const at = nowIso();
    const existing = this.db
      .prepare(
        'SELECT * FROM agent_grants WHERE agent_id = ? AND project_name = ? AND action = ? AND resource = ?',
      )
      .get(agentId, projectName, action, resource) as Row | undefined;

    const id = existing ? String(existing.id) : `grant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

    this.tx(() => {
      if (existing) {
        this.db
          .prepare('UPDATE agent_grants SET effect = ?, updated_at = ? WHERE id = ?')
          .run(effect, at, id);
      } else {
        this.db
          .prepare(
            `INSERT INTO agent_grants (id, agent_id, project_name, action, resource, effect, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, agentId, projectName, action, resource, effect, at, at);
      }
    });

    return mapGrant(
      this.db.prepare('SELECT * FROM agent_grants WHERE id = ?').get(id) as Row,
    );
  }

  /** 撤销一条策略。撤销后该四元组即回到「无策略 = deny」。 */
  remove(id: string): { ok: true; id: string } {
    this.guard();
    const key = requireText(id, GRANT_LIMITS.maxIdLength, 'id');
    const existing = this.db.prepare('SELECT id FROM agent_grants WHERE id = ?').get(key) as
      | Row
      | undefined;
    if (!existing) throw new GrantError('not-found', '策略不存在');

    this.tx(() => {
      this.db.prepare('DELETE FROM agent_grants WHERE id = ?').run(key);
    });
    return { ok: true, id: key };
  }

  /**
   * 判定某次请求的效果。**默认 deny**。
   *
   * 匹配优先级：精确资源 > 通配 `*`。两者都没有 → deny。
   * 注意：这里只回答「策略怎么说」，D052 与项目归属由 broker 在实际打开对象上另行硬校验，
   * 即使这里返回 allow，broker 仍可能拒绝。
   */
  resolve(input: {
    agentId: string;
    projectName: string;
    action: GrantAction;
    resource: string;
  }): { effect: GrantEffect; matchedGrantId: string | null; reason: string } {
    const rows = this.db
      .prepare(
        'SELECT * FROM agent_grants WHERE agent_id = ? AND project_name = ? AND action = ?',
      )
      .all(input.agentId, input.projectName, input.action) as Row[];

    if (rows.length === 0) {
      return { effect: 'deny', matchedGrantId: null, reason: 'no-grant-default-deny' };
    }

    const exact = rows.find((row) => String(row.resource) === input.resource);
    if (exact) {
      return {
        effect: String(exact.effect) as GrantEffect,
        matchedGrantId: String(exact.id),
        reason: 'exact-resource',
      };
    }
    const wildcard = rows.find((row) => String(row.resource) === WILDCARD_RESOURCE);
    if (wildcard) {
      return {
        effect: String(wildcard.effect) as GrantEffect,
        matchedGrantId: String(wildcard.id),
        reason: 'wildcard-resource',
      };
    }
    return { effect: 'deny', matchedGrantId: null, reason: 'no-grant-for-resource' };
  }

  /** 生产策略应为空：仅供自检与验收断言 */
  count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS c FROM agent_grants').get() as Row).c);
  }
}

function mapGrant(row: Row): GrantRecord {
  return {
    id: String(row.id),
    agentId: String(row.agent_id),
    projectName: String(row.project_name),
    action: String(row.action) as GrantAction,
    resource: String(row.resource),
    effect: String(row.effect) as GrantEffect,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
