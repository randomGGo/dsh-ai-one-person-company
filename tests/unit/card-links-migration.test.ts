import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CardSettingsService } from '../../src/main/cards/card-settings';
import { SCHEMA_VERSION, TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-C3 定向单测：schema **v3 → v4** 迁移与兼容性。
 *
 * 覆盖合同要点：
 * - v3 → v4 只新增相关项目引用表，既有 task / org / grant / **C1 卡片设置**行逐项不变；
 * - 迁移前备份落盘，`migrationBackupPath` 可查；
 * - 迁移失败（版本写入被拒）整体回滚：引用表不存在、版本仍为 3、旧数据不变；
 * - schema 999（不支持的版本）在**任何持久写入之前**被拒绝；
 * - 全新库直接建到 v4，且 v1/v2 也能一路前移到 v4。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-c3-mig-${tag}-`));
  roots.push(root);
  return root;
}

function open(root: string): TaskStore {
  const store = new TaskStore({ dataRoot: root });
  store.open();
  stores.push(store);
  return store;
}

const PROJECTS = ['Alpha', 'Beta', 'Gamma', 'Delta'];

function cleanup(): void {
  for (const store of stores) {
    if (store.isOpen) store.close();
  }
  stores = [];
  for (const root of roots) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  roots = [];
}

beforeEach(() => {
  roots = [];
  stores = [];
});

afterEach(() => {
  // 负例会冻结系统时间以精确预测备份文件名；必须在每个用例后恢复真实时钟
  vi.useRealTimers();
  cleanup();
});

function setVersion(dbPath: string, version: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(version);
  } finally {
    db.close();
  }
}

/** 把当前库降级成 v3：删掉 v4 才有的引用表，并把版本写回 3 */
function downgradeToV3(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('DROP TABLE IF EXISTS project_card_links;');
    db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run();
  } finally {
    db.close();
  }
}

function tableExists(dbPath: string, name: string): boolean {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(name) as { name?: string } | undefined;
    return Boolean(row?.name);
  } finally {
    db.close();
  }
}

function readCore(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  try {
    return {
      tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all() as Record<string, unknown>[],
      positions: db.prepare('SELECT * FROM positions ORDER BY id').all() as Record<string, unknown>[],
      skills: db.prepare('SELECT * FROM skills ORDER BY id').all() as Record<string, unknown>[],
      agents: db.prepare('SELECT * FROM agents ORDER BY id').all() as Record<string, unknown>[],
      grants: db.prepare('SELECT * FROM agent_grants ORDER BY id').all() as Record<string, unknown>[],
      cards: db
        .prepare('SELECT * FROM project_card_settings ORDER BY project_name')
        .all() as Record<string, unknown>[],
    };
  } finally {
    db.close();
  }
}

describe('C3-M1 v3 → v4 迁移：只新增引用表，保留 task/org/grant/C1', () => {
  it('迁移后既有任务、组织、fixture grant 与 C1 卡片设置逐项不变，引用表可用', async () => {
    const root = makeRoot('keep');
    const store = open(root);
    const dbPath = store.databasePath;

    // 既有任务
    const task = store.create({ goal: '迁移前任务', projectName: 'Alpha' });
    store.claimNext();
    store.addArtifact(task.id, { kind: 'simulated-note', label: '迁移前成果', contentRef: '内联文本' });

    const db0 = new DatabaseSync(dbPath);
    const at = new Date().toISOString();
    db0.prepare(
      'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('c3-pos-1', '迁移测试岗位', '合成岗位', at, at);
    db0.prepare(
      'INSERT INTO skills (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('c3-skill-1', '迁移测试技能', '合成技能', at, at);
    db0.prepare(
      `INSERT INTO agents (id, name, description, project_name, position_id, manager_id, role_label, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, 'enabled', ?, ?)`,
    ).run('c3-agent-1', '迁移测试 Agent', '合成 Agent', 'Alpha', 'c3-pos-1', '纯配置', at, at);
    // fixture grant：只证明迁移不改既有策略行（隔离合成库，非生产）
    db0.prepare(
      `INSERT INTO agent_grants (id, agent_id, project_name, action, resource, effect, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('c3-fixture-grant', 'c3-agent-1', 'Alpha', 'read', '02-项目档案/Alpha/00-项目入口.md', 'allow', at, at);
    // C1 既有卡片设置行（v3 已有表）
    db0.prepare(
      `INSERT INTO project_card_settings (project_name, sort_index, visible, display_title, local_note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('Alpha', 0, 1, '甲项目（本机名）', 'C1 备注', at);
    db0.close();

    const before = readCore(dbPath);
    expect(before.cards).toHaveLength(1);
    expect(before.grants).toHaveLength(1);

    downgradeToV3(dbPath);
    expect(tableExists(dbPath, 'project_card_links')).toBe(false);

    store.close();
    stores = stores.filter((item) => item !== store);

    const reopened = open(root);
    try {
      expect(reopened.info().schemaVersion).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe(4);
      // 备份必须落盘且可查
      expect(reopened.migrationBackupPath).toBeTruthy();
      expect(fs.existsSync(reopened.migrationBackupPath as string)).toBe(true);
      expect(tableExists(reopened.databasePath, 'project_card_links')).toBe(true);

      const after = readCore(reopened.databasePath);
      expect(after.tasks.map((r) => r.id)).toEqual(before.tasks.map((r) => r.id));
      expect(after.tasks[0].goal).toBe(before.tasks[0].goal);
      expect(after.positions).toEqual(before.positions);
      expect(after.skills).toEqual(before.skills);
      expect(after.agents).toEqual(before.agents);
      expect(after.grants).toEqual(before.grants);
      // C1 行逐项不变（含 displayTitle 未被迁移触碰）
      expect(after.cards).toEqual(before.cards);
      expect(after.cards[0].display_title).toBe('甲项目（本机名）');

      // 引用表可用：C1 displayTitle 不参与身份，引用仍以正式名为键
      const cards = new CardSettingsService(reopened.database, {
        knownProjects: async () => PROJECTS,
      });
      expect(cards.listLinks()).toEqual([]);
      await cards.addLink({ projectName: 'Alpha', relatedName: 'Beta' });
      expect(cards.listLinks()).toHaveLength(1);
      // 迁移后 C1 reset 仍不删引用
      cards.reset();
      expect(cards.listLinks()).toHaveLength(1);
    } finally {
      reopened.close();
      stores = stores.filter((item) => item !== reopened);
    }
  });
});

describe('C3-M2 迁移失败原子回滚', () => {
  it('版本更新触发器拒绝时：引用表不半提交、版本仍为 3、旧数据不变', () => {
    const root = makeRoot('rollback');
    const store = open(root);
    const task = store.create({ goal: '回滚测试任务', projectName: null });
    const dbPath = store.databasePath;
    const before = readCore(dbPath);
    store.close();
    stores = stores.filter((item) => item !== store);

    downgradeToV3(dbPath);
    expect(tableExists(dbPath, 'project_card_links')).toBe(false);

    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TRIGGER c3_reject_version BEFORE UPDATE OF value ON meta WHEN NEW.key = 'schema_version' BEGIN SELECT RAISE(ABORT, 'synthetic C3 migration failure'); END;",
    );
    db.close();

    const attempt = new TaskStore({ dataRoot: root });
    expect(() => attempt.open()).toThrow();
    attempt.close();

    // 版本仍为 3，引用表未创建（事务整体回滚）
    const after = new DatabaseSync(dbPath);
    try {
      const version = String(
        (after.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value,
      );
      expect(version).toBe('3');
    } finally {
      after.close();
    }
    expect(tableExists(dbPath, 'project_card_links')).toBe(false);

    const afterData = readCore(dbPath);
    expect(afterData.tasks.map((r) => r.id)).toEqual(before.tasks.map((r) => r.id));
    expect(afterData.tasks[0].goal).toBe('回滚测试任务');
    expect(afterData.grants).toEqual(before.grants);
    expect(afterData.cards).toEqual(before.cards);

    // 修复后重试可成功迁移
    const repair = new DatabaseSync(dbPath);
    repair.exec('DROP TRIGGER c3_reject_version');
    repair.close();

    const retried = open(root);
    try {
      expect(retried.info().schemaVersion).toBe(SCHEMA_VERSION);
      expect(tableExists(retried.databasePath, 'project_card_links')).toBe(true);
      expect(retried.get(task.id).goal).toBe('回滚测试任务');
    } finally {
      retried.close();
      stores = stores.filter((item) => item !== retried);
    }
  });
});

describe('C3-M3 不支持版本与全新/旧版初始化', () => {
  it('schema 999 在持久写入前被拒绝，库文件与版本保持不变', () => {
    const root = makeRoot('v999');
    const store = open(root);
    const dbPath = store.databasePath;
    store.close();
    stores = stores.filter((item) => item !== store);

    setVersion(dbPath, '999');
    const beforeBytes = fs.readFileSync(dbPath);

    const attempt = new TaskStore({ dataRoot: root });
    expect(() => attempt.open()).toThrow(/不兼容/);
    attempt.close();

    expect(fs.readFileSync(dbPath)).toEqual(beforeBytes);
    const db = new DatabaseSync(dbPath);
    try {
      const version = String(
        (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value,
      );
      expect(version).toBe('999');
    } finally {
      db.close();
    }
  });

  it('全新库直接建到 v4，引用表存在且为空', () => {
    const root = makeRoot('fresh');
    const store = open(root);
    expect(store.info().schemaVersion).toBe(4);
    expect(tableExists(store.databasePath, 'project_card_links')).toBe(true);
    const cards = new CardSettingsService(store.database, { knownProjects: async () => PROJECTS });
    expect(cards.listLinks()).toEqual([]);
  });

  it('v2 库一路前移到 v4（补齐 C1 与引用表），既有数据保留', async () => {
    const root = makeRoot('v2');
    const store = open(root);
    const task = store.create({ goal: 'v2 任务', projectName: 'Alpha' });
    const dbPath = store.databasePath;
    const before = readCore(dbPath);
    store.close();
    stores = stores.filter((item) => item !== store);

    const db = new DatabaseSync(dbPath);
    db.exec('DROP TABLE IF EXISTS project_card_settings;');
    db.exec('DROP TABLE IF EXISTS project_card_links;');
    db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
    db.close();
    expect(tableExists(dbPath, 'project_card_settings')).toBe(false);

    const reopened = open(root);
    try {
      expect(reopened.info().schemaVersion).toBe(4);
      expect(tableExists(reopened.databasePath, 'project_card_settings')).toBe(true);
      expect(tableExists(reopened.databasePath, 'project_card_links')).toBe(true);
      expect(reopened.get(task.id).goal).toBe('v2 任务');
      expect(readCore(reopened.databasePath).grants).toEqual(before.grants);

      const cards = new CardSettingsService(reopened.database, {
        knownProjects: async () => PROJECTS,
      });
      await cards.addLink({ projectName: 'Alpha', relatedName: 'Beta' });
      expect(cards.listLinks()).toHaveLength(1);
    } finally {
      reopened.close();
      stores = stores.filter((item) => item !== reopened);
    }
  });
});

describe('C3-M4 v3 → v4 迁移前备份失败的负例', () => {
  /**
   * 确定性构造 `VACUUM INTO` 备份失败。
   *
   * 备份路径是 `tasks.v3-backup-<ISO 时间戳>.sqlite3`，含时间戳故不可直接预测。
   * 这里冻结系统时间 → 精确算出该路径 → **预先放一个非空普通文件占位**。
   * SQLite 的 `VACUUM INTO` 要求目标不存在，占位文件会让它失败（实测错误为
   * “file is not a database”），失败点落在 `migrateForward()` 的备份步骤，
   * 早于 `BEGIN IMMEDIATE` 与任何 DDL。
   *
   * 全程只用合成临时库；不碰 ACL、不读生产/真实数据。
   */
  it('备份失败即中止迁移：版本仍为 3、引用表未创建、task/org/grant/C1 行不变', () => {
    const root = makeRoot('backup-fail');
    const store = open(root);
    const dbPath = store.databasePath;

    // 既有数据：任务 + 组织 + fixture grant + C1 卡片设置
    const task = store.create({ goal: '备份失败前的任务', projectName: 'Alpha' });
    const at = new Date().toISOString();
    const db0 = new DatabaseSync(dbPath);
    db0.prepare(
      'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('c3bf-pos-1', '备份负例岗位', '合成岗位', at, at);
    db0.prepare(
      'INSERT INTO skills (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('c3bf-skill-1', '备份负例技能', '合成技能', at, at);
    db0.prepare(
      `INSERT INTO agents (id, name, description, project_name, position_id, manager_id, role_label, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, 'enabled', ?, ?)`,
    ).run('c3bf-agent-1', '备份负例 Agent', '合成 Agent', 'Alpha', 'c3bf-pos-1', '纯配置', at, at);
    db0.prepare(
      `INSERT INTO agent_grants (id, agent_id, project_name, action, resource, effect, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('c3bf-grant-1', 'c3bf-agent-1', 'Alpha', 'read', '02-项目档案/Alpha/00-项目入口.md', 'allow', at, at);
    db0.prepare(
      `INSERT INTO project_card_settings (project_name, sort_index, visible, display_title, local_note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('Alpha', 0, 1, '甲项目（本机名）', 'C1 备注', at);
    db0.close();

    const before = readCore(dbPath);
    store.close();
    stores = stores.filter((item) => item !== store);

    downgradeToV3(dbPath);
    expect(tableExists(dbPath, 'project_card_links')).toBe(false);

    // 冻结时钟 → 预置与备份路径同名的非空文件，使 VACUUM INTO 必然失败
    const frozen = new Date('2026-10-30T05:25:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(frozen);
    const stamp = frozen.toISOString().replace(/[:.]/g, '-');
    const blockedBackupPath = path.join(root, `tasks.v3-backup-${stamp}.sqlite3`);
    fs.writeFileSync(blockedBackupPath, 'PRE-EXISTING-NON-DB-CONTENT');

    const attempt = new TaskStore({ dataRoot: root });
    // 必须因**备份**失败而中止（不是版本拒绝、不是 DDL 失败）
    expect(() => attempt.open()).toThrow(/迁移前备份失败/);
    attempt.close();

    // 迁移未发生：版本仍为 3
    const afterDb = new DatabaseSync(dbPath);
    try {
      const version = String(
        (afterDb.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string })
          .value,
      );
      expect(version).toBe('3');
    } finally {
      afterDb.close();
    }

    // 引用表**未被部分创建**（失败发生在事务之前，库未改动）
    expect(tableExists(dbPath, 'project_card_links')).toBe(false);

    // 既有 task / org / grant / C1 行逐项不变
    const after = readCore(dbPath);
    expect(after.tasks.map((r) => r.id)).toEqual(before.tasks.map((r) => r.id));
    expect(after.tasks[0].goal).toBe('备份失败前的任务');
    expect(after.positions).toEqual(before.positions);
    expect(after.skills).toEqual(before.skills);
    expect(after.agents).toEqual(before.agents);
    expect(after.grants).toEqual(before.grants);
    expect(after.cards).toEqual(before.cards);
    expect(after.cards[0].display_title).toBe('甲项目（本机名）');

    // 占位文件仍在（迁移没有把它当备份使用），恢复时钟后可正常重试
    expect(fs.existsSync(blockedBackupPath)).toBe(true);
    vi.useRealTimers();
    fs.rmSync(blockedBackupPath, { force: true });

    const retried = open(root);
    try {
      expect(retried.info().schemaVersion).toBe(SCHEMA_VERSION);
      expect(tableExists(retried.databasePath, 'project_card_links')).toBe(true);
      expect(retried.get(task.id).goal).toBe('备份失败前的任务');
    } finally {
      retried.close();
      stores = stores.filter((item) => item !== retried);
    }
  });
});
