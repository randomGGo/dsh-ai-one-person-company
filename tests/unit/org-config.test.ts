import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OrgConfigError, OrgConfigService, seedSampleTemplates } from '../../src/main/org/org-service';
import { SCHEMA_VERSION, TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-B1 组织配置回归。
 *
 * 覆盖合同「必须行为」1–4 与 6 的服务层部分：
 *  - 创建/编辑/启停 + 岗位技能独立保存；
 *  - 拒绝自环、多节点环、未知引用、未知项目；
 *  - 被引用对象删除/停用保守拒绝并说明引用方；
 *  - 组织关系不改变任何权限（本层没有权限可改，只断言无执行面）；
 *  - 写失败不落库、不留部分状态。
 *
 * 全部使用临时数据根；不触碰真实 userData 或真实档案。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-m2b1-${tag}-`));
  roots.push(root);
  return root;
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

function openStore(root: string): TaskStore {
  const store = new TaskStore({ dataRoot: root });
  store.open();
  stores.push(store);
  return store;
}

const KNOWN_PROJECTS = ['AI工作台', 'AI协作档案工具'];

function makeService(
  store: TaskStore,
  options: { simulateWriteFailure?: boolean; projects?: string[] } = {},
): OrgConfigService {
  return new OrgConfigService(store.database, {
    knownProjects: async () => options.projects ?? KNOWN_PROJECTS,
    simulateWriteFailure: options.simulateWriteFailure === true,
  });
}

beforeEach(() => {
  roots = [];
  stores = [];
});

afterEach(cleanup);

describe('B1 基础：schema v2 与任务数据兼容', () => {
  it('新库初始化为 v2，且同时保留 M2-A 任务表', () => {
    const root = makeRoot('schema');
    const store = openStore(root);
    expect(store.info().schemaVersion).toBe(SCHEMA_VERSION);

    const names = (
      store.database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'meta',
        'tasks',
        'task_steps',
        'task_events',
        'task_checkpoints',
        'task_artifacts',
        'agents',
        'positions',
        'skills',
        'agent_skills',
      ]),
    );
  });

  it('v1 库（M2-A 基线）打开时迁移到 v2：任务数据不丢，且有备份', () => {
    const root = makeRoot('migrate');
    const store = openStore(root);
    const task = store.create({ goal: '迁移前任务', projectName: null });
    store.claimNext();
    store.addArtifact(task.id, { kind: 'simulated-note', label: '迁移前成果', contentRef: '文本' });
    const before = store.get(task.id);
    store.close();

    // 手工把库降成 v1：删掉组织表、版本改回 1，模拟基线库
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const raw = new DatabaseSync(store.databasePath);
    raw.exec('DROP TABLE agent_skills; DROP TABLE agents; DROP TABLE positions; DROP TABLE skills;');
    raw.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
    raw.close();

    const reopened = openStore(root);
    expect(reopened.info().schemaVersion).toBe(SCHEMA_VERSION);
    expect(reopened.migrationBackupPath).toBeTruthy();
    expect(fs.existsSync(reopened.migrationBackupPath as string)).toBe(true);

    const after = reopened.get(task.id);
    expect(after.goal).toBe(before.goal);
    // 关闭重开后，M2-A 约定把仍在 running 的任务转为 needs_review（不是数据丢失）
    expect(['running', 'needs_review']).toContain(after.status);
    expect(after.steps.length).toBe(before.steps.length);
    expect(after.stepsDone).toBe(before.stepsDone);
    expect(after.artifacts.length).toBe(before.artifacts.length);
    expect(after.artifacts[0].label).toBe('迁移前成果');
  });
});

describe('B1-1 创建 / 编辑 / 启停与独立保存', () => {
  it('创建岗位与技能，二者分开保存且互不影响', () => {
    const root = makeRoot('pos-skill');
    const store = openStore(root);
    const org = makeService(store);

    const position = org.createPosition({ name: '项目负责人', description: '统筹' });
    const skill = org.createSkill({ name: '资料检索', description: '检索类' });

    expect(org.listPositions()).toHaveLength(1);
    expect(org.listSkills()).toHaveLength(1);
    expect(org.listPositions()[0].name).toBe('项目负责人');
    expect(org.listSkills()[0].name).toBe('资料检索');

    // 改岗位不应改技能
    org.updatePosition({ id: position.id, name: '项目负责人（改）', description: '统筹改' });
    expect(org.listPositions()[0].name).toBe('项目负责人（改）');
    expect(org.listSkills()[0].name).toBe('资料检索');

    // 改技能不应改岗位
    org.updateSkill({ id: skill.id, name: '资料检索（改）', description: '检索改' });
    expect(org.listSkills()[0].name).toBe('资料检索（改）');
    expect(org.listPositions()[0].name).toBe('项目负责人（改）');
  });

  it('创建 Agent 并绑定岗位/技能/上级/项目，跨重开读回一致', async () => {
    const root = makeRoot('agent');
    const store = openStore(root);
    const org = makeService(store);

    const position = org.createPosition({ name: '执行成员' });
    const skillA = org.createSkill({ name: '技能A' });
    const skillB = org.createSkill({ name: '技能B' });
    const boss = await org.createAgent({ name: '上级', projectName: 'AI工作台' });
    const member = await org.createAgent({
      name: '成员',
      description: '执行者',
      projectName: 'AI工作台',
      positionId: position.id,
      skillIds: [skillA.id, skillB.id],
      managerId: boss.id,
      roleLabel: '协调（纯配置）',
    });

    expect(member.positionId).toBe(position.id);
    expect(member.skillIds).toEqual([skillA.id, skillB.id]);
    expect(member.managerId).toBe(boss.id);
    expect(member.status).toBe('enabled');

    // 跨重开
    store.close();
    const reopened = openStore(root);
    const org2 = makeService(reopened);
    const readBack = org2.getAgent(member.id);
    expect(readBack.name).toBe('成员');
    expect(readBack.description).toBe('执行者');
    expect(readBack.projectName).toBe('AI工作台');
    expect(readBack.positionId).toBe(position.id);
    expect(readBack.skillIds).toEqual([skillA.id, skillB.id]);
    expect(readBack.managerId).toBe(boss.id);
    expect(readBack.roleLabel).toBe('协调（纯配置）');
  });

  it('编辑 Agent 会更新引用；技能列表按新值替换', async () => {
    const root = makeRoot('agent-edit');
    const store = openStore(root);
    const org = makeService(store);

    const skillA = org.createSkill({ name: 'A' });
    const skillB = org.createSkill({ name: 'B' });
    const agent = await org.createAgent({ name: '可编辑', skillIds: [skillA.id] });
    const boss = await org.createAgent({ name: '上级' });

    const updated = await org.updateAgent({
      id: agent.id,
      name: '可编辑（改）',
      skillIds: [skillB.id],
      managerId: boss.id,
    });
    expect(updated.name).toBe('可编辑（改）');
    expect(updated.skillIds).toEqual([skillB.id]);
    expect(updated.managerId).toBe(boss.id);
  });

  it('启停 Agent，状态持久化', async () => {
    const root = makeRoot('status');
    const store = openStore(root);
    const org = makeService(store);
    const agent = await org.createAgent({ name: '可停用' });

    const disabled = org.setAgentStatus(agent.id, 'disabled');
    expect(disabled.status).toBe('disabled');
    store.close();

    const reopened = openStore(root);
    const org2 = makeService(reopened);
    expect(org2.getAgent(agent.id).status).toBe('disabled');

    const enabled = org2.setAgentStatus(agent.id, 'enabled');
    expect(enabled.status).toBe('enabled');
  });
});

describe('B1-2 拒绝非法引用与环', () => {
  it('拒绝自环（自己当自己的上级）', async () => {
    const root = makeRoot('self');
    const store = openStore(root);
    const org = makeService(store);
    const agent = await org.createAgent({ name: 'A' });

    await expect(
      org.updateAgent({ id: agent.id, name: 'A', managerId: agent.id }),
    ).rejects.toMatchObject({ code: 'invalid-input' });

    expect(org.getAgent(agent.id).managerId).toBeNull();
  });

  it('拒绝多节点环（A→B→C→A）', async () => {
    const root = makeRoot('cycle');
    const store = openStore(root);
    const org = makeService(store);
    const a = await org.createAgent({ name: 'A' });
    const b = await org.createAgent({ name: 'B', managerId: a.id });
    const c = await org.createAgent({ name: 'C', managerId: b.id });

    // 让 A 的上级成为 C → 形成 A→C→B→A 的环
    await expect(
      org.updateAgent({ id: a.id, name: 'A', managerId: c.id }),
    ).rejects.toMatchObject({ code: 'invalid-input' });

    // 原关系不变
    expect(org.getAgent(a.id).managerId).toBeNull();
    expect(org.getAgent(b.id).managerId).toBe(a.id);
    expect(org.getAgent(c.id).managerId).toBe(b.id);
    // 预览无环
    expect(org.snapshot().preview.hasCycle).toBe(false);
  });

  it('拒绝未知岗位/技能/上级引用', async () => {
    const root = makeRoot('unknown-ref');
    const store = openStore(root);
    const org = makeService(store);

    await expect(org.createAgent({ name: 'X', positionId: 'pos-nope' })).rejects.toMatchObject({
      code: 'invalid-input',
    });
    await expect(org.createAgent({ name: 'X', skillIds: ['skill-nope'] })).rejects.toMatchObject({
      code: 'invalid-input',
    });
    await expect(org.createAgent({ name: 'X', managerId: 'agent-nope' })).rejects.toMatchObject({
      code: 'invalid-input',
    });

    expect(org.listAgents()).toHaveLength(0);
  });

  it('拒绝未知或无效项目 ID', async () => {
    const root = makeRoot('unknown-project');
    const store = openStore(root);
    const org = makeService(store);

    await expect(
      org.createAgent({ name: 'X', projectName: '不存在的项目' }),
    ).rejects.toMatchObject({ code: 'invalid-input' });

    expect(org.listAgents()).toHaveLength(0);
  });

  it('允许跨项目组织关系保存，但关系不授予跨项目访问', async () => {
    const root = makeRoot('cross-project');
    const store = openStore(root);
    const org = makeService(store);

    const boss = await org.createAgent({ name: '项目A负责人', projectName: 'AI工作台' });
    const member = await org.createAgent({
      name: '项目B成员',
      projectName: 'AI协作档案工具',
      managerId: boss.id,
    });

    expect(member.managerId).toBe(boss.id);

    const snapshot = org.snapshot();
    const edge = snapshot.preview.edges.find((item) => item.agentId === member.id);
    expect(edge?.crossProject).toBe(true);
    // 无权限绑定、无执行面
    expect(snapshot.preview.permissionBindingActive).toBe(false);
    expect(snapshot.preview.note).toContain('不共享权限');
    // 跨项目关系不改变各自的 projectName
    expect(org.getAgent(member.id).projectName).toBe('AI协作档案工具');
    expect(org.getAgent(boss.id).projectName).toBe('AI工作台');
  });
});

describe('B1-3 被引用对象保守拒绝删除/停用', () => {
  it('岗位被 Agent 引用时拒绝删除，并说明引用方', async () => {
    const root = makeRoot('del-position');
    const store = openStore(root);
    const org = makeService(store);
    const position = org.createPosition({ name: '被引用岗位' });
    const agent = await org.createAgent({ name: '占用者', positionId: position.id });

    let error: OrgConfigError | null = null;
    try {
      org.deletePosition(position.id);
    } catch (caught) {
      error = caught as OrgConfigError;
    }
    expect(error?.code).toBe('reference-in-use');
    expect(error?.message).toContain('拒绝删除');
    expect(JSON.stringify(error?.detail)).toContain(agent.name);

    // 岗位仍在
    expect(org.listPositions()).toHaveLength(1);
    expect(org.getAgent(agent.id).positionId).toBe(position.id);
  });

  it('技能被 Agent 引用时拒绝删除', async () => {
    const root = makeRoot('del-skill');
    const store = openStore(root);
    const org = makeService(store);
    const skill = org.createSkill({ name: '被引用技能' });
    await org.createAgent({ name: '占用者', skillIds: [skill.id] });

    expect(() => org.deleteSkill(skill.id)).toThrow(OrgConfigError);
    expect(org.listSkills()).toHaveLength(1);
  });

  it('Agent 被引用为直属上级时拒绝停用与删除，并列出引用方', async () => {
    const root = makeRoot('del-manager');
    const store = openStore(root);
    const org = makeService(store);
    const boss = await org.createAgent({ name: '上级' });
    const member = await org.createAgent({ name: '下属', managerId: boss.id });

    let statusError: OrgConfigError | null = null;
    try {
      org.setAgentStatus(boss.id, 'disabled');
    } catch (caught) {
      statusError = caught as OrgConfigError;
    }
    expect(statusError?.code).toBe('reference-in-use');
    expect(JSON.stringify(statusError?.detail)).toContain(member.name);

    let deleteError: OrgConfigError | null = null;
    try {
      org.deleteAgent(boss.id);
    } catch (caught) {
      deleteError = caught as OrgConfigError;
    }
    expect(deleteError?.code).toBe('reference-in-use');

    // 都没被执行
    expect(org.getAgent(boss.id).status).toBe('enabled');
    expect(org.getAgent(member.id).managerId).toBe(boss.id);
  });

  it('无引用的配置可以删除，且删除持久化', async () => {
    const root = makeRoot('del-free');
    const store = openStore(root);
    const org = makeService(store);
    const position = org.createPosition({ name: '无引用岗位' });
    const skill = org.createSkill({ name: '无引用技能' });
    const agent = await org.createAgent({ name: '无引用 Agent' });

    org.deletePosition(position.id);
    org.deleteSkill(skill.id);
    org.deleteAgent(agent.id);

    expect(org.listPositions()).toHaveLength(0);
    expect(org.listSkills()).toHaveLength(0);
    expect(org.listAgents()).toHaveLength(0);

    store.close();
    const reopened = openStore(root);
    const org2 = makeService(reopened);
    expect(org2.listPositions()).toHaveLength(0);
    expect(org2.listSkills()).toHaveLength(0);
    expect(org2.listAgents()).toHaveLength(0);
  });
});

describe('B1-4 组织关系不改变权限（本包无权限面）', () => {
  it('快照明确标注仅配置、未接入执行/权限', async () => {
    const root = makeRoot('no-perm');
    const store = openStore(root);
    const org = makeService(store);
    await org.createAgent({ name: 'A' });

    const snapshot = org.snapshot();
    expect(snapshot.status.kind).toBe('config-only');
    expect(snapshot.status.label).toContain('尚未接入执行/权限授权');
    expect(snapshot.preview.permissionBindingActive).toBe(false);
    expect(snapshot.preview.note).toContain('只表示组织归属');
  });

  it('组织关系不产生任务、不触发模拟执行', async () => {
    const root = makeRoot('no-task');
    const store = openStore(root);
    const org = makeService(store);
    const boss = await org.createAgent({ name: 'A' });
    await org.createAgent({ name: 'B', managerId: boss.id });

    // 建组织配置不应产生任何任务
    expect(store.list()).toHaveLength(0);
  });
});

describe('B1-5 写失败不落库、不部分提交', () => {
  it('注入写失败时创建被拒绝且不留记录；解除后可成功', async () => {
    const root = makeRoot('write-fail');
    const store = openStore(root);

    const failing = makeService(store, { simulateWriteFailure: true });
    await expect(failing.createAgent({ name: '不应保存' })).rejects.toMatchObject({
      code: 'write-failed',
    });
    expect(failing.listAgents()).toHaveLength(0);

    // 解除故障（新服务实例，同一库）后同一操作可成功
    const ok = makeService(store);
    const saved = await ok.createAgent({ name: '应保存' });
    expect(ok.getAgent(saved.id).name).toBe('应保存');
  });

  it('写失败时岗位/技能也不落库', () => {
    const root = makeRoot('write-fail-2');
    const store = openStore(root);
    const failing = makeService(store, { simulateWriteFailure: true });

    expect(() => failing.createPosition({ name: '不应保存岗位' })).toThrow(OrgConfigError);
    expect(() => failing.createSkill({ name: '不应保存技能' })).toThrow(OrgConfigError);
    expect(failing.listPositions()).toHaveLength(0);
    expect(failing.listSkills()).toHaveLength(0);
  });

  it('校验失败时既有配置完全不变', async () => {
    const root = makeRoot('validate-atomic');
    const store = openStore(root);
    const org = makeService(store);
    const agent = await org.createAgent({ name: '原有' });
    const before = org.listAgents();

    await expect(
      org.updateAgent({ id: agent.id, name: '改坏', positionId: 'pos-nope' }),
    ).rejects.toMatchObject({ code: 'invalid-input' });

    expect(org.listAgents()).toEqual(before);
  });
});

describe('B1 示例模板', () => {
  it('播种示例模板并标注 isTemplate；不代表已获批岗位', () => {
    const root = makeRoot('seed');
    const store = openStore(root);

    // B1-R2 起：只有「本次确实新建库」才播种，因此显式传 freshDatabase
    const seeded = seedSampleTemplates(store.database, { freshDatabase: true });
    expect(seeded.positions).toBeGreaterThan(0);
    expect(seeded.skills).toBeGreaterThan(0);

    const org = makeService(store);
    const positions = org.listPositions();
    expect(positions.every((item) => item.isTemplate)).toBe(true);
    expect(positions.some((item) => item.name.includes('示例'))).toBe(true);

    const skills = org.listSkills();
    expect(skills.every((item) => item.isTemplate)).toBe(true);

    // 二次播种不应重复插入
    const again = seedSampleTemplates(store.database);
    expect(again.positions).toBe(0);
    expect(again.skills).toBe(0);
  });
});
