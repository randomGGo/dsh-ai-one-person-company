import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CardSettingsService } from '../../src/main/cards/card-settings';
import { SCHEMA_VERSION, TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-C1-R1 定向补证：v2 → v3 迁移的**证据完整性**。
 *
 * 独立复核指出原用例只造了 task/artifact，没有向 positions / skills / agents /
 * agent_grants 插入样本，因此不能支撑"既有任务/组织/策略数据逐项保留"的说法。
 * 这里补齐：在合成 v2 库中先写入可逐字段比对的 task / org / **fixture grant** 样本，
 * 迁移后逐项核对；再用确定性触发器让版本更新失败，验证原子回滚。
 *
 * 边界：fixture grant 只写在本轮隔离合成库，用于证明迁移不破坏既有策略行；
 * **不创建也不修改任何生产 grant**（生产库本轮完全未打开）。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-c1r1-mig-${tag}-`));
  roots.push(root);
  return root;
}

function open(root: string): TaskStore {
  const store = new TaskStore({ dataRoot: root });
  store.open();
  stores.push(store);
  return store;
}

const PROJECTS = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta'];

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

afterEach(cleanup);

function downgradeToV2(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('DROP TABLE IF EXISTS project_card_settings;');
    db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
  } finally {
    db.close();
  }
}

function readAll(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  try {
    return {
      tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all() as Record<string, unknown>[],
      steps: db.prepare('SELECT * FROM task_steps ORDER BY task_id, seq').all() as Record<string, unknown>[],
      events: db.prepare('SELECT * FROM task_events ORDER BY task_id, seq').all() as Record<string, unknown>[],
      artifacts: db.prepare('SELECT * FROM task_artifacts ORDER BY id').all() as Record<string, unknown>[],
      positions: db.prepare('SELECT * FROM positions ORDER BY id').all() as Record<string, unknown>[],
      skills: db.prepare('SELECT * FROM skills ORDER BY id').all() as Record<string, unknown>[],
      agents: db.prepare('SELECT * FROM agents ORDER BY id').all() as Record<string, unknown>[],
      agentSkills: db.prepare('SELECT * FROM agent_skills ORDER BY agent_id, skill_id').all() as Record<
        string,
        unknown
      >[],
      grants: db.prepare('SELECT * FROM agent_grants ORDER BY id').all() as Record<string, unknown>[],
    };
  } finally {
    db.close();
  }
}

describe('C1-R1-1 v2 → v3 迁移逐项保留 task / org / fixture grant', () => {
  it('迁移后任务、组织配置与 fixture grant 逐字段不变，且卡片表可用', async () => {
    const root = makeRoot('keep');
    const store = open(root);
    const dbPath = store.databasePath;

    const task = store.create({ goal: '迁移前任务', projectName: 'Alpha' });
    store.claimNext();
    store.addArtifact(task.id, { kind: 'simulated-note', label: '迁移前成果', contentRef: '内联文本' });

    const db0 = new DatabaseSync(dbPath);
    const at = new Date().toISOString();
    db0.prepare(
      'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('c1r1-pos-1', '迁移测试岗位', '合成岗位', at, at);
    db0.prepare(
      'INSERT INTO skills (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('c1r1-skill-1', '迁移测试技能', '合成技能', at, at);
    db0.prepare(
      `INSERT INTO agents (id, name, description, project_name, position_id, manager_id, role_label, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, 'enabled', ?, ?)`,
    ).run('c1r1-agent-1', '迁移测试 Agent', '合成 Agent', 'Alpha', 'c1r1-pos-1', '纯配置', at, at);
    db0.prepare('INSERT INTO agent_skills (agent_id, skill_id, seq) VALUES (?, ?, 1)').run(
      'c1r1-agent-1',
      'c1r1-skill-1',
    );
    // fixture grant：仅证明迁移不改既有策略行（合成库，非生产）
    db0.prepare(
      `INSERT INTO agent_grants (id, agent_id, project_name, action, resource, effect, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'c1r1-fixture-grant',
      'c1r1-agent-1',
      'Alpha',
      'read',
      '02-项目档案/Alpha/00-项目入口.md',
      'allow',
      at,
      at,
    );
    db0.close();

    const before = readAll(dbPath);
    downgradeToV2(dbPath);

    store.close();
    stores = stores.filter((item) => item !== store);
    const reopened = open(root);
    try {
      expect(reopened.info().schemaVersion).toBe(SCHEMA_VERSION);
      expect(reopened.migrationBackupPath).toBeTruthy();
      expect(fs.existsSync(reopened.migrationBackupPath as string)).toBe(true);

      const after = readAll(reopened.databasePath);

      expect(after.tasks.map((r) => r.id)).toEqual(before.tasks.map((r) => r.id));
      expect(after.tasks[0].goal).toBe(before.tasks[0].goal);
      expect(after.tasks[0].project_name).toBe(before.tasks[0].project_name);
      expect(after.steps.length).toBe(before.steps.length);
      // M2-A 既有语义：重开后崩溃恢复会追加恢复事件，因此事件数量可变，但原有事件必须保留
      for (const ev of before.events) {
        expect(after.events.some((a) => a.task_id === ev.task_id && a.seq === ev.seq && a.type === ev.type)).toBe(true);
      }
      expect(after.events.length).toBeGreaterThanOrEqual(before.events.length);
      expect(after.artifacts.length).toBe(before.artifacts.length);
      expect(after.artifacts[0].label).toBe('迁移前成果');

      expect(after.positions).toEqual(before.positions);
      expect(after.skills).toEqual(before.skills);
      expect(after.agents).toEqual(before.agents);
      expect(after.agentSkills).toEqual(before.agentSkills);

      expect(after.grants).toEqual(before.grants);
      expect(after.grants).toHaveLength(1);
      expect(after.grants[0].effect).toBe('allow');

      const cards = new CardSettingsService(reopened.database, {
        knownProjects: async () => PROJECTS,
      });
      expect(cards.list()).toEqual([]);
      await cards.update({ projectName: 'Alpha', visible: true, displayTitle: 'T' });
      expect(cards.list().length).toBeGreaterThanOrEqual(PROJECTS.length);
    } finally {
      reopened.close();
      stores = stores.filter((item) => item !== reopened);
    }
  });

  it('固定 running 样本：重开后按既有语义转 needs_review（不误报为损坏）', async () => {
    const root = makeRoot('running');
    const store = open(root);
    const task = store.create({ goal: '迁移时运行中', projectName: null });
    store.claimNext();
    expect(store.get(task.id).status).toBe('running');
    downgradeToV2(store.databasePath);
    store.close();
    stores = stores.filter((item) => item !== store);

    const reopened = open(root);
    try {
      const after = reopened.get(task.id);
      expect(after.status).toBe('needs_review');
      expect(after.goal).toBe('迁移时运行中');
    } finally {
      reopened.close();
      stores = stores.filter((item) => item !== reopened);
    }
  });
});

describe('C1-R1-2 迁移失败必须原子回滚', () => {
  it('版本更新被确定性触发器拒绝时，v3 表不半提交、旧数据与版本保持', () => {
    const root = makeRoot('rollback');
    const store = open(root);
    const task = store.create({ goal: '回滚测试任务', projectName: null });
    const dbPath = store.databasePath;
    const before = readAll(dbPath);
    store.close();
    stores = stores.filter((item) => item !== store);

    downgradeToV2(dbPath);

    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TRIGGER c1r1_reject_version BEFORE UPDATE OF value ON meta WHEN NEW.key = 'schema_version' BEGIN SELECT RAISE(ABORT, 'synthetic C1-R1 migration failure'); END;",
    );
    db.close();

    const attempt = new TaskStore({ dataRoot: root });
    expect(() => attempt.open()).toThrow();
    attempt.close();

    const after = new DatabaseSync(dbPath);
    try {
      const version = String(
        (after.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value,
      );
      expect(version).toBe('2');
      const cardTable = after
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_card_settings'")
        .get() as { name?: string } | undefined;
      expect(cardTable).toBeUndefined();
    } finally {
      after.close();
    }

    const afterData = readAll(dbPath);
    expect(afterData.grants).toEqual(before.grants);
    expect(afterData.tasks.map((r) => r.id)).toEqual(before.tasks.map((r) => r.id));
    expect(afterData.tasks[0].goal).toBe('回滚测试任务');

    const repair = new DatabaseSync(dbPath);
    repair.exec('DROP TRIGGER c1r1_reject_version');
    repair.close();

    const retried = open(root);
    try {
      expect(retried.info().schemaVersion).toBe(SCHEMA_VERSION);
      expect(retried.get(task.id).goal).toBe('回滚测试任务');
    } finally {
      retried.close();
      stores = stores.filter((item) => item !== retried);
    }
  });
});
