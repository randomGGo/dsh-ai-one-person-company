import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OrgConfigError, OrgConfigService, seedSampleTemplates } from '../../src/main/org/org-service';
import { TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-B1 R1：四项独立复查确认缺陷的确定性回归。
 *
 * 1. 并发 updateAgent 不得绕过环检查；
 * 2. 组织预览的根必须是无上级节点，不是叶节点；
 * 3. 删除示例模板后重启不得自动重播种；
 * 4. IPC 层畸形 skillIds 必须拒绝，不能静默投影成 []。
 *
 * 第 4 项的 IPC 层用真实 registerIpc 验证（见 tests/unit/org-ipc.test.ts），
 * 这里覆盖 service 层约定与前三项。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-b1r1-${tag}-`));
  roots.push(root);
  return root;
}

function open(root: string): TaskStore {
  const store = new TaskStore({ dataRoot: root });
  store.open();
  stores.push(store);
  return store;
}

function service(store: TaskStore, projects = ['ProjectA', 'ProjectB']): OrgConfigService {
  return new OrgConfigService(store.database, { knownProjects: async () => projects });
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

// ------------------------------------------------------------ 问题 1

describe('B1-R1-1 并发直属关系更新不得形成环', () => {
  it('两个 Agent 互设上级：至少一方失败，最终无环（原缺陷：两者都成功）', async () => {
    const root = makeRoot('concurrent-2');
    const store = open(root);
    const org = service(store);

    const x = await org.createAgent({ name: 'X' });
    const y = await org.createAgent({ name: 'Y' });

    const results = await Promise.allSettled([
      org.updateAgent({ id: x.id, name: 'X', managerId: y.id }),
      org.updateAgent({ id: y.id, name: 'Y', managerId: x.id }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    // 至少一方必须失败
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    expect(fulfilled.length).toBeLessThanOrEqual(1);

    // 最终无环
    const snapshot = org.snapshot();
    expect(snapshot.preview.hasCycle).toBe(false);

    // 至少一方保持无上级（原状态）
    const agents = org.listAgents();
    const xAfter = agents.find((a) => a.id === x.id);
    const yAfter = agents.find((a) => a.id === y.id);
    expect([xAfter?.managerId, yAfter?.managerId].filter((v) => v === null).length).toBeGreaterThanOrEqual(1);

    // 图形上手动验证：沿上级链不会回到自己
    for (const agent of agents) {
      const seen = new Set<string>();
      let cursor: string | null = agent.managerId;
      while (cursor) {
        expect(seen.has(cursor)).toBe(false);
        seen.add(cursor);
        cursor = agents.find((a) => a.id === cursor)?.managerId ?? null;
      }
    }
  });

  it('三节点并发闭环 A→B、B→C、C→A：不得全部成功', async () => {
    const root = makeRoot('concurrent-3');
    const store = open(root);
    const org = service(store);

    const a = await org.createAgent({ name: 'A' });
    const b = await org.createAgent({ name: 'B' });
    const c = await org.createAgent({ name: 'C' });

    const results = await Promise.allSettled([
      org.updateAgent({ id: a.id, name: 'A', managerId: b.id }),
      org.updateAgent({ id: b.id, name: 'B', managerId: c.id }),
      org.updateAgent({ id: c.id, name: 'C', managerId: a.id }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled.length).toBeLessThan(3);

    expect(org.snapshot().preview.hasCycle).toBe(false);
  });

  it('失败的并发更新不得留下部分字段变更', async () => {
    const root = makeRoot('concurrent-partial');
    const store = open(root);
    const org = service(store);

    // 先建成 A←B（B 的上级是 A）
    const a = await org.createAgent({ name: 'A' });
    const b = await org.createAgent({ name: 'B', managerId: a.id });
    const beforeA = org.getAgent(a.id);

    // 并发：A 想改成 B 的上级（会成环），同时 B 只是改名
    const results = await Promise.allSettled([
      org.updateAgent({ id: a.id, name: 'A-改名尝试', managerId: b.id }),
      org.updateAgent({ id: b.id, name: 'B-改名' }),
    ]);

    const aResult = results[0];
    expect(aResult.status).toBe('rejected');

    const afterA = org.getAgent(a.id);
    // A 的名字没有被改（整条更新回滚）
    expect(afterA.name).toBe(beforeA.name);
    // A 的上级仍为 null
    expect(afterA.managerId).toBeNull();
    // 组织仍无环
    expect(org.snapshot().preview.hasCycle).toBe(false);
  });

  it('顺序调用仍然正确（成环被拒，无环被接受）', async () => {
    const root = makeRoot('sequential');
    const store = open(root);
    const org = service(store);
    const a = await org.createAgent({ name: 'A' });
    const b = await org.createAgent({ name: 'B', managerId: a.id });

    await expect(
      org.updateAgent({ id: a.id, name: 'A', managerId: b.id }),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    expect(org.snapshot().preview.hasCycle).toBe(false);

    // 合法的另一条关系应被接受
    const c = await org.createAgent({ name: 'C' });
    const ok = await org.updateAgent({ id: c.id, name: 'C', managerId: b.id });
    expect(ok.managerId).toBe(b.id);
  });
});

// ------------------------------------------------------------ 问题 2

describe('B1-R1-2 组织预览的根必须是无上级节点', () => {
  it('单节点：该节点就是根', async () => {
    const root = makeRoot('roots-single');
    const store = open(root);
    const org = service(store);
    const only = await org.createAgent({ name: 'Solo' });

    const snapshot = org.snapshot();
    expect(snapshot.preview.roots.map((r) => r.id)).toEqual([only.id]);
    expect(snapshot.preview.edges).toHaveLength(0);
    expect(snapshot.preview.hasCycle).toBe(false);
  });

  it('多个根：所有无上级的 Agent 都是根', async () => {
    const root = makeRoot('roots-multi');
    const store = open(root);
    const org = service(store);
    const r1 = await org.createAgent({ name: 'Root1' });
    const r2 = await org.createAgent({ name: 'Root2' });
    await org.createAgent({ name: 'Child1', managerId: r1.id });
    await org.createAgent({ name: 'Child2', managerId: r2.id });

    const roots = org.snapshot().preview.roots.map((r) => r.id).sort();
    expect(roots).toEqual([r1.id, r2.id].sort());
  });

  it('三层结构 A(无上级) ← B ← C：根只有 A（原缺陷：只返回 C）', async () => {
    const root = makeRoot('roots-three');
    const store = open(root);
    const org = service(store);

    const a = await org.createAgent({ name: 'A-root' });
    const b = await org.createAgent({ name: 'B-middle', managerId: a.id });
    const c = await org.createAgent({ name: 'C-grandchild', managerId: b.id });

    const snapshot = org.snapshot();
    // 根只应有 A
    expect(snapshot.preview.roots.map((r) => r.name)).toEqual(['A-root']);
    expect(snapshot.preview.roots.map((r) => r.id)).toEqual([a.id]);
    // 层级完整：两条边
    expect(snapshot.preview.edges).toHaveLength(2);
    expect(snapshot.preview.edges.some((e) => e.agentId === b.id && e.managerId === a.id)).toBe(true);
    expect(snapshot.preview.edges.some((e) => e.agentId === c.id && e.managerId === b.id)).toBe(true);
    // 没有假环
    expect(snapshot.preview.hasCycle).toBe(false);
  });

  it('四层链：根只有最顶层，边数 = 节点数 - 1', async () => {
    const root = makeRoot('roots-four');
    const store = open(root);
    const org = service(store);

    const n1 = await org.createAgent({ name: 'L1' });
    const n2 = await org.createAgent({ name: 'L2', managerId: n1.id });
    const n3 = await org.createAgent({ name: 'L3', managerId: n2.id });
    await org.createAgent({ name: 'L4', managerId: n3.id });

    const snapshot = org.snapshot();
    expect(snapshot.preview.roots.map((r) => r.id)).toEqual([n1.id]);
    expect(snapshot.preview.edges).toHaveLength(3);
    expect(snapshot.preview.hasCycle).toBe(false);
  });
});

// ------------------------------------------------------------ 问题 3

describe('B1-R1-3 删除示例模板后重启不得重播种', () => {
  it('删光模板 → 关闭重开 → 仍为 0（原缺陷：重启后又出现 3/3）', async () => {
    const root = makeRoot('reseed');
    const store = open(root);

    const first = seedSampleTemplates(store.database, { freshDatabase: true });
    expect(first.positions).toBeGreaterThan(0);
    expect(first.skills).toBeGreaterThan(0);

    const org = service(store);
    // 删掉全部模板（它们无引用）
    for (const position of org.listPositions()) org.deletePosition(position.id);
    for (const skill of org.listSkills()) org.deleteSkill(skill.id);
    expect(org.listPositions()).toHaveLength(0);
    expect(org.listSkills()).toHaveLength(0);

    store.close();

    // 重开（模拟应用重启）并再次执行启动时调用的播种
    const reopened = open(root);
    const second = seedSampleTemplates(reopened.database);
    expect(second.positions).toBe(0);
    expect(second.skills).toBe(0);

    const org2 = service(reopened);
    expect(org2.listPositions()).toHaveLength(0);
    expect(org2.listSkills()).toHaveLength(0);
  });

  it('一次播种标记跨多次重开都不再播种', () => {
    const root = makeRoot('reseed-marker');
    const store = open(root);
    expect(seedSampleTemplates(store.database, { freshDatabase: true }).positions).toBeGreaterThan(0);
    const initialPositions = service(store).listPositions();
    const initialSkills = service(store).listSkills();
    // 保留模板，直接重开
    store.close();

    for (let i = 0; i < 3; i += 1) {
      const s = open(root);
      const again = seedSampleTemplates(s.database);
      expect(again.positions).toBe(0);
      expect(again.skills).toBe(0);
      const org = service(s);
      expect(org.listPositions()).toEqual(initialPositions);
      expect(org.listSkills()).toEqual(initialSkills);
      s.close();
      stores = stores.filter((item) => item !== s);
    }
  });

  it('播种标记与模板同事务：标记存在即不再插入', () => {
    const root = makeRoot('reseed-atomic');
    const store = open(root);
    seedSampleTemplates(store.database, { freshDatabase: true });

    const db = new DatabaseSync(store.databasePath);
    try {
      const marker = db
        .prepare("SELECT value FROM meta WHERE key = 'org_sample_templates_seeded'")
        .get() as { value: string } | undefined;
      expect(marker?.value).toBe('1');
    } finally {
      db.close();
    }
  });

  it('用户自建岗位/技能不被模板播种删除或覆盖', async () => {
    const root = makeRoot('reseed-user');
    const store = open(root);
    const org = service(store);
    const custom = org.createPosition({ name: '用户自建岗位' });

    seedSampleTemplates(store.database, { freshDatabase: true });
    expect(org.listPositions().some((p) => p.id === custom.id && p.name === '用户自建岗位')).toBe(true);
  });
});

// ------------------------------------------------------------ 问题 4（service 层）

describe('B1-R1-4 skillIds 输入约定（service 层）', () => {
  it('合法数组与显式 [] 行为正确', async () => {
    const root = makeRoot('skills-array');
    const store = open(root);
    const org = service(store);
    const skillA = org.createSkill({ name: 'A' });
    const skillB = org.createSkill({ name: 'B' });

    const agent = await org.createAgent({ name: 'Agent1', skillIds: [skillA.id, skillB.id] });
    expect(agent.skillIds).toEqual([skillA.id, skillB.id]);

    // 显式空数组 = 清空
    const cleared = await org.updateAgent({ id: agent.id, name: 'Agent1', skillIds: [] });
    expect(cleared.skillIds).toEqual([]);

    // 再设回
    const restored = await org.updateAgent({ id: agent.id, name: 'Agent1', skillIds: [skillB.id] });
    expect(restored.skillIds).toEqual([skillB.id]);
  });

  it('重复技能 ID 去重（保持既定行为）', async () => {
    const root = makeRoot('skills-dedup');
    const store = open(root);
    const org = service(store);
    const skill = org.createSkill({ name: 'A' });

    const agent = await org.createAgent({ name: 'Dup', skillIds: [skill.id, skill.id, skill.id] });
    expect(agent.skillIds).toEqual([skill.id]);
  });

  it('service 直接收到非数组时拒绝，不改既有关系', async () => {
    const root = makeRoot('skills-service-nonarray');
    const store = open(root);
    const org = service(store);
    const skill = org.createSkill({ name: 'A' });
    const agent = await org.createAgent({ name: 'Agent1', skillIds: [skill.id] });

    await expect(
      org.updateAgent({
        id: agent.id,
        name: 'Agent1',
        skillIds: 'not-an-array' as unknown as string[],
      }),
    ).rejects.toBeInstanceOf(OrgConfigError);

    expect(org.getAgent(agent.id).skillIds).toEqual([skill.id]);
  });
});
