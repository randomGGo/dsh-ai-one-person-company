import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgConfigService } from '../../src/main/org/org-service';
import { TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-B1 R1 问题 4：**真实 IPC 路径**验证 skillIds 输入约定。
 *
 * 合同明确要求「不能只用 service 单测代替 IPC 检查」，因此这里：
 * - mock 掉 electron 的 ipcMain，只捕获 registerIpc 注册的真实 handler；
 * - 调用的是产品代码里真实的 `registerIpc()`；
 * - 通过 handler 的 sender 校验（正确 sender）到达真实 OrgConfigService；
 * - 断言数据库里的技能关系与返回的 UI 数据。
 */

const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) => {
      handlers.set(channel, handler);
    },
  },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

let roots: string[] = [];
let stores: TaskStore[] = [];
let org: OrgConfigService | null = null;
let registerIpc: AnyFn | null = null;

const MAIN_WINDOW = { isDestroyed: () => false, webContents: { id: 701 } };

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-b1r1-ipc-${tag}-`));
  roots.push(root);
  return root;
}

function invoke(channel: string, arg: unknown, senderId = 701) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`channel not registered: ${channel}`);
  return handler({ sender: { id: senderId } }, arg);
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
  org = null;
}

beforeEach(async () => {
  roots = [];
  stores = [];
  handlers.clear();
  if (!registerIpc) {
    const mod = await import('../../src/main/ipc');
    registerIpc = mod.registerIpc as unknown as AnyFn;
  }
  const store = new TaskStore({ dataRoot: makeRoot('main') });
  store.open();
  stores.push(store);
  org = new OrgConfigService(store.database, { knownProjects: async () => ['ProjectA'] });
  registerIpc(
    {} as never,
    () => MAIN_WINDOW as never,
    '0.0.0-test',
    {} as never,
    () => org,
  );
});

afterEach(cleanup);

describe('B1-R1-4 真实 IPC：畸形 skillIds 必须拒绝', () => {
  it('org:agent-update 收到字符串 skillIds 时拒绝，且不改变已有技能', async () => {
    const skill = org!.createSkill({ name: '保留技能' });
    const agent = await org!.createAgent({ name: 'ipc-agent', skillIds: [skill.id] });
    expect(org!.getAgent(agent.id).skillIds).toEqual([skill.id]);

    const response = (await invoke('org:agent-update', {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      projectName: agent.projectName,
      positionId: agent.positionId,
      managerId: agent.managerId,
      roleLabel: agent.roleLabel,
      skillIds: 'invalid-non-array',
    })) as { ok: boolean; error?: { code: string; message: string } };

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('invalid-input');
    // 既有技能关系必须保留（原缺陷会变成 []）
    expect(org!.getAgent(agent.id).skillIds).toEqual([skill.id]);
  });

  it.each([
    ['false', false],
    ['true', true],
    ['字符串', 'abc'],
    ['数字', 123],
    ['对象', { a: 1 }],
    ['null', null],
  ])('org:agent-update 拒绝畸形 skillIds：%s', async (_label, value) => {
    const skill = org!.createSkill({ name: '保留' });
    const agent = await org!.createAgent({ name: 'agent-x', skillIds: [skill.id] });

    const response = (await invoke('org:agent-update', {
      id: agent.id,
      name: agent.name,
      skillIds: value,
    })) as { ok: boolean; error?: { code: string } };

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('invalid-input');
    expect(org!.getAgent(agent.id).skillIds).toEqual([skill.id]);
  });

  it.each([
    ['false', false],
    ['字符串', 'abc'],
    ['对象', { a: 1 }],
  ])('org:agent-create 拒绝畸形 skillIds：%s', async (_label, value) => {
    const before = org!.listAgents().length;
    const response = (await invoke('org:agent-create', {
      name: 'new-agent',
      skillIds: value,
    })) as { ok: boolean; error?: { code: string } };

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('invalid-input');
    // 不得创建 Agent
    expect(org!.listAgents().length).toBe(before);
  });

  it('org:agent-update 接受合法数组', async () => {
    const a = org!.createSkill({ name: 'A' });
    const b = org!.createSkill({ name: 'B' });
    const agent = await org!.createAgent({ name: 'ok-agent', skillIds: [a.id] });

    const response = (await invoke('org:agent-update', {
      id: agent.id,
      name: 'ok-agent',
      skillIds: [b.id],
    })) as { ok: boolean; data?: { skillIds: string[] } };

    expect(response.ok).toBe(true);
    expect(response.data?.skillIds).toEqual([b.id]);
    expect(org!.getAgent(agent.id).skillIds).toEqual([b.id]);
  });

  it('org:agent-update 接受显式空数组（清空技能）', async () => {
    const skill = org!.createSkill({ name: 'A' });
    const agent = await org!.createAgent({ name: 'clear-agent', skillIds: [skill.id] });
    expect(org!.getAgent(agent.id).skillIds).toEqual([skill.id]);

    const response = (await invoke('org:agent-update', {
      id: agent.id,
      name: 'clear-agent',
      skillIds: [],
    })) as { ok: boolean; data?: { skillIds: string[] } };

    expect(response.ok).toBe(true);
    expect(response.data?.skillIds).toEqual([]);
    expect(org!.getAgent(agent.id).skillIds).toEqual([]);
  });

  it('org:agent-create 缺省 skillIds 时按空列表创建', async () => {
    const response = (await invoke('org:agent-create', {
      name: 'no-skills-agent',
    })) as { ok: boolean; data?: { skillIds: string[] } };

    expect(response.ok).toBe(true);
    expect(response.data?.skillIds).toEqual([]);
  });

  it('skillIds 数组内含非字符串项时拒绝', async () => {
    const agent = await org!.createAgent({ name: 'bad-items' });
    const response = (await invoke('org:agent-update', {
      id: agent.id,
      name: 'bad-items',
      skillIds: ['valid-looking', 42],
    })) as { ok: boolean; error?: { code: string } };

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('invalid-input');
  });
});

describe('B1-R1 保持已验证的 IPC 边界', () => {
  it('错误 sender 被拒绝且数据不变', async () => {
    const agent = await org!.createAgent({ name: 'sender-guard' });
    const response = (await invoke(
      'org:agent-update',
      { id: agent.id, name: 'should-not-apply' },
      999,
    )) as { ok: boolean; error?: { code: string } };

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('unauthorized');
    expect(org!.getAgent(agent.id).name).toBe('sender-guard');
  });

  it('未知技能引用仍被拒绝且保留原关系', async () => {
    const skill = org!.createSkill({ name: 'A' });
    const agent = await org!.createAgent({ name: 'unknown-skill', skillIds: [skill.id] });

    const response = (await invoke('org:agent-update', {
      id: agent.id,
      name: 'unknown-skill',
      skillIds: ['missing-skill'],
    })) as { ok: boolean; error?: { code: string } };

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('invalid-input');
    expect(org!.getAgent(agent.id).skillIds).toEqual([skill.id]);
  });

  it('org:snapshot 通过真实 IPC 返回无上级根节点', async () => {
    const a = await org!.createAgent({ name: 'RootA' });
    const b = await org!.createAgent({ name: 'MidB', managerId: a.id });
    await org!.createAgent({ name: 'LeafC', managerId: b.id });

    const response = (await invoke('org:snapshot', undefined)) as {
      ok: boolean;
      data?: { preview: { roots: { name: string }[]; hasCycle: boolean } };
    };

    expect(response.ok).toBe(true);
    expect(response.data?.preview.roots.map((r) => r.name)).toEqual(['RootA']);
    expect(response.data?.preview.hasCycle).toBe(false);
  });
});
