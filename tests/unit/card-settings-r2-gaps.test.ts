import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CardSettingsService } from '../../src/main/cards/card-settings';
import { DEFAULT_VISIBLE_CARDS } from '../../src/shared/card-types';
import { SCHEMA_VERSION, TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-C1 补充单测：C1 三轮合同**未覆盖**的真实盲区。
 *
 * 这些缺口是在整理 C1 交付时实测发现的，属测试补强、**不改产品代码**：
 *
 * 1. `reset()` 此前**零覆盖**（服务方法无任何单测，仅 IPC 拒绝测试间接引用通道名）；
 * 2. `move('down')` 此前零覆盖（原测试只有 `move('Beta','up')`）；
 * 3. 首/尾边界移动的**幂等性**此前无断言；
 * 4. v1 → v3 的**两跳迁移**此前无测试 —— 源码有 `migrateForward(1)` 分支，
 *    但没有任何用例 seed `schema_version='1'`；原迁移用例只从 v2 降级。
 *
 * 边界：只用隔离合成库；fixture grant 仅写在合成库内，不触碰生产 grant / 生产库。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-c1gaps-${tag}-`));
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

function makeService(store: TaskStore, projects = PROJECTS): CardSettingsService {
  return new CardSettingsService(store.database, { knownProjects: async () => projects });
}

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

describe('C1-G1 move(down) 与首尾边界幂等', () => {
  it('下移一位：目标与相邻项交换位置', async () => {
    const store = open(makeRoot('move-down'));
    const service = makeService(store);
    await service.saveOrder(['Alpha', 'Beta', 'Theta'], {});

    const after = service.move('Alpha', 'down');
    expect(after.map((row) => row.projectName)).toEqual(['Beta', 'Alpha', 'Theta']);
    // sortIndex 必须与数组顺序一致
    expect(after.map((row) => row.sortIndex)).toEqual([0, 1, 2]);
  });

  it('末位再下移为幂等（顺序与 sortIndex 不变）', async () => {
    const store = open(makeRoot('move-down-bound'));
    const service = makeService(store);
    await service.saveOrder(['Alpha', 'Beta', 'Theta'], {});
    const before = service.list();

    const after = service.move('Theta', 'down');
    expect(after.map((row) => row.projectName)).toEqual(['Alpha', 'Beta', 'Theta']);
    expect(after.map((row) => row.sortIndex)).toEqual(before.map((row) => row.sortIndex));
  });

  it('首位在上移为幂等（顺序与 sortIndex 不变）', async () => {
    const store = open(makeRoot('move-up-bound'));
    const service = makeService(store);
    await service.saveOrder(['Alpha', 'Beta', 'Theta'], {});
    const before = service.list();

    const after = service.move('Alpha', 'up');
    expect(after.map((row) => row.projectName)).toEqual(['Alpha', 'Beta', 'Theta']);
    expect(after.map((row) => row.sortIndex)).toEqual(before.map((row) => row.sortIndex));
  });

  it('移动不新增、不删除任何记录', async () => {
    const store = open(makeRoot('move-count'));
    const service = makeService(store);
    await service.saveOrder(PROJECTS, { Beta: false });
    const before = service.list();
    const beforeHidden = before.filter((row) => !row.visible).map((row) => row.projectName);

    service.move('Alpha', 'down');
    const after = service.list();

    expect(after.length).toBe(before.length);
    expect(new Set(after.map((row) => row.projectName))).toEqual(
      new Set(before.map((row) => row.projectName)),
    );
    // 移动不改变可见性集合
    expect(after.filter((row) => !row.visible).map((row) => row.projectName)).toEqual(beforeHidden);
  });

  it('移动未知项目 / 非法方向被拒绝', async () => {
    const store = open(makeRoot('move-invalid'));
    const service = makeService(store);
    await service.saveOrder(['Alpha'], {});

    expect(() => service.move('NoSuch', 'down')).toThrow(/未找到卡片设置/);
    expect(() => service.move('Alpha', 'left' as unknown as 'up')).toThrow(/方向只能是/);
  });
});

describe('C1-G2 reset() 语义', () => {
  it('reset 后 list() 为空，且可重新建立设置', async () => {
    const store = open(makeRoot('reset'));
    const service = makeService(store);
    await service.saveOrder(['Alpha', 'Beta'], {});
    await service.update({ projectName: 'Alpha', visible: true, displayTitle: 'T', localNote: 'N' });
    expect(service.list().length).toBeGreaterThan(0);

    const cleared = service.reset();
    expect(cleared).toEqual([]);
    expect(service.list()).toEqual([]);

    // 清空后可以重新建立（默认布局再次落库）
    const again = await service.saveOrder(['Alpha'], {});
    expect(again.map((row) => row.projectName)).toEqual(['Alpha']);
  });

  it('reset 只清本机设置，不影响任务数据与组织/策略行', async () => {
    const store = open(makeRoot('reset-scope'));
    const service = makeService(store);

    // 造一些任务 + 组织 + fixture grant 数据
    const task = store.create({ goal: 'reset 不应影响的任务', projectName: 'Alpha' });
    const db0 = new DatabaseSync(store.databasePath);
    const at = new Date().toISOString();
    db0.prepare(
      'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('gaps-pos-1', '合成岗位', '合成', at, at);
    db0.prepare(
      `INSERT INTO agent_grants (id, agent_id, project_name, action, resource, effect, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('gaps-grant-1', 'gaps-agent', 'Alpha', 'read', '02-项目档案/Alpha/00-项目入口.md', 'allow', at, at);
    db0.close();

    await service.saveOrder(['Alpha', 'Beta'], {});
    service.reset();

    expect(store.get(task.id).goal).toBe('reset 不应影响的任务');

    const db = new DatabaseSync(store.databasePath);
    try {
      const pos = db.prepare('SELECT COUNT(*) AS c FROM positions').get() as { c: number };
      const grants = db.prepare('SELECT COUNT(*) AS c FROM agent_grants').get() as { c: number };
      const cards = db.prepare('SELECT COUNT(*) AS c FROM project_card_settings').get() as { c: number };
      expect(Number(pos.c)).toBe(1);
      expect(Number(grants.c)).toBe(1);
      expect(Number(cards.c)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('reset 幂等：空表再 reset 仍为空', async () => {
    const store = open(makeRoot('reset-idempotent'));
    const service = makeService(store);
    expect(service.reset()).toEqual([]);
    expect(service.reset()).toEqual([]);
  });
});

describe('C1-G3 v1 → v3 两跳受控迁移', () => {
  it('合成 v1 库直接升到 v3：补组织表 + 卡片表，任务数据保留，有备份', async () => {
    const root = makeRoot('v1-hop');
    const store = open(root);
    const dbPath = store.databasePath;

    // 先在当前代码下造任务数据
    const task = store.create({ goal: 'v1 库里的任务', projectName: 'Alpha' });
    store.addArtifact(task.id, { kind: 'simulated-note', label: 'v1 成果', contentRef: '内联文本' });

    // 降级成「v1 形态」：删掉 v2 才引入的组织表、策略表与卡片表，版本改回 1
    const db0 = new DatabaseSync(dbPath);
    db0.exec(`
      DROP TABLE IF EXISTS project_card_settings;
      DROP TABLE IF EXISTS agent_grants;
      DROP TABLE IF EXISTS agent_skills;
      DROP TABLE IF EXISTS agents;
      DROP TABLE IF EXISTS skills;
      DROP TABLE IF EXISTS positions;
    `);
    db0.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
    const tablesBefore = (db0.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
      name: string;
    }[]).map((row) => row.name);
    db0.close();

    expect(tablesBefore).not.toContain('project_card_settings');
    expect(tablesBefore).not.toContain('positions');

    store.close();
    stores = stores.filter((item) => item !== store);

    // 重开 → 触发 v1 → v3 两跳迁移
    const reopened = open(root);
    try {
      expect(reopened.info().schemaVersion).toBe(SCHEMA_VERSION);
      expect(reopened.migrationBackupPath).toBeTruthy();
      expect(fs.existsSync(reopened.migrationBackupPath as string)).toBe(true);

      // 任务数据保留
      const after = reopened.get(task.id);
      expect(after.goal).toBe('v1 库里的任务');
      expect(after.artifacts.length).toBe(1);
      expect(after.artifacts[0].label).toBe('v1 成果');

      // v1 缺的表补齐了（组织表 + 策略表 + 卡片表）
      const db = new DatabaseSync(reopened.databasePath);
      try {
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
          name: string;
        }[]).map((row) => row.name);
        expect(tables).toContain('positions');
        expect(tables).toContain('skills');
        expect(tables).toContain('agents');
        expect(tables).toContain('agent_skills');
        expect(tables).toContain('agent_grants');
        expect(tables).toContain('project_card_settings');
      } finally {
        db.close();
      }

      // 迁移后卡片服务可用
      const cards = makeService(reopened);
      expect(cards.list()).toEqual([]);
      await cards.update({ projectName: 'Alpha', visible: true, displayTitle: '来自 v1' });
      // 首次编辑同样建立完整默认布局（不折叠）
      expect(cards.list().filter((row) => row.visible).length).toBe(DEFAULT_VISIBLE_CARDS);
    } finally {
      reopened.close();
      stores = stores.filter((item) => item !== reopened);
    }
  });

  it('v1 库里 running 任务重开后按既有语义转 needs_review', async () => {
    const root = makeRoot('v1-running');
    const store = open(root);
    const task = store.create({ goal: 'v1 运行中', projectName: null });
    store.claimNext();
    expect(store.get(task.id).status).toBe('running');

    const db0 = new DatabaseSync(store.databasePath);
    db0.exec(`
      DROP TABLE IF EXISTS project_card_settings;
      DROP TABLE IF EXISTS agent_grants;
      DROP TABLE IF EXISTS agent_skills;
      DROP TABLE IF EXISTS agents;
      DROP TABLE IF EXISTS skills;
      DROP TABLE IF EXISTS positions;
    `);
    db0.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
    db0.close();

    store.close();
    stores = stores.filter((item) => item !== store);

    const reopened = open(root);
    try {
      expect(reopened.info().schemaVersion).toBe(SCHEMA_VERSION);
      expect(reopened.get(task.id).status).toBe('needs_review');
    } finally {
      reopened.close();
      stores = stores.filter((item) => item !== reopened);
    }
  });
});
