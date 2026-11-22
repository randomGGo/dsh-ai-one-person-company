import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OrgConfigService, seedSampleTemplates } from '../../src/main/org/org-service';
import { SCHEMA_VERSION, TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-B1 R2：旧 schema v2 库的模板删除状态兼容。
 *
 * 背景：B1 初版允许用户删除示例模板；但那时没有播种标记。R1 引入标记后，
 * 把「无标记」当成首次初始化，于是旧 v2 用户删空的模板在升级后被补播 3/3。
 *
 * 现在只有「本次 open() 真的新建了库」才播种；既有库只补标记。
 * 本文件用合成旧 v2 库覆盖：空表、部分删除、保留用户自建、带 R1 marker 已删空。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-b1r2-${tag}-`));
  roots.push(root);
  return root;
}

function open(root: string): TaskStore {
  const store = new TaskStore({ dataRoot: root });
  store.open();
  stores.push(store);
  return store;
}

function service(store: TaskStore): OrgConfigService {
  return new OrgConfigService(store.database, { knownProjects: async () => ['ProjectA'] });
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

/**
 * 构造一个「旧版 B1 v2、没有 R1 播种标记」的合成库。
 *
 * 做法：先用当前代码建库（v2 结构齐全），再把 schema_version 固定为 2，
 * 删掉 R1 marker，并按用例需要写入岗位/技能，模拟旧版留下的状态。
 */
function makeLegacyV2(
  root: string,
  setup: { positions?: number; skills?: number; userPosition?: boolean; keepMarker?: boolean } = {},
): string {
  const store = new TaskStore({ dataRoot: root });
  store.open();
  const dbPath = store.databasePath;
  store.close();

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION));
    if (!setup.keepMarker) {
      db.prepare("DELETE FROM meta WHERE key = 'org_sample_templates_seeded'").run();
    }
    // 清空并重写内容，模拟旧版具体状态
    db.exec('DELETE FROM agents; DELETE FROM agent_skills; DELETE FROM positions; DELETE FROM skills;');

    const at = new Date().toISOString();
    const posCount = setup.positions ?? 0;
    for (let i = 0; i < posCount; i += 1) {
      db.prepare(
        'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(`legacy-pos-${i}`, `示例·旧模板${i}`, '旧版示例', at, at);
    }
    if (setup.userPosition) {
      db.prepare(
        'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
      ).run('user-pos-1', '用户自建岗位', '用户创建', at, at);
    }
    const skillCount = setup.skills ?? 0;
    for (let i = 0; i < skillCount; i += 1) {
      db.prepare(
        'INSERT INTO skills (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(`legacy-skill-${i}`, `示例·旧技能${i}`, '旧版示例', at, at);
    }

    const marker = db
      .prepare("SELECT value FROM meta WHERE key = 'org_sample_templates_seeded'")
      .get() as { value: string } | undefined;
    // 返回标记状态供断言
    return marker ? String(marker.value) : '';
  } finally {
    db.close();
  }
}

function markerValue(store: TaskStore): string | null {
  const db = new DatabaseSync(store.databasePath);
  try {
    const row = db
      .prepare("SELECT value FROM meta WHERE key = 'org_sample_templates_seeded'")
      .get() as { value: string } | undefined;
    return row ? String(row.value) : null;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  roots = [];
  stores = [];
});

afterEach(cleanup);

describe('B1-R2 旧 v2 库：删除状态必须保持', () => {
  it('旧 v2 空表且无 marker：升级后不得补播（原缺陷：补 3/3）', () => {
    const root = makeRoot('legacy-empty');
    const markerBefore = makeLegacyV2(root, { positions: 0, skills: 0 });
    expect(markerBefore).toBe('');

    const store = open(root);
    // 既有库，不是新建库
    expect(store.isFreshDatabase).toBe(false);

    const seeded = seedSampleTemplates(store.database, {
      freshDatabase: store.isFreshDatabase,
    });
    expect(seeded.positions).toBe(0);
    expect(seeded.skills).toBe(0);

    const org = service(store);
    expect(org.listPositions()).toHaveLength(0);
    expect(org.listSkills()).toHaveLength(0);
    // 但标记已补上，避免下次再尝试
    expect(markerValue(store)).toBe('1');
  });

  it('旧 v2 部分删除：保留剩余条目，不补回被删的', () => {
    const root = makeRoot('legacy-partial');
    makeLegacyV2(root, { positions: 1, skills: 2 });

    const store = open(root);
    const seeded = seedSampleTemplates(store.database, { freshDatabase: store.isFreshDatabase });
    expect(seeded.positions).toBe(0);
    expect(seeded.skills).toBe(0);

    const org = service(store);
    expect(org.listPositions()).toHaveLength(1);
    expect(org.listSkills()).toHaveLength(2);
    expect(org.listPositions()[0].name).toBe('示例·旧模板0');
  });

  it('旧 v2 保留用户自建项：自建项不受影响，也不补模板', () => {
    const root = makeRoot('legacy-user');
    makeLegacyV2(root, { positions: 0, skills: 0, userPosition: true });

    const store = open(root);
    const seeded = seedSampleTemplates(store.database, { freshDatabase: store.isFreshDatabase });
    expect(seeded.positions).toBe(0);

    const org = service(store);
    const positions = org.listPositions();
    expect(positions).toHaveLength(1);
    expect(positions[0].name).toBe('用户自建岗位');
    expect(positions[0].isTemplate).toBe(false);
  });

  it('带 R1 marker 且已删空：继续保持为空（R1 行为不回归）', () => {
    const root = makeRoot('marker-empty');
    makeLegacyV2(root, { positions: 0, skills: 0, keepMarker: true });

    const store = open(root);
    const seeded = seedSampleTemplates(store.database, { freshDatabase: store.isFreshDatabase });
    expect(seeded.positions).toBe(0);
    expect(seeded.skills).toBe(0);
    expect(service(store).listPositions()).toHaveLength(0);
  });

  it('旧 v2 升级后第二次打开仍为空（进程边界持续）', () => {
    const root = makeRoot('legacy-twice');
    makeLegacyV2(root, { positions: 0, skills: 0 });

    const first = open(root);
    seedSampleTemplates(first.database, { freshDatabase: first.isFreshDatabase });
    expect(service(first).listPositions()).toHaveLength(0);
    first.close();
    stores = stores.filter((item) => item !== first);

    const second = open(root);
    expect(second.isFreshDatabase).toBe(false);
    seedSampleTemplates(second.database, { freshDatabase: second.isFreshDatabase });
    expect(service(second).listPositions()).toHaveLength(0);
    expect(service(second).listSkills()).toHaveLength(0);
  });

  it('旧 v2 用户的其它配置与任务数据在升级后保持', async () => {
    const root = makeRoot('legacy-data');
    makeLegacyV2(root, { positions: 0, skills: 0 });

    // 先在旧库状态上写入用户配置与一个任务（模拟用户既有数据）
    const before = open(root);
    const orgBefore = service(before);
    const customPosition = orgBefore.createPosition({ name: '用户岗位' });
    const customSkill = orgBefore.createSkill({ name: '用户技能' });
    const agent = await orgBefore.createAgent({
      name: '既有 Agent',
      projectName: 'ProjectA',
      positionId: customPosition.id,
      skillIds: [customSkill.id],
    });
    const task = before.create({ goal: '既有任务', projectName: null });
    before.close();
    stores = stores.filter((item) => item !== before);

    const after = open(root);
    seedSampleTemplates(after.database, { freshDatabase: after.isFreshDatabase });
    const orgAfter = service(after);

    expect(orgAfter.listPositions().map((p) => p.id)).toEqual([customPosition.id]);
    expect(orgAfter.listSkills().map((s) => s.id)).toEqual([customSkill.id]);
    const agentAfter = orgAfter.getAgent(agent.id);
    expect(agentAfter.name).toBe('既有 Agent');
    expect(agentAfter.positionId).toBe(customPosition.id);
    expect(agentAfter.skillIds).toEqual([customSkill.id]);
    expect(after.get(task.id).goal).toBe('既有任务');
  });
});

describe('B1-R2 新库首次初始化仍然播种', () => {
  it('真正新建库时播种，且重开不再播种', () => {
    const root = makeRoot('fresh');
    const store = open(root);
    expect(store.isFreshDatabase).toBe(true);

    const seeded = seedSampleTemplates(store.database, { freshDatabase: store.isFreshDatabase });
    expect(seeded.positions).toBeGreaterThan(0);
    expect(seeded.skills).toBeGreaterThan(0);
    expect(markerValue(store)).toBe('1');
    store.close();
    stores = stores.filter((item) => item !== store);

    const again = open(root);
    expect(again.isFreshDatabase).toBe(false);
    const second = seedSampleTemplates(again.database, { freshDatabase: again.isFreshDatabase });
    expect(second.positions).toBe(0);
    expect(second.skills).toBe(0);
    // 模板仍在
    expect(service(again).listPositions().length).toBeGreaterThan(0);
  });

  it('新库删光模板后重开仍为 0（R1 行为保持）', () => {
    const root = makeRoot('fresh-deleted');
    const store = open(root);
    seedSampleTemplates(store.database, { freshDatabase: store.isFreshDatabase });

    const org = service(store);
    for (const position of org.listPositions()) org.deletePosition(position.id);
    for (const skill of org.listSkills()) org.deleteSkill(skill.id);
    expect(org.listPositions()).toHaveLength(0);
    store.close();
    stores = stores.filter((item) => item !== store);

    const reopened = open(root);
    seedSampleTemplates(reopened.database, { freshDatabase: reopened.isFreshDatabase });
    expect(service(reopened).listPositions()).toHaveLength(0);
    expect(service(reopened).listSkills()).toHaveLength(0);
  });

  it('默认不传 freshDatabase 时保守不播种（防止误补播）', () => {
    const root = makeRoot('default-conservative');
    const store = open(root);
    const seeded = seedSampleTemplates(store.database);
    expect(seeded.positions).toBe(0);
    expect(seeded.skills).toBe(0);
  });
});

describe('B1-R2 标记写入失败时保持原子', () => {
  it('标记写入被拒时整体回滚，不留下部分模板', () => {
    const root = makeRoot('marker-fail');
    const store = open(root);

    const db = new DatabaseSync(store.databasePath);
    try {
      db.exec(
        "CREATE TRIGGER reject_marker BEFORE INSERT ON meta WHEN NEW.key = 'org_sample_templates_seeded' BEGIN SELECT RAISE(ABORT, 'synthetic marker failure'); END;",
      );
    } finally {
      db.close();
    }

    expect(() => seedSampleTemplates(store.database, { freshDatabase: true })).toThrow();

    const org = service(store);
    // 模板不得部分落库
    expect(org.listPositions()).toHaveLength(0);
    expect(org.listSkills()).toHaveLength(0);
    expect(markerValue(store)).toBeNull();

    // 解除后可以正常播种
    const fix = new DatabaseSync(store.databasePath);
    try {
      fix.exec('DROP TRIGGER reject_marker');
    } finally {
      fix.close();
    }
    const seeded = seedSampleTemplates(store.database, { freshDatabase: true });
    expect(seeded.positions).toBeGreaterThan(0);
  });

  it('旧 v2 库补标记失败时不改内容，也不成功返回', () => {
    const root = makeRoot('marker-fail-legacy');
    makeLegacyV2(root, { positions: 1, skills: 1 });
    const store = open(root);

    const db = new DatabaseSync(store.databasePath);
    try {
      db.exec(
        "CREATE TRIGGER reject_marker BEFORE INSERT ON meta WHEN NEW.key = 'org_sample_templates_seeded' BEGIN SELECT RAISE(ABORT, 'boom'); END;",
      );
    } finally {
      db.close();
    }

    expect(() => seedSampleTemplates(store.database, { freshDatabase: false })).toThrow();
    const org = service(store);
    expect(org.listPositions()).toHaveLength(1);
    expect(org.listSkills()).toHaveLength(1);
    expect(markerValue(store)).toBeNull();
  });
});
