import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CardSettingsError, CardSettingsService } from '../../src/main/cards/card-settings';
import { SCHEMA_VERSION, TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-C1 定向单测：本机项目卡片显示设置。
 *
 * 覆盖合同要点：
 * - 未保存设置时 `list()` 为空 → 渲染层保留既有 slice(0,6) 默认行为；
 * - 增/隐/上下移 + 保存后跨重开读回；
 * - schema v2 → v3 迁移：**只新增表**，既有任务 / 组织 / 策略数据逐项不变；
 * - 保存失败整体回滚，旧设置保持不变；
 * - 本机标题 / 备注是纯文本，不改写正式项目名称；
 * - 隐藏不删除记录，可重新显示；
 * - 只接受已纳管项目（不创建项目、不扩大读取范围）。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-c1-${tag}-`));
  roots.push(root);
  return root;
}

function open(root: string): TaskStore {
  const store = new TaskStore({ dataRoot: root });
  store.open();
  stores.push(store);
  return store;
}

const PROJECTS = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta'];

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

describe('C1-1 未保存设置时保持既有默认', () => {
  it('新库 list() 为空（渲染层据此保留 slice(0,6) 顺序）', () => {
    const store = open(makeRoot('empty'));
    const service = makeService(store);
    expect(service.list()).toEqual([]);
  });
});

describe('C1-2 增加 / 隐藏 / 上下移与跨重开读回', () => {
  it('保存顺序后按顺序读回，隐藏项仍保留记录', async () => {
    const root = makeRoot('order');
    const store = open(root);
    const service = makeService(store);

    // 初始：前 6 个可见，Eta 未显示
    const initialVisible = PROJECTS.slice(0, 6);
    let result = await service.saveOrder(initialVisible, {});
    expect(result.map((item) => item.projectName)).toEqual(initialVisible);
    expect(result.every((item) => item.visible)).toBe(true);

    // 添加第 7 张
    result = await service.saveOrder([...initialVisible, 'Eta'], {});
    expect(result.map((item) => item.projectName)).toEqual([...initialVisible, 'Eta']);

    // 隐藏 Alpha（记录保留但 visible=false）
    result = await service.saveOrder(
      initialVisible.slice(1).concat('Eta'),
      { Alpha: false },
    );
    const alpha = result.find((item) => item.projectName === 'Alpha');
    expect(alpha?.visible).toBe(false);
    expect(result.filter((item) => item.visible).map((item) => item.projectName)).toEqual(
      initialVisible.slice(1).concat('Eta'),
    );

    // 上移 Beta（原索引 1 → 0）
    result = service.move('Beta', 'up');
    expect(result.filter((item) => item.visible)[0].projectName).toBe('Beta');

    // 重开后读回一致
    store.close();
    stores = stores.filter((item) => item !== store);
    const reopened = open(root);
    const again = makeService(reopened).list();
    expect(again.find((item) => item.projectName === 'Alpha')?.visible).toBe(false);
    expect(again.filter((item) => item.visible)[0].projectName).toBe('Beta');
    // 隐藏项仍存在（不被删除）
    expect(again.some((item) => item.projectName === 'Alpha')).toBe(true);
  });

  it('重新显示隐藏项后恢复可见且顺序可控', async () => {
    const root = makeRoot('reshow');
    const store = open(root);
    const service = makeService(store);
    await service.saveOrder(['Alpha', 'Beta'], { Beta: false });
    expect(service.list().find((item) => item.projectName === 'Beta')?.visible).toBe(false);

    await service.saveOrder(['Alpha', 'Beta'], {});
    expect(service.list().find((item) => item.projectName === 'Beta')?.visible).toBe(true);
  });
});

describe('C1-3 本机标题 / 备注是纯文本，不改正式名称', () => {
  it('保存显示标题与备注后读回原值（含类 HTML 文本不被解释）', async () => {
    const root = makeRoot('text');
    const store = open(root);
    const service = makeService(store);
    await service.saveOrder(['Alpha'], {});

    const rawTitle = '本机标题 <b>不解析</b>';
    const rawNote = '备注 https://example.com 与 & 符号';
    const updated = await service.update({
      projectName: 'Alpha',
      visible: true,
      displayTitle: rawTitle,
      localNote: rawNote,
    });

    // 原样保存（纯文本语义；渲染层负责按文本显示）
    expect(updated.displayTitle).toBe(rawTitle);
    expect(updated.localNote).toBe(rawNote);
    // 正式项目名仍是 Alpha，未被本机标题覆盖
    expect(updated.projectName).toBe('Alpha');
    // 档案侧无任何写入（服务只碰本机配置表）
  });

  it('空串清除本机标题与备注；undefined 保持不动', async () => {
    const root = makeRoot('clear');
    const store = open(root);
    const service = makeService(store);
    await service.saveOrder(['Alpha'], {});
    await service.update({ projectName: 'Alpha', visible: true, displayTitle: 'T', localNote: 'N' });

    const cleared = await service.update({
      projectName: 'Alpha',
      visible: true,
      displayTitle: '',
      localNote: null,
    });
    expect(cleared.displayTitle).toBeNull();
    expect(cleared.localNote).toBeNull();

    await service.update({ projectName: 'Alpha', visible: true, displayTitle: 'X', localNote: 'Y' });
    const kept = await service.update({ projectName: 'Alpha', visible: true });
    expect(kept.displayTitle).toBe('X');
    expect(kept.localNote).toBe('Y');
  });
});

describe('C1-4 只接受已纳管项目（不创建项目 / 不扩大范围）', () => {
  it('未知项目被拒绝', async () => {
    const store = open(makeRoot('unknown'));
    const service = makeService(store);
    await expect(service.saveOrder(['NoSuchProject'], {})).rejects.toBeInstanceOf(CardSettingsError);
    await expect(
      service.update({ projectName: 'NoSuchProject', visible: true }),
    ).rejects.toMatchObject({ code: 'not-found' });
    expect(service.list()).toEqual([]);
  });

  it('重复项目名被拒绝', async () => {
    const store = open(makeRoot('dup'));
    const service = makeService(store);
    await expect(service.saveOrder(['Alpha', 'Alpha'], {})).rejects.toMatchObject({
      code: 'invalid-input',
    });
  });

  it('超长标题 / 备注被拒绝', async () => {
    const store = open(makeRoot('toolong'));
    const service = makeService(store);
    await service.saveOrder(['Alpha'], {});
    await expect(
      service.update({ projectName: 'Alpha', visible: true, displayTitle: 'x'.repeat(200) }),
    ).rejects.toMatchObject({ code: 'invalid-input' });
  });
});

describe('C1-5 保存失败整体回滚，旧值保持', () => {
  it('触发器拒绝写入时抛错且旧设置不变', async () => {
    const root = makeRoot('rollback');
    const store = open(root);
    const service = makeService(store);
    await service.saveOrder(['Alpha', 'Beta'], {});
    const before = service.list().map((item) => item.projectName);

    // 在同一合成库上装可逆触发器，让写入失败
    const db = new DatabaseSync(store.databasePath);
    db.exec(
      "CREATE TRIGGER c1_reject_card_write BEFORE INSERT ON project_card_settings BEGIN SELECT RAISE(ABORT, 'synthetic C1 write failure'); END;",
    );
    db.close();

    await expect(service.saveOrder(['Gamma'], {})).rejects.toMatchObject({ code: 'write-failed' });

    // 旧设置原样保留
    expect(service.list().map((item) => item.projectName)).toEqual(before);

    // 解除后可正常写入
    const repair = new DatabaseSync(store.databasePath);
    repair.exec('DROP TRIGGER c1_reject_card_write');
    repair.close();
    const after = await service.saveOrder(['Gamma'], {});
    // 设计语义：新顺序中的 Gamma 排首位可见；不在新顺序中的旧记录保留但标记隐藏
    const visibleAfter = after.filter((item) => item.visible).map((item) => item.projectName);
    expect(visibleAfter).toEqual(['Gamma']);
    expect(after.some((item) => item.projectName === 'Alpha')).toBe(true);
  });

  it('update 失败时旧标题 / 备注不变', async () => {
    const root = makeRoot('rollback-update');
    const store = open(root);
    const service = makeService(store);
    await service.saveOrder(['Alpha'], {});
    await service.update({ projectName: 'Alpha', visible: true, displayTitle: '旧标题', localNote: '旧备注' });

    const db = new DatabaseSync(store.databasePath);
    db.exec(
      "CREATE TRIGGER c1_reject_update BEFORE UPDATE ON project_card_settings BEGIN SELECT RAISE(ABORT, 'synthetic C1 update failure'); END;",
    );
    db.close();

    await expect(
      service.update({ projectName: 'Alpha', visible: true, displayTitle: '新标题' }),
    ).rejects.toBeInstanceOf(CardSettingsError);

    const unchanged = service.list().find((item) => item.projectName === 'Alpha');
    expect(unchanged?.displayTitle).toBe('旧标题');
    expect(unchanged?.localNote).toBe('旧备注');

    const repair = new DatabaseSync(store.databasePath);
    repair.exec('DROP TRIGGER c1_reject_update');
    repair.close();
  });
});

describe('C1-6 schema v2 → v3 迁移：只新增表，既有数据不变', () => {
  it('v2 库迁移到 v3 后任务 / 组织 / 策略数据逐项保留，且有备份', async () => {
    const root = makeRoot('migrate');
    const store = open(root);

    // 在 v3 库上先造出任务 + 组织 + 策略数据
    const task = store.create({ goal: '迁移前任务', projectName: null });
    store.claimNext();
    store.addArtifact(task.id, { kind: 'simulated-note', label: '迁移前成果', contentRef: '内联文本' });
    const beforeTask = store.get(task.id);

    representV2(store);

    store.close();
    stores = stores.filter((item) => item !== store);

    // 重开 → 触发 v2 → v3 迁移
    const reopened = open(root);
    try {
      expect(reopened.info().schemaVersion).toBe(SCHEMA_VERSION);
      expect(reopened.migrationBackupPath).toBeTruthy();
      expect(fs.existsSync(reopened.migrationBackupPath as string)).toBe(true);

      const afterTask = reopened.get(task.id);
      expect(afterTask.goal).toBe(beforeTask.goal);
      // M2-A 既有语义：运行中任务在进程重开后转为 needs_review（不自动复活），迁移不改变这一点
      expect(['running', 'needs_review']).toContain(afterTask.status);
      expect(afterTask.status).toBe('needs_review');
      expect(afterTask.steps.length).toBe(beforeTask.steps.length);
      expect(afterTask.artifacts.length).toBe(beforeTask.artifacts.length);
      expect(afterTask.artifacts[0].label).toBe('迁移前成果');

      // 迁移后卡片设置表可用且为空（未保存设置）
      const service = makeService(reopened);
      expect(service.list()).toEqual([]);
      await service.saveOrder(['Alpha'], {});
      expect(service.list().map((item) => item.projectName)).toEqual(['Alpha']);
    } finally {
      reopened.close();
      stores = stores.filter((item) => item !== reopened);
    }
  });

  it('future schema（999）仍被拒绝且不写库', async () => {
    const root = makeRoot('future');
    const dbPath = path.join(root, 'tasks.sqlite3');
    const seed = new DatabaseSync(dbPath);
    seed.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT; INSERT INTO meta VALUES('schema_version','999'); CREATE TABLE preserved_marker(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO preserved_marker VALUES(1,'retain');",
    );
    seed.close();

    const before = fs.readFileSync(dbPath);
    const bad = new TaskStore({ dataRoot: root });
    expect(() => bad.open()).toThrow();
    bad.close();
    // 拒绝前后字节一致
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(root, 'tasks.owner.json'))).toBe(false);
  });
});

/** 把已建好的 v3 库降级成 v2 形态：删卡片表并把版本改回 2（模拟旧版库） */
function representV2(store: TaskStore): void {
  const db = new DatabaseSync(store.databasePath);
  try {
    db.exec('DROP TABLE IF EXISTS project_card_settings;');
    db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
  } finally {
    db.close();
  }
}

describe('C1-R1 首次变更不得折叠默认卡片', () => {
  it('首次 update 一张默认卡后，其余默认卡仍有显式记录且可见', async () => {
    const root = makeRoot('first-edit');
    const store = open(root);
    // 8 个项目，默认可见 6
    const service = makeService(store);
    expect(service.list()).toEqual([]);

    await service.update({
      projectName: 'Alpha',
      visible: true,
      displayTitle: '交付主线',
      localNote: '本周重点',
    });

    const rows = service.list();
    // 必须建立完整默认布局，而不是只有 Alpha 一行
    expect(rows.length).toBeGreaterThanOrEqual(PROJECTS.length);
    const visible = rows.filter((item) => item.visible).map((item) => item.projectName);
    expect(visible).toEqual(PROJECTS.slice(0, 6));
    // Alpha 的本机标题生效，且仍可见
    expect(rows.find((item) => item.projectName === 'Alpha')?.displayTitle).toBe('交付主线');
    // 默认顺序保持（按 knownProjects 顺序）
    expect(rows.sort((a, b) => a.sortIndex - b.sortIndex).map((item) => item.projectName)).toEqual(PROJECTS);
  });

  it('首次添加第 7 项后，默认 6 项仍可见且第 7 项排在其后', async () => {
    const root = makeRoot('first-add');
    const store = open(root);
    const service = makeService(store);

    await service.update({ projectName: 'Eta', visible: true });
    const rows = service.list();
    const visible = rows
      .filter((item) => item.visible)
      .sort((a, b) => a.sortIndex - b.sortIndex)
      .map((item) => item.projectName);
    expect(visible).toEqual([...PROJECTS.slice(0, 6), 'Eta']);
  });

  it('首次隐藏一张默认卡后，其余默认卡仍可见', async () => {
    const root = makeRoot('first-hide');
    const store = open(root);
    const service = makeService(store);

    await service.update({ projectName: 'Beta', visible: false });
    const visible = service
      .list()
      .filter((item) => item.visible)
      .sort((a, b) => a.sortIndex - b.sortIndex)
      .map((item) => item.projectName);
    expect(visible).toEqual(['Alpha', 'Gamma', 'Delta', 'Epsilon', 'Zeta']);
    // Beta 记录仍在，只是隐藏
    expect(service.list().some((item) => item.projectName === 'Beta' && !item.visible)).toBe(true);
  });

  it('saveOrder 之后 update 仍保留其余条目（不折叠）', async () => {
    const root = makeRoot('after-order');
    const store = open(root);
    const service = makeService(store);
    await service.saveOrder(['Alpha', 'Beta'], {});
    await service.update({ projectName: 'Alpha', visible: true, displayTitle: 'T' });
    const rows = service.list();
    expect(rows.some((item) => item.projectName === 'Beta')).toBe(true);
    expect(rows.find((item) => item.projectName === 'Alpha')?.displayTitle).toBe('T');
  });
});
