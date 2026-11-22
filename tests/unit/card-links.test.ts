import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CardSettingsService } from '../../src/main/cards/card-settings';
import { SCHEMA_VERSION, TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-C3 定向单测：本机「相关项目」引用（无向、按正式项目名）。
 *
 * 覆盖合同要点：
 * - 归一化：A-B 与 B-A 是同一条，唯一性由主键保证；
 * - 身份用**正式项目名**，C1 `displayTitle` 不参与；
 * - 拒绝自引用 / 未知项目 / 重复新增（conflict，两个方向都算重复）；
 * - 孤儿引用**可删除**（删除不校验 knownProjects），且不会被自动删除；
 * - 写入失败整体回滚，既有引用不变；
 * - 跨重开持久化；
 * - C1 `reset()` 只清显示设置，**不删**引用；既有 C1 字段与返回形状不变。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-c3-links-${tag}-`));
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

function makeService(store: TaskStore, known: string[] = PROJECTS): CardSettingsService {
  return new CardSettingsService(store.database, { knownProjects: async () => known });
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

describe('C3-1 无向归一化与唯一性', () => {
  it('A→B 与 B→A 是同一条引用，第二个方向新增被拒绝为 conflict', async () => {
    const store = open(makeRoot('norm'));
    const service = makeService(store);

    const first = await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });
    expect(first.projectName).toBe('Alpha');
    expect(first.relatedName).toBe('Beta');

    const links = service.listLinks();
    expect(links).toHaveLength(1);
    expect(links[0].projectName).toBe('Alpha');
    expect(links[0].relatedName).toBe('Beta');

    // 反向新增：同一对，必须是 conflict，而不是产生第二行
    await expect(
      service.addLink({ projectName: 'Beta', relatedName: 'Alpha' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(service.listLinks()).toHaveLength(1);
  });

  it('归一化按码点序存放，与首次插入方向无关（字母序反例）', async () => {
    const store = open(makeRoot('order'));
    const service = makeService(store);
    // 'Zeta' > 'Alpha'，先写 (Zeta, Alpha) 也会归一成 (Alpha, Zeta)
    await service.addLink({ projectName: 'Delta', relatedName: 'Alpha' });
    const links = service.listLinks();
    expect(links[0].projectName).toBe('Alpha');
    expect(links[0].relatedName).toBe('Delta');
  });

  it('不同对互不干扰，可多对并存', async () => {
    const store = open(makeRoot('multi'));
    const service = makeService(store);
    await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });
    await service.addLink({ projectName: 'Gamma', relatedName: 'Alpha' });
    const links = service.listLinks();
    expect(links).toHaveLength(2);
    expect(links.map((l) => `${l.projectName}|${l.relatedName}`)).toEqual([
      'Alpha|Beta',
      'Alpha|Gamma',
    ]);
  });
});

describe('C3-2 身份为正式项目名（displayTitle 不参与）', () => {
  it('C1 自定义 displayTitle 不改变引用身份，也不产生任何引用', async () => {
    const store = open(makeRoot('title'));
    const service = makeService(store);

    // 设置一个自定义显示标题
    await service.update({ projectName: 'Alpha', visible: true, displayTitle: '甲项目（本机名）' });
    const settings = service.list();
    expect(settings.find((s) => s.projectName === 'Alpha')?.displayTitle).toBe('甲项目（本机名）');

    // 引用仍以正式名为键
    await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });
    const links = service.listLinks();
    expect(links).toHaveLength(1);
    expect(links[0].projectName).toBe('Alpha');
    expect(links[0].relatedName).toBe('Beta');
    // displayTitle 字符串不得出现在引用里
    expect(JSON.stringify(links)).not.toContain('本机名');
  });

  it('用 displayTitle 作为 relatedName 会被当成未知项目拒绝', async () => {
    const store = open(makeRoot('title2'));
    const service = makeService(store);
    await service.update({ projectName: 'Alpha', visible: true, displayTitle: '甲项目（本机名）' });

    await expect(
      service.addLink({ projectName: 'Alpha', relatedName: '甲项目（本机名）' }),
    ).rejects.toMatchObject({ code: 'not-found' });
    expect(service.listLinks()).toHaveLength(0);
  });
});

describe('C3-3 拒绝自引用 / 未知项目 / 重复新增', () => {
  it('自引用被拒绝（invalid-input），不落库', async () => {
    const store = open(makeRoot('self'));
    const service = makeService(store);
    await expect(
      service.addLink({ projectName: 'Alpha', relatedName: 'Alpha' }),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    expect(service.listLinks()).toHaveLength(0);
  });

  it('未知项目（任一端不在索引）被拒绝为 not-found，不落库', async () => {
    const store = open(makeRoot('unknown'));
    const service = makeService(store);

    await expect(
      service.addLink({ projectName: 'Alpha', relatedName: 'Ghost' }),
    ).rejects.toMatchObject({ code: 'not-found' });
    await expect(
      service.addLink({ projectName: 'Ghost', relatedName: 'Alpha' }),
    ).rejects.toMatchObject({ code: 'not-found' });
    expect(service.listLinks()).toHaveLength(0);
  });

  it('重复新增在两个方向都被拒绝，且不产生第二行', async () => {
    const store = open(makeRoot('dup'));
    const service = makeService(store);
    await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });

    for (const direction of [
      { projectName: 'Alpha', relatedName: 'Beta' },
      { projectName: 'Beta', relatedName: 'Alpha' },
    ]) {
      await expect(service.addLink(direction)).rejects.toMatchObject({ code: 'conflict' });
    }
    expect(service.listLinks()).toHaveLength(1);
  });

  it('空 / 非字符串参数被拒绝为 invalid-input', async () => {
    const store = open(makeRoot('bad'));
    const service = makeService(store);
    for (const payload of [
      { projectName: '', relatedName: 'Beta' },
      { projectName: 'Alpha', relatedName: '   ' },
      { projectName: 123 as unknown as string, relatedName: 'Beta' },
    ]) {
      await expect(service.addLink(payload)).rejects.toMatchObject({ code: 'invalid-input' });
    }
    expect(service.listLinks()).toHaveLength(0);
  });
});

describe('C3-4 孤儿引用：保留显示、可删除、不自动删除', () => {
  it('目标移出索引后引用仍保留，且可删除（不校验 knownProjects）', async () => {
    const store = open(makeRoot('orphan'));
    // 先以包含 Beta 的索引建立引用
    const serviceWithBeta = makeService(store, ['Alpha', 'Beta']);
    await serviceWithBeta.addLink({ projectName: 'Alpha', relatedName: 'Beta' });
    expect(serviceWithBeta.listLinks()).toHaveLength(1);

    // 模拟 Beta 移出当前索引：新 service 的 knownProjects 不含 Beta
    const serviceWithoutBeta = makeService(store, ['Alpha']);
    const links = serviceWithoutBeta.listLinks();
    // 引用**保留**（不自动删除，也不因目标缺失而消失）
    expect(links).toHaveLength(1);
    expect(links[0].relatedName).toBe('Beta');

    // 孤儿引用可删除：删除路径不调用 knownProjects
    let knownCalls = 0;
    const counting = new CardSettingsService(store.database, {
      knownProjects: async () => {
        knownCalls += 1;
        return ['Alpha'];
      },
    });
    const removed = counting.removeLink({ projectName: 'Alpha', relatedName: 'Beta' });
    expect(removed.removed).toMatchObject({ projectName: 'Alpha', relatedName: 'Beta' });
    expect(knownCalls).toBe(0);
    expect(counting.listLinks()).toHaveLength(0);
  });

  it('目标是孤儿时新增同一对被拒绝（新增要求两端已知），但删除任意方向都可用', async () => {
    const store = open(makeRoot('orphan2'));
    const service = makeService(store, ['Alpha', 'Beta']);
    await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });

    const afterDrop = makeService(store, ['Alpha']);
    // 新增仍要求两端已知：Beta 已成孤儿 → not-found（先于冲突判定）
    await expect(
      afterDrop.addLink({ projectName: 'Alpha', relatedName: 'Beta' }),
    ).rejects.toMatchObject({ code: 'not-found' });
    // 既有引用仍在，未被自动删除
    expect(afterDrop.listLinks()).toHaveLength(1);

    // 反向删除同样命中同一条
    const removed = afterDrop.removeLink({ projectName: 'Beta', relatedName: 'Alpha' });
    expect(removed.removed).not.toBeNull();
    expect(afterDrop.listLinks()).toHaveLength(0);
  });

  it('删除不存在的引用是幂等空操作，不抛错、不改动既有引用', async () => {
    const store = open(makeRoot('remove-noop'));
    const service = makeService(store);
    await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });

    const result = service.removeLink({ projectName: 'Gamma', relatedName: 'Delta' });
    expect(result.removed).toBeNull();
    expect(service.listLinks()).toHaveLength(1);
  });
});

describe('C3-5 持久化、失败回滚与 C1 独立性', () => {
  it('引用跨重开持久化（同一数据根新Store实例读回）', async () => {
    const root = makeRoot('persist');
    const store = open(root);
    const service = makeService(store);
    await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });
    store.close();
    stores = stores.filter((item) => item !== store);

    const reopened = open(root);
    const service2 = makeService(reopened);
    const links = service2.listLinks();
    expect(links).toHaveLength(1);
    expect(links[0].projectName).toBe('Alpha');
    expect(links[0].relatedName).toBe('Beta');
  });

  it('写入失败整体回滚，既有引用不变', async () => {
    const root = makeRoot('rollback');
    const store = open(root);
    const service = makeService(store);
    await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });
    const before = service.listLinks();

    // 用只读连接制造写入失败：对同一库再开一个连接并 DROP 掉可写性不可行，
    // 因此这里用 SQLite 触发器在 INSERT 时 RAISE(ABORT) —— 只作用于合成临时库。
    store.database.exec(`
      CREATE TRIGGER c3_block_insert BEFORE INSERT ON project_card_links
      BEGIN SELECT RAISE(ABORT, 'synthetic c3 write failure'); END;
    `);
    await expect(
      service.addLink({ projectName: 'Gamma', relatedName: 'Delta' }),
    ).rejects.toBeTruthy();
    store.database.exec('DROP TRIGGER c3_block_insert');

    expect(service.listLinks()).toEqual(before);
  });

  it('C1 reset() 只清显示设置，不删相关项目引用', async () => {
    const store = open(makeRoot('reset'));
    const service = makeService(store);
    await service.update({ projectName: 'Alpha', visible: true, displayTitle: '甲' });
    await service.addLink({ projectName: 'Alpha', relatedName: 'Beta' });

    // update() 首次会按既有 C1 语义为全部已知项目播种默认布局，因此断言「非空」而非「恰 1 行」
    expect(service.list().length).toBeGreaterThan(0);
    const afterReset = service.reset();
    expect(afterReset).toEqual([]);

    // 引用必须原样保留
    const links = service.listLinks();
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ projectName: 'Alpha', relatedName: 'Beta' });
  });

  it('C1 既有字段与返回形状未变（list / update / move / reset 仍为 CardSettings[]）', async () => {
    const store = open(makeRoot('shape'));
    const service = makeService(store);

    const updated = await service.update({
      projectName: 'Alpha',
      visible: true,
      displayTitle: '甲',
      localNote: '备注',
    });
    expect(Object.keys(updated).sort()).toEqual(
      ['displayTitle', 'localNote', 'projectName', 'sortIndex', 'updatedAt', 'visible'].sort(),
    );

    const moved = service.move('Alpha', 'down');
    expect(Array.isArray(moved)).toBe(true);
    const reset = service.reset();
    expect(Array.isArray(reset)).toBe(true);
    // 引用表独立存在，且 reset 后仍为空表
    expect(service.listLinks()).toEqual([]);
  });

  it('当前 schema 版本为 v4', () => {
    expect(SCHEMA_VERSION).toBe(4);
  });
});
