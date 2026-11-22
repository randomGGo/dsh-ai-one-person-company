import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  TASK_LIMITS,
  type ConcurrencyState,
  type CreateTaskInput,
  type StepStatus,
  type TaskArtifact,
  type TaskCheckpoint,
  type TaskDetail,
  type TaskEvent,
  type TaskEventType,
  type TaskStatus,
  type TaskStep,
  type TaskStoreInfo,
  type TaskSummary,
} from '../../shared/task-types';

/**
 * M2-A 任务持久化（SQLite，进程内单文件）。
 *
 * 设计要求（本包合同）：
 * - 只保存任务层数据（目标 / 项目归属 / 状态 / 步骤 / 事件 / 检查点 / 成果引用），
 *   不保存正式档案正文，也不获得任何文件读写能力；
 * - 数据库位于调用方给定的本机数据根（生产为 app.getPath('userData')），
 *   与 Markdown 档案、源码、合成夹具分开；
 * - 写入失败必须抛出，让上层能看到「未保存」，而不是静默成功；
 * - 崩溃/断电后重启：运行中任务改为 needs_review（需核对），不自动重跑未知副作用。
 *
 * 与 SQLite 有关的实现取舍记录在 docs/05-M2A-task-foundation.md。
 */

export const SCHEMA_VERSION = 4;
const DB_FILENAME = 'tasks.sqlite3';

/** v2 新增：组织配置（M2-B1）。与任务表并存，不改任务/事件/检查点/成果语义 */
export const ORG_DDL = `
  CREATE TABLE IF NOT EXISTS positions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    is_template INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    is_template INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS skill_catalog_details (
    skill_id TEXT PRIMARY KEY REFERENCES skills(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK(status IN ('active','disabled')),
    details_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    project_name TEXT,
    position_id TEXT REFERENCES positions(id),
    manager_id TEXT REFERENCES agents(id),
    role_label TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS agent_skills (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    skill_id TEXT NOT NULL REFERENCES skills(id),
    seq INTEGER NOT NULL,
    PRIMARY KEY (agent_id, skill_id)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_agents_manager ON agents(manager_id);
  CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_name);
  CREATE INDEX IF NOT EXISTS idx_agent_skills_skill ON agent_skills(skill_id);
`;

/** v1 建表 DDL：只在确认是全新数据库时执行，且与 schema_version 写入同事务 */
const SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    goal TEXT NOT NULL,
    project_name TEXT,
    project_rel_dir TEXT,
    status TEXT NOT NULL,
    mode TEXT NOT NULL,
    simulated INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    failure_reason TEXT,
    pause_reason TEXT,
    resume_from_step INTEGER
  ) STRICT;

  CREATE TABLE IF NOT EXISTS task_steps (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    simulated INTEGER NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    note TEXT,
    UNIQUE (task_id, seq)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS task_events (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    type TEXT NOT NULL,
    actor TEXT NOT NULL,
    detail TEXT NOT NULL,
    PRIMARY KEY (task_id, seq)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS task_checkpoints (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    step_seq INTEGER,
    state TEXT NOT NULL,
    resumable INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS task_artifacts (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    content_ref TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
`;

/**
 * M2-B2A 运行时权限策略表。
 *
 * 与 org 表同库（runtime 数据），但**默认空表**：生产策略从空开始，
 * 本包不预置任何真实资料 grant。三态 allow / require-approval / deny，
 * 未配置一律按 deny 处理（判定逻辑在 security/grants.ts）。
 */
const GRANT_DDL = `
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

/**
 * M2-C1 本机项目卡片显示设置（仅工作台本机配置，不回写任何 Markdown）。
 *
 * - **只新增表**，不动既有任务 / 组织 / 策略数据，向后兼容；
 * - 每个已纳管项目一条记录：显示顺序、是否在总览显示、本机显示标题、本机备注；
 * - 纯文本字段；正式项目名称 / 状态摘录 / 来源路径仍来自档案。
 */
const CARD_DDL = `
  CREATE TABLE IF NOT EXISTS project_card_settings (
    project_name TEXT PRIMARY KEY,
    sort_index INTEGER NOT NULL,
    visible INTEGER NOT NULL,
    display_title TEXT,
    local_note TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_card_order ON project_card_settings(sort_index);
`;

const INDEX_DDL = `
  CREATE INDEX IF NOT EXISTS idx_steps_task ON task_steps(task_id, seq);
  CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, seq);
  CREATE INDEX IF NOT EXISTS idx_checkpoints_task ON task_checkpoints(task_id, at);
  CREATE INDEX IF NOT EXISTS idx_artifacts_task ON task_artifacts(task_id, created_at);
`;

/**
 * M2-C3 本机「相关项目」引用表（schema v4 新增）。
 *
 * - **独立于** `project_card_settings`：C1 的 `reset()` 只删显示设置，绝不删引用；
 * - 无向引用用归一化存储保证 A-B 与 B-A 是同一条：写入时按 `project_name < related_name`
 *   字典序存放，并加 `UNIQUE(project_name, related_name)`；
 * - 只存正式项目名称，不存 `display_title` —— C1 自定义标题不是身份键；
 * - 孤儿引用（目标已不在索引）合法保留，删除时不校验 `knownProjects`。
 */
const CARD_LINK_DDL = `
  CREATE TABLE IF NOT EXISTS project_card_links (
    project_name TEXT NOT NULL,
    related_name TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_name, related_name)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_card_links_related ON project_card_links(related_name);
`;

/** 数据根下禁止与档案/源码混放的校验：这些名字不合法 */
const FORBIDDEN_DIR_SEGMENTS = ['99-', '.obsidian', '.git', 'node_modules'];

/** 持有者租约文件：与任务库同目录，记录「谁在运行时负责做崩溃恢复」 */
const LEASE_FILENAME = 'tasks.owner.json';

/** 租约心跳默认 15 秒；引擎每拍推进都会刷新 */
const DEFAULT_LEASE_TTL_MS = 15_000;

interface LeaseRecord {
  ownerId: string;
  pid: number;
  hostname: string;
  heartbeatAt: string;
}

/** 本机 pid 是否仍存活；无法判断（EPERM 等）时按「可能存活」处理，宁保守 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    return true;
  }
}

export class TaskStoreError extends Error {
  readonly code:
    | 'invalid-input'
    | 'not-found'
    | 'invalid-transition'
    | 'store-unavailable'
    | 'write-failed'
    | 'limit-reached'
    | 'forbidden-location';

  constructor(code: TaskStoreError['code'], message: string) {
    super(message);
    this.name = 'TaskStoreError';
    this.code = code;
  }
}

/** 允许的状态迁移。任何不在表内的迁移都拒绝，避免状态机被任意改写 */
const ALLOWED_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  queued: ['running', 'cancelled', 'needs_review'],
  running: ['completed', 'failed', 'paused', 'cancelled', 'needs_review'],
  paused: ['queued', 'cancelled'],
  needs_review: ['queued', 'completed', 'cancelled', 'failed'],
  completed: [],
  failed: ['queued', 'cancelled'],
  cancelled: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/**
 * schema 检查结论。检查阶段只读，不写任何东西：
 * - `empty`：全新库，需要建表；
 * - `v1`：版本一致，只补幂等索引；
 * - `reject`：不兼容 / 不是任务库，必须拒绝且不改动既有库。
 */
type SchemaVerdict =
  | { kind: 'empty' }
  | { kind: 'current' }
  | { kind: 'migrate-v1-to-v2' }
  | { kind: 'migrate-v2-to-v3' }
  | { kind: 'migrate-v3-to-v4' }
  | { kind: 'reject'; message: string };
function nowIso(): string {
  return new Date().toISOString();
}

function assertDataRootIsolated(dataRoot: string): string {
  const resolved = path.resolve(dataRoot);
  const normalized = resolved.replace(/\\/g, '/');
  for (const segment of normalized.split('/')) {
    if (segment.length === 0) continue;
    if (FORBIDDEN_DIR_SEGMENTS.some((blocked) => segment.startsWith(blocked))) {
      throw new TaskStoreError(
        'forbidden-location',
        `数据目录不得与档案 / 源码 / 缓存混放：${segment}`,
      );
    }
  }
  return resolved;
}

export interface TaskStoreOptions {
  /** 数据根目录（生产为 app.getPath('userData')，测试为独立临时目录） */
  dataRoot: string;
  /** 仅用于测试：打开后立即关闭底层句柄，模拟写入失败 */
  simulateWriteFailure?: boolean;
  /** 仅用于测试：覆盖默认的持有者租约有效期 */
  leaseTtlMs?: number;
}

interface Row {
  [key: string]: unknown;
}

export class TaskStore {
  readonly dataRoot: string;
  readonly databasePath: string;

  private db: DatabaseSync | null = null;
  private openedAt = '';
  private journalMode = 'unknown';
  private recoveredOnStartup = 0;
  private concurrencyLimit: number = TASK_LIMITS.defaultConcurrency;
  private readonly simulateWriteFailure: boolean;
  private readonly leaseTtlMs: number;
  private readonly ownerId: string;
  /** 本实例是否持有该库的活跃持有权（决定能否执行崩溃恢复） */
  private holdsLease = false;
  /** v1→v2 迁移成功后留下的备份路径，供复查与回滚 */
  private lastMigrationBackupPath: string | null = null;
  /** 本次 open() 是否真的新建了数据库（用于区分「首次初始化」与「打开既有库」） */
  private freshlyCreated = false;

  constructor(options: TaskStoreOptions) {
    this.dataRoot = assertDataRootIsolated(options.dataRoot);
    this.databasePath = path.join(this.dataRoot, DB_FILENAME);
    this.simulateWriteFailure = options.simulateWriteFailure === true;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.ownerId = `owner-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /** 本实例当前是否持有活跃租约 */
  get hasLease(): boolean {
    return this.holdsLease;
  }

  /** 租约文件路径（与任务库同目录） */
  get leasePath(): string {
    return path.join(this.dataRoot, LEASE_FILENAME);
  }

  // ---------------------------------------------------------------- 生命周期

  /** 打开（必要时创建）数据库、建表、执行启动恢复。失败抛出，不吞错。 */
  open(): TaskStoreInfo {
    if (this.db) return this.info();
    // 每次打开都重新判定，避免上一次的状态影响本次
    this.freshlyCreated = false;

    try {
      fs.mkdirSync(this.dataRoot, { recursive: true });
    } catch (error) {
      throw new TaskStoreError(
        'store-unavailable',
        `无法创建数据目录：${(error as Error).message}`,
      );
    }

    try {
      this.db = new DatabaseSync(this.databasePath);
    } catch (error) {
      this.db = null;
      throw new TaskStoreError(
        'store-unavailable',
        `无法打开任务数据库：${(error as Error).message}`,
      );
    }

    try {
      // 顺序（2026-10-26 R2 修正）：
      // 1) 只读检查 schema 版本并拒绝不兼容库 —— 不做任何持久写入；
      // 2) 通过后才设置持久 PRAGMA（journal_mode=WAL 会改文件）与建表；
      // 3) 最后判定持有权并做崩溃恢复。
      //
      // 旧顺序是 applyPragmas() → migrate()，导致 schema_version=999 的库虽然被拒绝，
      // 但 journal_mode 已经从 DELETE 改成 WAL、文件 SHA 变化 —— 违反「拒绝不改既有库」。
      const verdict = this.inspectSchema();
      if (verdict.kind === 'reject') {
        throw new TaskStoreError('store-unavailable', verdict.message);
      }

      this.applyPragmas();
      if (verdict.kind === 'empty') {
        this.createSchema();
        // 只有「本次确实新建了库」才算首次初始化；旧的既有 v2 库绝不能据此补播模板
        this.freshlyCreated = true;
      } else if (verdict.kind === 'migrate-v1-to-v2') {
        // v1 → 当前版本：先备份再在单事务内补齐缺失表并升版本；失败整体回滚且不动库
        this.migrateForward(1);
      } else if (verdict.kind === 'migrate-v2-to-v3') {
        // v2 → v3：只新增本机卡片设置表，既有任务 / 组织 / 策略数据一律不动
        this.migrateForward(2);
      } else if (verdict.kind === 'migrate-v3-to-v4') {
        // v3 → v4：只新增本机「相关项目」引用表，既有任务 / 组织 / 策略 / C1 设置一律不动
        this.migrateForward(3);
      } else {
        this.ensureIndexes();
      }

      // 先判定本实例是否持有该库的活跃持有权，再决定是否执行崩溃恢复。
      // 同一用户重复打开时，第二个实例不能把第一个仍在跑的任务当成进程中断。
      this.holdsLease = this.acquireLease();
      this.recoveredOnStartup = this.holdsLease ? this.recoverInterruptedRuns() : 0;
      this.loadConcurrencyLimit();
    } catch (error) {
      this.close();
      throw error;
    }

    this.openedAt = nowIso();
    return this.info();
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // 关闭失败不应掩盖调用方的其他错误
    }
    this.db = null;
    this.releaseLease();
  }

  get isOpen(): boolean {
    return this.db !== null;
  }

  /**
   * 读取现有租约并判断是否仍由活跃实例持有。
   *
   * 判活规则（2026-10-26 R2 修正）：
   * - **同机**：以 PID 是否存活为唯一判据。心跳新鲜度不能证明进程还活着
   *   （进程被 taskkill 后心跳仍是「刚刚」，旧逻辑因此把死 owner 当活 owner）。
   * - **跨机**（租约 hostname 不同，无法查别人的 PID）：退回心跳新鲜度。
   *
   * 损坏或缺失的租约视为「无活跃持有者」，由本实例接管。
   */
  private readLiveLease(): LeaseRecord | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.leasePath, 'utf8');
    } catch {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const record = parsed as Partial<LeaseRecord>;
    if (typeof record.ownerId !== 'string' || record.ownerId.length === 0) return null;

    const sameHost = record.hostname === os.hostname();
    const pid = Number(record.pid ?? 0);

    let live: boolean;
    if (sameHost) {
      // 同机：PID 死了就是死了，心跳再新也不算活
      live = Number.isInteger(pid) && pid > 0 && isProcessAlive(pid);
    } else {
      const heartbeatMs = Date.parse(String(record.heartbeatAt ?? ''));
      live = Number.isFinite(heartbeatMs) && Date.now() - heartbeatMs <= this.leaseTtlMs;
    }

    if (!live) return null;
    return {
      ownerId: String(record.ownerId),
      pid,
      hostname: String(record.hostname ?? ''),
      heartbeatAt: String(record.heartbeatAt ?? ''),
    };
  }

  private writeLease(heartbeatAt: string): boolean {
    try {
      fs.writeFileSync(
        this.leasePath,
        JSON.stringify(
          {
            ownerId: this.ownerId,
            pid: process.pid,
            hostname: os.hostname(),
            heartbeatAt,
          } satisfies LeaseRecord,
          null,
          2,
        ),
        'utf8',
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 申请持有权。
   *
   * 目标只是「同一用户正常重复打开不破坏状态」这一最小保证：
   * - 已有其他活跃持有者 → 本实例不接管、不覆盖对方租约、不执行崩溃恢复；
   * - 无活跃持有者（对方进程已退出 / 心跳过期 / 租约损坏）→ 接管并照常恢复。
   *
   * 不是多用户或 OS 级互斥；租约与任务库同目录，属同一数据根。
   */
  private acquireLease(): boolean {
    const live = this.readLiveLease();
    if (live && live.ownerId !== this.ownerId) {
      return false;
    }
    if (!this.writeLease(nowIso())) {
      // 写不进租约时保守地不执行恢复，避免误判他人正在运行的任务
      return false;
    }
    return true;
  }

  /**
   * 刷新心跳；必要时接管已死 owner 的持有权。
   *
   * 2026-10-26 R2：原先非持有者直接 return，导致「死 owner 后同一个 Store 永远不接管、
   * 必须再开第三个实例」的缺陷。现在非持有者会重新判定一次：
   * - 仍有活跃 owner → 保持不持有；
   * - owner 已死（同机 PID 不存在）/ 租约过期 / 租约损坏 → 接管，并立即执行崩溃恢复。
   *
   * 恢复是幂等的（只把 status='running' 改成 'needs_review'），所以重复调用安全。
   */
  heartbeat(): void {
    if (!this.db) return;
    try {
      if (!this.holdsLease) {
        const live = this.readLiveLease();
        if (live && live.ownerId !== this.ownerId) {
          return; // 另有活跃 owner，继续保持不持有
        }
        if (!this.writeLease(nowIso())) return;
        this.holdsLease = true;
        // 刚接管：把遗留的运行中任务转为需核对，并累加计数供 UI/日志观察
        try {
          const recovered = this.recoverInterruptedRuns();
          this.recoveredOnStartup += recovered;
        } catch {
          // 恢复失败不阻断心跳；下次心跳会重试
        }
        return;
      }

      const live = this.readLiveLease();
      // 已被其他实例接管时不再续租，避免两个实例争同一份租约
      if (live && live.ownerId !== this.ownerId) {
        this.holdsLease = false;
        return;
      }
      if (!this.writeLease(nowIso())) {
        // 单次心跳失败忽略；连续失败由租约过期自然降级
      }
    } catch {
      // 心跳失败不抛错
    }
  }

  private releaseLease(): void {
    if (!this.holdsLease) {
      this.holdsLease = false;
      return;
    }
    try {
      const live = this.readLiveLease();
      if (!live || live.ownerId === this.ownerId) {
        fs.rmSync(this.leasePath, { force: true });
      }
    } catch {
      // 清理失败不影响关闭
    }
    this.holdsLease = false;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new TaskStoreError('store-unavailable', '任务数据库尚未打开');
    }
    if (this.simulateWriteFailure) {
      // 测试用：让所有写入路径走失败分支，验证界面不会显示「已保存」
      throw new TaskStoreError('write-failed', '模拟写入失败（测试注入）');
    }
    return this.db;
  }

  /** 只读查询用的句柄：模拟写入失败时仍允许读，便于验证「读得到旧数据、写失败」 */
  private requireReadDb(): DatabaseSync {
    if (!this.db) {
      throw new TaskStoreError('store-unavailable', '任务数据库尚未打开');
    }
    return this.db;
  }

  private applyPragmas(): void {
    const db = this.db as DatabaseSync;
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA synchronous = FULL');
    const row = db.prepare('PRAGMA journal_mode').get() as Row | undefined;
    this.journalMode = typeof row?.journal_mode === 'string' ? row.journal_mode : 'unknown';
  }

  /**
   * 只读检查既有库的 schema 状态。**不做任何写入**（不设 PRAGMA、不建表、不写租约）。
   *
   * 2026-10-26 R2：把「检查」与「写」彻底分开，保证不兼容库在任何持久修改前就被拒绝。
   * 旧实现先跑 applyPragmas()（journal_mode=WAL 是库级持久修改）再检查版本。
   */
  private inspectSchema(): SchemaVerdict {
    const db = this.db as DatabaseSync;

    const userTables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Row[];
    const tableNames = userTables.map((row) => String(row.name));

    if (tableNames.length === 0) {
      return { kind: 'empty' };
    }

    if (!tableNames.includes('meta')) {
      return {
        kind: 'reject',
        message: `目标文件不是任务库（缺少 meta 表），拒绝改写：${tableNames.join(', ')}`,
      };
    }

    const current = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | Row
      | undefined;
    if (!current) {
      return {
        kind: 'reject',
        message: '既有数据库缺少 schema_version，无法确认版本；为不猜测迁移而拒绝打开',
      };
    }

    const version = Number(current.value);
    if (version === SCHEMA_VERSION) return { kind: 'current' };
    if (version === 3) return { kind: 'migrate-v3-to-v4' };
    if (version === 2) return { kind: 'migrate-v2-to-v3' };
    if (version === 1) {
      return { kind: 'migrate-v1-to-v2' };
    }
    return {
      kind: 'reject',
      message: `数据库 schema 版本不兼容：现有 ${String(current.value)}，期望 ${SCHEMA_VERSION}`,
    };
  }

  /** 全新数据库初始化：DDL（含索引、组织表）与版本写入同事务，失败整体回滚，不留半初始化 schema */
  private createSchema(): void {
    const db = this.db as DatabaseSync;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(SCHEMA_DDL);
      db.exec(INDEX_DDL);
      db.exec(ORG_DDL);
      db.exec(GRANT_DDL);
      db.exec(CARD_DDL);
      db.exec(CARD_LINK_DDL);
      db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(
        String(SCHEMA_VERSION),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new TaskStoreError(
        'store-unavailable',
        `初始化任务库失败（已回滚）：${(error as Error).message}`,
      );
    }
  }

  /**
   * 受控向前迁移：`fromVersion` → 当前 `SCHEMA_VERSION`。
   *
   * 安全要求（沿用 M2-A / R1 已验证的契约，本包不放松）：
   * 1. 迁移前先做完整备份（`VACUUM INTO`），备份失败则不迁移，库不动；
   * 2. 「补齐缺失表 + 升版本」在**同一个事务**里，失败整体回滚，库保持在 `fromVersion`；
   * 3. 只**新增**表（组织表、策略表、本机卡片设置表），既有任务 / 事件 / 检查点 /
   *    成果 / 组织 / 策略数据一律不动 —— 有专门用例逐项断言。
   *
   * 备份文件与数据库同目录，命名 `tasks.v<from>-backup-<时间戳>.sqlite3`。
   */
  private migrateForward(fromVersion: 1 | 2 | 3): void {
    const db = this.db as DatabaseSync;

    // 先算备份路径并落盘；失败即中止，不进入 DDL
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(this.dataRoot, `tasks.v${fromVersion}-backup-${stamp}.sqlite3`);
    try {
      db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    } catch (error) {
      throw new TaskStoreError(
        'store-unavailable',
        `迁移前备份失败，已中止（库未改动）：${(error as Error).message}`,
      );
    }
    this.lastMigrationBackupPath = backupPath;

    db.exec('BEGIN IMMEDIATE');
    try {
      // v1 缺组织表 + 策略表 + 卡片设置表 + 引用表；
      // v2 已有组织/策略，需补卡片设置表 + 引用表；
      // v3 已有卡片设置表，只需补引用表（C1 既有行原样保留）。
      // 全部用 CREATE TABLE IF NOT EXISTS，因此对已存在者天然幂等。
      if (fromVersion === 1) {
        db.exec(ORG_DDL);
        db.exec(GRANT_DDL);
      }
      if (fromVersion <= 2) {
        db.exec(CARD_DDL);
      }
      db.exec(CARD_LINK_DDL);
      db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(
        String(SCHEMA_VERSION),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new TaskStoreError(
        'store-unavailable',
        `迁移到 v${SCHEMA_VERSION} 失败（已回滚，库仍为 v${fromVersion}；备份见 ${backupPath}）：${(error as Error).message}`,
      );
    }
  }

  /** 既有同版本库：只补缺失索引（幂等），不新增表、不改数据 */
  private ensureIndexes(): void {
    const db = this.db as DatabaseSync;
    db.exec(INDEX_DDL);
    // 组织表、策略表、卡片设置表与相关项目引用表同样幂等补齐（CREATE TABLE IF NOT EXISTS）
    db.exec(ORG_DDL);
    db.exec(GRANT_DDL);
    db.exec(CARD_DDL);
    db.exec(CARD_LINK_DDL);
  }

  private loadConcurrencyLimit(): void {
    const db = this.db as DatabaseSync;
    const row = db.prepare("SELECT value FROM meta WHERE key = 'concurrency_limit'").get() as
      | Row
      | undefined;
    if (row) {
      const parsed = Number(row.value);
      if (Number.isInteger(parsed)) {
        this.concurrencyLimit = clampLimit(parsed);
        return;
      }
    }
    this.concurrencyLimit = TASK_LIMITS.defaultConcurrency;
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('concurrency_limit', ?)").run(
      String(this.concurrencyLimit),
    );
  }

  /**
   * 启动恢复：上次运行中（running）的任务在进程退出/崩溃后不应自动续跑，
   * 因为它们可能已经产生了未知副作用。统一改为 needs_review，并记一条事件。
   */
  private recoverInterruptedRuns(): number {
    const db = this.db as DatabaseSync;
    const rows = db.prepare("SELECT id FROM tasks WHERE status = 'running'").all() as Row[];
    if (rows.length === 0) return 0;

    const at = nowIso();
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db.prepare(
        "UPDATE tasks SET status = 'needs_review', updated_at = ?, failure_reason = ? WHERE id = ? AND status = 'running'",
      );
      for (const row of rows) {
        const id = String(row.id);
        update.run(at, '进程中断：运行中的模拟任务需人工核对后再继续', id);
        this.appendEvent(id, 'interrupted', 'system', {
          reason: 'process-restart',
          note: '运行中任务在重启后不自动续跑，需核对检查点后手动继续',
        });
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return rows.length;
  }

  // ---------------------------------------------------------------- 查询

  info(): TaskStoreInfo {
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(this.databasePath).size;
    } catch {
      sizeBytes = 0;
    }
    return {
      databasePath: this.databasePath,
      dataRoot: this.dataRoot,
      schemaVersion: SCHEMA_VERSION,
      sizeBytes,
      journalMode: this.journalMode,
      openedAt: this.openedAt,
      recoveredOnStartup: this.recoveredOnStartup,
      migrationBackupPath: this.lastMigrationBackupPath,
    };
  }

  get migrationBackupPath(): string | null {
    return this.lastMigrationBackupPath;
  }

  /**
   * 本次 `open()` 是否**新建**了数据库。
   *
   * 用途：区分「真正的首次初始化」（可以播种示例模板）与「打开既有库」
   * （绝不能补播，否则旧版 v2 用户删除模板的状态会被撤销）。
   * 关闭后重新 open 时重置。
   */
  get isFreshDatabase(): boolean {
    return this.freshlyCreated;
  }

  /**
   * 供同库的组织配置服务（M2-B1）复用同一个数据库连接。
   *
   * 只返回底层句柄，不额外暴露文件路径能力；调用方仍需自行做事务与校验。
   * 未打开时抛错，避免在未初始化库上做读写。
   */
  get database(): DatabaseSync {
    if (!this.db) throw new TaskStoreError('store-unavailable', '任务数据库尚未打开');
    return this.db;
  }

  concurrency(): ConcurrencyState {
    const db = this.requireReadDb();
    const running = db
      .prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'running'")
      .get() as Row;
    const queued = db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'queued'").get() as Row;
    return {
      limit: this.concurrencyLimit,
      running: Number(running.c ?? 0),
      queued: Number(queued.c ?? 0),
      minLimit: TASK_LIMITS.minConcurrency,
      maxLimit: TASK_LIMITS.maxConcurrency,
      note: '并发上限只影响模拟任务的领取数量，不改变任何资料或工具权限',
    };
  }

  list(): TaskSummary[] {
    const db = this.requireReadDb();
    const rows = db
      .prepare(
        `SELECT t.*,
                (SELECT COUNT(*) FROM task_steps s WHERE s.task_id = t.id) AS step_count,
                (SELECT COUNT(*) FROM task_steps s WHERE s.task_id = t.id AND s.status = 'done') AS steps_done,
                (SELECT COUNT(*) FROM task_checkpoints c WHERE c.task_id = t.id) AS checkpoint_count,
                (SELECT COUNT(*) FROM task_artifacts a WHERE a.task_id = t.id) AS artifact_count,
                (SELECT MAX(e.at) FROM task_events e WHERE e.task_id = t.id) AS last_event_at
           FROM tasks t
          ORDER BY t.created_at DESC`,
      )
      .all() as Row[];
    return rows.map((row) => mapSummary(row));
  }

  get(id: string): TaskDetail {
    const db = this.requireReadDb();
    const row = db
      .prepare(
        `SELECT t.*,
                (SELECT COUNT(*) FROM task_steps s WHERE s.task_id = t.id) AS step_count,
                (SELECT COUNT(*) FROM task_steps s WHERE s.task_id = t.id AND s.status = 'done') AS steps_done,
                (SELECT COUNT(*) FROM task_checkpoints c WHERE c.task_id = t.id) AS checkpoint_count,
                (SELECT COUNT(*) FROM task_artifacts a WHERE a.task_id = t.id) AS artifact_count,
                (SELECT MAX(e.at) FROM task_events e WHERE e.task_id = t.id) AS last_event_at
           FROM tasks t WHERE t.id = ?`,
      )
      .get(id) as Row | undefined;
    if (!row) throw new TaskStoreError('not-found', '任务不存在');

    const steps = db
      .prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY seq')
      .all(id) as Row[];
    const events = db
      .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY seq')
      .all(id) as Row[];
    const checkpoints = db
      .prepare('SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY at, id')
      .all(id) as Row[];
    const artifacts = db
      .prepare('SELECT * FROM task_artifacts WHERE task_id = ? ORDER BY created_at, id')
      .all(id) as Row[];

    return {
      ...mapSummary(row),
      steps: steps.map(mapStep),
      events: events.map(mapEvent),
      checkpoints: checkpoints.map(mapCheckpoint),
      artifacts: artifacts.map(mapArtifact),
    };
  }

  // ---------------------------------------------------------------- 写入

  private appendEvent(
    taskId: string,
    type: TaskEventType,
    actor: TaskEvent['actor'],
    detail: Record<string, unknown>,
  ): void {
    const db = this.db as DatabaseSync;
    const seqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM task_events WHERE task_id = ?')
      .get(taskId) as Row;
    const seq = Number(seqRow.next);
    db.prepare(
      'INSERT INTO task_events (task_id, seq, at, type, actor, detail) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(taskId, seq, nowIso(), type, actor, JSON.stringify(detail));
  }

  create(input: CreateTaskInput): TaskDetail {
    const db = this.requireDb();
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    if (goal.length === 0) throw new TaskStoreError('invalid-input', '任务目标不能为空');
    if (goal.length > TASK_LIMITS.maxGoalLength) {
      throw new TaskStoreError('invalid-input', `任务目标超过 ${TASK_LIMITS.maxGoalLength} 字`);
    }
    const projectName =
      typeof input.projectName === 'string' && input.projectName.trim().length > 0
        ? input.projectName.trim()
        : null;
    if (projectName && projectName.length > TASK_LIMITS.maxProjectNameLength) {
      throw new TaskStoreError('invalid-input', '项目名过长');
    }

    const id = `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const at = nowIso();

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO tasks (id, goal, project_name, project_rel_dir, status, mode, simulated,
                            created_at, updated_at, started_at, finished_at,
                            failure_reason, pause_reason, resume_from_step)
         VALUES (?, ?, ?, ?, 'queued', 'simulated', 1, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
      ).run(id, goal, projectName, projectName ? `02-项目档案/${projectName}` : null, at, at);

      const steps = buildSimulatedSteps();
      const insertStep = db.prepare(
        `INSERT INTO task_steps (id, task_id, seq, name, status, simulated, started_at, finished_at, note)
         VALUES (?, ?, ?, ?, 'pending', 1, NULL, NULL, ?)`,
      );
      for (const step of steps) {
        insertStep.run(`${id}-s${step.seq}`, id, step.seq, step.name, step.note ?? null);
      }

      this.appendEvent(id, 'created', 'user', {
        goal,
        projectName,
        mode: 'simulated',
        simulated: true,
      });
      this.appendEvent(id, 'queued', 'system', {
        note: '模拟任务，不执行真实命令，不产生外部副作用',
      });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (error instanceof TaskStoreError) throw error;
      throw new TaskStoreError('write-failed', `创建任务失败：${(error as Error).message}`);
    }

    return this.get(id);
  }

  /**
   * 领取下一个排队任务（并发上限检查在此）。
   * 达到上限时不领取，返回 null —— 调用方据此显示「等待槽位」。
   */
  claimNext(): TaskDetail | null {
    const db = this.requireDb();
    const state = this.concurrency();
    if (state.running >= this.concurrencyLimit) return null;

    const next = db
      .prepare("SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at LIMIT 1")
      .get() as Row | undefined;
    if (!next) return null;

    const id = String(next.id);
    db.exec('BEGIN IMMEDIATE');
    try {
      const at = nowIso();
      const result = db
        .prepare(
          "UPDATE tasks SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?, failure_reason = NULL WHERE id = ? AND status = 'queued'",
        )
        .run(at, at, id);
      if (Number(result.changes) === 0) {
        db.exec('ROLLBACK');
        return null;
      }
      this.appendEvent(id, 'started', 'simulator', {
        simulated: true,
        note: '开始运行模拟任务（不执行真实命令）',
      });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return this.get(id);
  }

  /** 执行模拟任务的下一步。返回更新后的任务；没有待执行步骤时直接完成。 */
  advance(id: string): TaskDetail {
    const db = this.requireDb();
    const task = this.get(id);
    if (task.status !== 'running') {
      throw new TaskStoreError('invalid-transition', `任务当前状态为 ${task.status}，不能推进`);
    }

    const nextStep = task.steps.find((step) => step.status === 'pending');
    const at = nowIso();
    // 这是最后一步吗？是的话在同一次事务里直接完成，避免多一个「空转」拍
    const remainingAfter = task.steps.filter(
      (step) => step.status === 'pending' && step.id !== nextStep?.id,
    ).length;
    const finishesNow = nextStep !== undefined && remainingAfter === 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      if (nextStep) {
        db.prepare(
          "UPDATE task_steps SET status = 'done', started_at = COALESCE(started_at, ?), finished_at = ? WHERE id = ?",
        ).run(at, at, nextStep.id);
        this.appendEvent(id, 'step_started', 'simulator', { seq: nextStep.seq, name: nextStep.name });
        this.appendEvent(id, 'step_finished', 'simulator', {
          seq: nextStep.seq,
          name: nextStep.name,
          simulated: true,
          note: '模拟步骤完成，未执行任何真实命令',
        });
        this.insertCheckpoint(id, nextStep.seq, { completedStep: nextStep.seq });

        if (finishesNow) {
          this.markCompleted(id, at, nextStep.seq);
        } else {
          db.prepare('UPDATE tasks SET updated_at = ?, resume_from_step = ? WHERE id = ?').run(
            at,
            nextStep.seq,
            id,
          );
        }
      } else {
        this.markCompleted(id, at, null);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return this.get(id);
  }

  /** 完成收尾：状态、事件、最终检查点。调用方负责事务 */
  private markCompleted(taskId: string, at: string, lastStepSeq: number | null): void {
    const db = this.db as DatabaseSync;
    db.prepare(
      "UPDATE tasks SET status = 'completed', finished_at = ?, updated_at = ?, resume_from_step = ? WHERE id = ?",
    ).run(at, at, lastStepSeq, taskId);
    this.appendEvent(taskId, 'completed', 'simulator', {
      simulated: true,
      note: '模拟任务完成；未执行真实命令，也不代表任何真实业务成果',
    });
    this.insertCheckpoint(taskId, lastStepSeq, { completed: true });
  }

  private insertCheckpoint(taskId: string, stepSeq: number | null, state: Record<string, unknown>): void {
    const db = this.db as DatabaseSync;
    const id = `ck-${taskId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    db.prepare(
      'INSERT INTO task_checkpoints (id, task_id, at, step_seq, state, resumable) VALUES (?, ?, ?, ?, ?, 1)',
    ).run(id, taskId, nowIso(), stepSeq, JSON.stringify(state));
  }

  addArtifact(
    taskId: string,
    artifact: { kind: string; label: string; contentRef: string },
  ): TaskArtifact {
    const db = this.requireDb();
    // 任务必须存在（外键也会拦，但这里先给出明确错误）
    this.get(taskId);
    if (artifact.label.length === 0 || artifact.label.length > TASK_LIMITS.maxArtifactLabelLength) {
      throw new TaskStoreError('invalid-input', '成果标签长度不合法');
    }
    if (
      artifact.contentRef.length === 0 ||
      artifact.contentRef.length > TASK_LIMITS.maxArtifactContentLength
    ) {
      throw new TaskStoreError('invalid-input', '成果引用长度不合法');
    }
    const id = `art-${taskId}-${Date.now().toString(36)}`;
    const at = nowIso();

    // 成果行与其审计事件必须一起提交或一起回滚：分两次独立写会在事件失败时
    // 留下「有成果、无对应事件」的分叉状态，审计历史与成果列表不一致。
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        'INSERT INTO task_artifacts (id, task_id, kind, label, content_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, taskId, artifact.kind, artifact.label, artifact.contentRef, at);
      this.appendEvent(taskId, 'artifact', 'simulator', { artifactId: id, label: artifact.label });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    return { id, kind: artifact.kind, label: artifact.label, contentRef: artifact.contentRef, createdAt: at };
  }

  /** 状态迁移：pause / resume / cancel / retry。非法迁移一律拒绝 */
  transition(id: string, action: 'pause' | 'resume' | 'cancel' | 'retry', reason?: string): TaskDetail {
    const db = this.requireDb();
    const task = this.get(id);
    const at = nowIso();
    const note = typeof reason === 'string' ? reason.slice(0, 300) : '';

    const plan = planTransition(task.status, action);

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE tasks SET status = ?, updated_at = ?, pause_reason = ? WHERE id = ?').run(
        plan.next,
        at,
        plan.next === 'paused' ? note || '用户暂停' : null,
        id,
      );
      this.appendEvent(id, plan.event, 'user', { action, from: task.status, to: plan.next, note });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return this.get(id);
  }

  /** 模拟失败：由用户显式触发，事件与状态都标注「模拟」，不伪装成真实执行错误 */
  failSimulated(id: string, reason: string): TaskDetail {
    const db = this.requireDb();
    const task = this.get(id);
    if (task.status !== 'running' && task.status !== 'queued') {
      throw new TaskStoreError(
        'invalid-transition',
        `只有排队或运行中的任务可以标记模拟失败（当前 ${task.status}）`,
      );
    }
    const at = nowIso();
    const note = reason.trim().slice(0, 300) || '用户标记模拟失败';

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        "UPDATE tasks SET status = 'failed', finished_at = ?, updated_at = ?, failure_reason = ? WHERE id = ?",
      ).run(at, at, note, id);
      this.appendEvent(id, 'failed', 'user', {
        simulated: true,
        reason: note,
        note: '用户主动标记的模拟失败；未执行真实命令',
      });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return this.get(id);
  }

  setConcurrencyLimit(limit: number): ConcurrencyState {
    const db = this.requireDb();
    if (!Number.isInteger(limit)) throw new TaskStoreError('invalid-input', '并发上限必须是整数');
    if (limit < TASK_LIMITS.minConcurrency || limit > TASK_LIMITS.maxConcurrency) {
      throw new TaskStoreError(
        'invalid-input',
        `并发上限必须在 ${TASK_LIMITS.minConcurrency}–${TASK_LIMITS.maxConcurrency} 之间`,
      );
    }
    const before = this.concurrencyLimit;

    // 持久化必须先成功，内存值最后发布：先改内存再写库会在写失败时留下
    // 「内存 3 / 磁盘 1」的分裂状态（当前会话按 3 个槽调度、重启后又回到 1）。
    // 设置与其状态事件也在同一事务里提交。
    const running = db
      .prepare("SELECT id FROM tasks WHERE status = 'running' ORDER BY created_at")
      .all() as Row[];

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('concurrency_limit', ?)").run(
        String(limit),
      );

      // 降低上限不终止已在运行的任务：只记录事件，之后不再领取新任务
      for (const row of running) {
        this.appendEvent(String(row.id), 'concurrency_changed', 'user', {
          from: before,
          to: limit,
          note: limit < before ? '上限降低：已运行任务继续，暂不领取新任务' : '上限提高',
        });
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    // 事务提交成功后才发布内存值：失败路径上 this.concurrencyLimit 保持原值
    this.concurrencyLimit = limit;
    return this.concurrency();
  }
}

function clampLimit(value: number): number {
  if (value < TASK_LIMITS.minConcurrency) return TASK_LIMITS.minConcurrency;
  if (value > TASK_LIMITS.maxConcurrency) return TASK_LIMITS.maxConcurrency;
  return value;
}

function planTransition(
  current: TaskStatus,
  action: 'pause' | 'resume' | 'cancel' | 'retry',
): { next: TaskStatus; event: TaskEventType } {
  const fail = (message: string) => new TaskStoreError('invalid-transition', message);

  if (action === 'pause') {
    if (current !== 'running') throw fail(`只有运行中的任务可以暂停（当前 ${current}）`);
    return { next: 'paused', event: 'paused' };
  }
  if (action === 'resume') {
    if (current !== 'paused' && current !== 'needs_review') {
      throw fail(`只有暂停或需核对的任务可以手动继续（当前 ${current}）`);
    }
    return { next: 'queued', event: 'resumed' };
  }
  if (action === 'cancel') {
    if (current === 'completed' || current === 'cancelled') {
      throw fail(`已完成或已取消的任务不能再取消（当前 ${current}）`);
    }
    return { next: 'cancelled', event: 'cancelled' };
  }
  // retry：仅允许失败任务重新排队
  if (current !== 'failed') throw fail(`只有失败的任务可以重试（当前 ${current}）`);
  return { next: 'queued', event: 'queued' };
}

function buildSimulatedSteps(): { seq: number; name: string; note: string }[] {
  return [
    { seq: 1, name: '模拟：接收任务目标', note: '只记录文本，不调用模型' },
    { seq: 2, name: '模拟：读取项目引用', note: '不访问文件系统，仅记录项目名' },
    { seq: 3, name: '模拟：生成步骤摘要', note: '本地字符串处理，无外部调用' },
    { seq: 4, name: '模拟：写出成果引用', note: '成果为内联文本，不写档案' },
  ];
}

function mapSummary(row: Row): TaskSummary {
  const status = String(row.status) as TaskStatus;
  return {
    id: String(row.id),
    goal: String(row.goal),
    projectName: row.project_name === null ? null : String(row.project_name),
    projectRelDir: row.project_rel_dir === null ? null : String(row.project_rel_dir),
    status,
    mode: 'simulated',
    simulated: true,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    startedAt: row.started_at === null ? null : String(row.started_at),
    finishedAt: row.finished_at === null ? null : String(row.finished_at),
    stepCount: Number(row.step_count ?? 0),
    stepsDone: Number(row.steps_done ?? 0),
    checkpointCount: Number(row.checkpoint_count ?? 0),
    artifactCount: Number(row.artifact_count ?? 0),
    lastEventAt: row.last_event_at === null || row.last_event_at === undefined ? null : String(row.last_event_at),
    failureReason: row.failure_reason === null ? null : String(row.failure_reason),
    pauseReason: row.pause_reason === null ? null : String(row.pause_reason),
    resumeFromStep:
      row.resume_from_step === null || row.resume_from_step === undefined
        ? null
        : Number(row.resume_from_step),
  };
}

function mapStep(row: Row): TaskStep {
  return {
    id: String(row.id),
    seq: Number(row.seq),
    name: String(row.name),
    status: String(row.status) as StepStatus,
    simulated: true,
    startedAt: row.started_at === null ? null : String(row.started_at),
    finishedAt: row.finished_at === null ? null : String(row.finished_at),
    note: row.note === null ? null : String(row.note),
  };
}

function mapEvent(row: Row): TaskEvent {
  let detail: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.detail));
    if (parsed && typeof parsed === 'object') detail = parsed as Record<string, unknown>;
  } catch {
    detail = { unparsable: true };
  }
  return {
    seq: Number(row.seq),
    at: String(row.at),
    type: String(row.type) as TaskEventType,
    actor: String(row.actor) as TaskEvent['actor'],
    detail,
  };
}

function mapCheckpoint(row: Row): TaskCheckpoint {
  let state: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.state));
    if (parsed && typeof parsed === 'object') state = parsed as Record<string, unknown>;
  } catch {
    state = { unparsable: true };
  }
  return {
    id: String(row.id),
    at: String(row.at),
    stepSeq: row.step_seq === null ? null : Number(row.step_seq),
    state,
    resumable: Number(row.resumable) === 1,
  };
}

function mapArtifact(row: Row): TaskArtifact {
  return {
    id: String(row.id),
    kind: String(row.kind),
    label: String(row.label),
    contentRef: String(row.content_ref),
    createdAt: String(row.created_at),
  };
}
