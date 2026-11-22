import type { DatabaseSync } from 'node:sqlite';

import { DEFAULT_VISIBLE_CARDS, type CardLink } from '../../shared/card-types';

/**
 * M2-C1 本机项目卡片显示设置（Owner-side，仅本机配置）。
 *
 * 合同边界：
 * - 只保存**本机显示**相关字段：顺序、是否在总览显示、本机显示标题、本机备注；
 * - **不**创建项目、不改正式项目名称 / Markdown / 状态摘录 / 来源路径；
 * - 纯文本字段，渲染层不做 HTML 解释；
 * - 隐藏只影响总览显示，不删除项目文档或纳管记录，可随时重新显示。
 *
 * 存储：既有本机配置数据库（与任务 / 组织 / 策略同一 SQLite 文件）的
 * `project_card_settings` 表，schema v3 新增，向后兼容（只新增表）。
 *
 * 未保存设置时返回空列表 —— 渲染层据此保留现有 `projects.slice(0, 6)` 默认行为。
 */

export const CARD_LIMITS = {
  maxProjectName: 120,
  maxDisplayTitle: 80,
  maxLocalNote: 500,
  maxCards: 200,
} as const;

export interface CardSettings {
  projectName: string;
  sortIndex: number;
  visible: boolean;
  /** 本机显示标题；null 表示沿用正式项目名称 */
  displayTitle: string | null;
  /** 本机备注；null 表示无 */
  localNote: string | null;
  updatedAt: string;
}

export interface CardSettingsInput {
  projectName: string;
  visible: boolean;
  displayTitle?: string | null;
  localNote?: string | null;
}

/**
 * M2-C3 无向引用对：写入前归一化，保证 A-B 与 B-A 是同一条。
 *
 * 只用**正式项目名称**；`displayTitle` 永远不参与身份判定。
 */
function normalizePair(a: string, b: string): { projectName: string; relatedName: string } {
  // 用码点序比较，保证同一对在任何插入顺序下都落到同一行
  return a < b ? { projectName: a, relatedName: b } : { projectName: b, relatedName: a };
}

export class CardSettingsError extends Error {
  readonly code: 'invalid-input' | 'not-found' | 'conflict' | 'write-failed' | 'store-unavailable';

  constructor(code: CardSettingsError['code'], message: string) {
    super(message);
    this.name = 'CardSettingsError';
    this.code = code;
  }
}

interface Row {
  [key: string]: unknown;
}

function nowIso(): string {
  return new Date().toISOString();
}

function requireText(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CardSettingsError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new CardSettingsError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return trimmed;
}

/** 可选的纯文本字段：undefined → 保持不动；null / 空串 → 清除；其他必须是字符串 */
function optionalText(value: unknown, max: number, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new CardSettingsError('invalid-input', `参数 ${field} 必须是字符串或 null`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) {
    throw new CardSettingsError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return trimmed;
}

function mapRow(row: Row): CardSettings {
  return {
    projectName: String(row.project_name),
    sortIndex: Number(row.sort_index),
    visible: Number(row.visible) === 1,
    displayTitle: row.display_title === null ? null : String(row.display_title),
    localNote: row.local_note === null ? null : String(row.local_note),
    updatedAt: String(row.updated_at),
  };
}

export class CardSettingsService {
  private readonly db: DatabaseSync;
  /** 仅用于确认项目确实已纳管；由调用方注入（只读档案索引，不扩大读取范围） */
  private readonly knownProjects: () => Promise<string[]>;

  constructor(db: DatabaseSync, options: { knownProjects: () => Promise<string[]> }) {
    this.db = db;
    this.knownProjects = options.knownProjects;
  }

  /** 已保存的设置，按 sortIndex 升序；未保存时返回空数组 */
  list(): CardSettings[] {
    const rows = this.db
      .prepare('SELECT * FROM project_card_settings ORDER BY sort_index ASC')
      .all() as Row[];
    return rows.map(mapRow);
  }

  /**
   * 整体保存布局：`order` 给出**完整**显示顺序（含隐藏项）。
   *
   * 设计选择：一次提交整份布局，避免「逐项更新」产生中间态或部分失败。
   * 原子性：整份写入在一个事务内；失败整体回滚，旧设置保持不变。
   */
  async saveOrder(order: string[], visible: Record<string, boolean>): Promise<CardSettings[]> {
    const known = await this.knownProjects();
    const seen = new Set<string>();

    const names: string[] = [];
    for (const raw of order) {
      const name = requireText(raw, CARD_LIMITS.maxProjectName, 'projectName');
      if (seen.has(name)) {
        throw new CardSettingsError('invalid-input', `显示顺序中存在重复项目：${name}`);
      }
      if (!known.includes(name)) {
        // 只允许已纳管项目；不创建新项目、不扩展读取范围
        throw new CardSettingsError('not-found', `未纳管的项目：${name}`);
      }
      seen.add(name);
      names.push(name);
    }
    if (names.length > CARD_LIMITS.maxCards) {
      throw new CardSettingsError('invalid-input', '卡片数量超出限制');
    }

    const at = nowIso();
    this.tx(() => {
      for (let index = 0; index < names.length; index += 1) {
        const name = names[index];
        const isVisible = visible[name] !== false;
        this.db
          .prepare(
            `INSERT INTO project_card_settings (project_name, sort_index, visible, display_title, local_note, updated_at)
             VALUES (?, ?, ?, NULL, NULL, ?)
             ON CONFLICT(project_name) DO UPDATE SET
               sort_index = excluded.sort_index,
               visible = excluded.visible,
               updated_at = excluded.updated_at`,
          )
          .run(name, index, isVisible ? 1 : 0, at);
      }
      // 不在新顺序中的项目：保留其本机标题/备注，但标记为隐藏（不删除记录）
      const keep = this.db
        .prepare('SELECT project_name FROM project_card_settings')
        .all() as Row[];
      for (const row of keep) {
        const name = String(row.project_name);
        if (seen.has(name)) continue;
        this.db
          .prepare('UPDATE project_card_settings SET visible = 0, updated_at = ? WHERE project_name = ?')
          .run(at, name);
      }
    });

    return this.list();
  }

  /** 修改单张卡片的本机标题 / 备注 / 可见性（不改正式项目名称与来源） */
  async update(input: CardSettingsInput): Promise<CardSettings> {
    const projectName = requireText(input?.projectName, CARD_LIMITS.maxProjectName, 'projectName');
    const known = await this.knownProjects();
    if (!known.includes(projectName)) {
      throw new CardSettingsError('not-found', `未纳管的项目：${projectName}`);
    }
    if (typeof input.visible !== 'boolean') {
      throw new CardSettingsError('invalid-input', '参数 visible 必须是布尔值');
    }
    const displayTitle = optionalText(input.displayTitle, CARD_LIMITS.maxDisplayTitle, 'displayTitle');
    const localNote = optionalText(input.localNote, CARD_LIMITS.maxLocalNote, 'localNote');

    const existing = this.db
      .prepare('SELECT * FROM project_card_settings WHERE project_name = ?')
      .get(projectName) as Row | undefined;
    const hasAnyRow = Boolean(
      this.db.prepare('SELECT 1 AS x FROM project_card_settings LIMIT 1').get() as Row | undefined,
    );

    const at = nowIso();
    this.tx(() => {
      // M2-C1-R1：**首次**形成显式布局时，先把默认布局（已纳管项目前
      // DEFAULT_VISIBLE_CARDS 个）整体落库，再应用本次变更。
      //
      // 这样"编辑一张默认卡"不会把其余默认卡折叠掉 —— 原缺陷的根因正是
      // 首次 update 只插入一行，导致其它默认卡失去显式记录。
      if (!hasAnyRow) {
        for (let index = 0; index < known.length; index += 1) {
          this.db
            .prepare(
              `INSERT INTO project_card_settings (project_name, sort_index, visible, display_title, local_note, updated_at)
               VALUES (?, ?, ?, NULL, NULL, ?)
               ON CONFLICT(project_name) DO NOTHING`,
            )
            .run(known[index], index, index < DEFAULT_VISIBLE_CARDS ? 1 : 0, at);
        }
      }

      const row = this.db
        .prepare('SELECT * FROM project_card_settings WHERE project_name = ?')
        .get(projectName) as Row | undefined;

      if (!row) {
        // 目标项目不在默认前 N 个里（例如第 7/8 项）：排到末尾
        const max = Number(
          (
            this.db
              .prepare('SELECT COALESCE(MAX(sort_index), -1) AS m FROM project_card_settings')
              .get() as Row
          ).m,
        );
        this.db
          .prepare(
            `INSERT INTO project_card_settings (project_name, sort_index, visible, display_title, local_note, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            projectName,
            max + 1,
            input.visible ? 1 : 0,
            displayTitle === undefined ? null : displayTitle,
            localNote === undefined ? null : localNote,
            at,
          );
        return;
      }

      // 只在给出对应参数时才改写，避免误清除
      const nextTitle = displayTitle === undefined ? (existing?.display_title as string | null) ?? null : displayTitle;
      const nextNote = localNote === undefined ? (existing?.local_note as string | null) ?? null : localNote;
      this.db
        .prepare(
          `UPDATE project_card_settings
              SET visible = ?, display_title = ?, local_note = ?, updated_at = ?
            WHERE project_name = ?`,
        )
        .run(input.visible ? 1 : 0, nextTitle, nextNote, at, projectName);
    });

    const row = this.db
      .prepare('SELECT * FROM project_card_settings WHERE project_name = ?')
      .get(projectName) as Row;
    return mapRow(row);
  }
  /** 上移 / 下移：只重排现有记录，不新增、不删除 */
  move(projectName: string, direction: 'up' | 'down'): CardSettings[] {
    const name = requireText(projectName, CARD_LIMITS.maxProjectName, 'projectName');
    if (direction !== 'up' && direction !== 'down') {
      throw new CardSettingsError('invalid-input', '方向只能是 up 或 down');
    }
    const rows = this.list();
    const index = rows.findIndex((row) => row.projectName === name);
    if (index < 0) {
      throw new CardSettingsError('not-found', `未找到卡片设置：${name}`);
    }
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= rows.length) {
      return rows; // 已在边界，幂等返回
    }

    const order = rows.map((row) => row.projectName);
    const [moved] = order.splice(index, 1);
    order.splice(target, 0, moved);

    const at = nowIso();
    this.tx(() => {
      for (let i = 0; i < order.length; i += 1) {
        this.db
          .prepare('UPDATE project_card_settings SET sort_index = ?, updated_at = ? WHERE project_name = ?')
          .run(i, at, order[i]);
      }
    });
    return this.list();
  }

  /** 清除全部本机显示设置（用于"恢复默认卡片显示"；不触碰任何档案数据） */
  reset(): CardSettings[] {
    this.tx(() => {
      this.db.prepare('DELETE FROM project_card_settings').run();
    });
    return this.list();
  }

  // ---------------------------------------------- M2-C3 本机相关项目引用（无向）

  /**
   * 列出全部引用对（已归一化存储）。
   *
   * 返回**原始对**，不按当前索引过滤 —— 孤儿引用必须保留并让渲染层显示为
   * 「当前索引中不可用」，绝不静默丢弃。
   */
  listLinks(): CardLink[] {
    const rows = this.db
      .prepare('SELECT * FROM project_card_links ORDER BY project_name ASC, related_name ASC')
      .all() as Row[];
    return rows.map((row) => ({
      projectName: String(row.project_name),
      relatedName: String(row.related_name),
      updatedAt: String(row.updated_at),
    }));
  }

  /**
   * 新增一条无向引用。
   *
   * 拒绝：自引用（`invalid-input`）、目标不在当前索引（`not-found`）、
   * 已存在同一对（`conflict`，无论哪端先写）。
   * 原子性：单事务；失败不改动任何既有引用。
   */
  async addLink(input: { projectName: unknown; relatedName: unknown }): Promise<CardLink> {
    const projectName = requireText(input?.projectName, CARD_LIMITS.maxProjectName, 'projectName');
    const relatedName = requireText(input?.relatedName, CARD_LIMITS.maxProjectName, 'relatedName');

    if (projectName === relatedName) {
      throw new CardSettingsError('invalid-input', '不能把项目关联到自身');
    }

    // 只有**新增**才校验 knownProjects；删除孤儿引用不受此限
    const known = await this.knownProjects();
    if (!known.includes(projectName)) {
      throw new CardSettingsError('not-found', `未纳管的项目：${projectName}`);
    }
    if (!known.includes(relatedName)) {
      throw new CardSettingsError('not-found', `未纳管的项目：${relatedName}`);
    }

    const pair = normalizePair(projectName, relatedName);
    const at = nowIso();
    return this.tx(() => {
      const existing = this.db
        .prepare('SELECT 1 AS x FROM project_card_links WHERE project_name = ? AND related_name = ?')
        .get(pair.projectName, pair.relatedName) as Row | undefined;
      if (existing) {
        throw new CardSettingsError('conflict', `该相关项目引用已存在：${projectName} ↔ ${relatedName}`);
      }

      this.db
        .prepare(
          'INSERT INTO project_card_links (project_name, related_name, updated_at) VALUES (?, ?, ?)',
        )
        .run(pair.projectName, pair.relatedName, at);

      return { projectName: pair.projectName, relatedName: pair.relatedName, updatedAt: at };
    });
  }

  /**
   * 删除一条无向引用（任一端顺序均可）。
   *
   * 孤儿引用**允许删除**：此处不调用 `knownProjects`，避免目标移出索引后无法清理。
   * 不存在的对视为幂等成功（返回被删除的对，不抛错）—— 但**不会**谎报「新增成功」。
   */
  removeLink(input: { projectName: unknown; relatedName: unknown }): { removed: CardLink | null } {
    const projectName = requireText(input?.projectName, CARD_LIMITS.maxProjectName, 'projectName');
    const relatedName = requireText(input?.relatedName, CARD_LIMITS.maxProjectName, 'relatedName');
    if (projectName === relatedName) {
      throw new CardSettingsError('invalid-input', '不能把项目关联到自身');
    }

    const pair = normalizePair(projectName, relatedName);
    return this.tx(() => {
      const row = this.db
        .prepare(
          'SELECT * FROM project_card_links WHERE project_name = ? AND related_name = ?',
        )
        .get(pair.projectName, pair.relatedName) as Row | undefined;
      if (!row) return { removed: null };

      this.db
        .prepare('DELETE FROM project_card_links WHERE project_name = ? AND related_name = ?')
        .run(pair.projectName, pair.relatedName);
      return {
        removed: {
          projectName: String(row.project_name),
          relatedName: String(row.related_name),
          updatedAt: String(row.updated_at),
        },
      };
    });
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
      if (error instanceof CardSettingsError) throw error;
      throw new CardSettingsError(
        'write-failed',
        `保存卡片设置失败（已回滚）：${(error as Error).message}`,
      );
    }
  }
}
