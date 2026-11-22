import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CardSettingsService } from '../../src/main/cards/card-settings';
import { GrantStore } from '../../src/main/security/grants';
import { OrgConfigService } from '../../src/main/org/org-service';
import { buildManagedRegistry } from '../../src/main/security/managed-registry';
import { PrincipalRegistry } from '../../src/main/security/principal';
import { TextBroker } from '../../src/main/security/text-broker';
import { TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-C3 定向单测：相关项目引用 IPC（**仅 Owner**）。
 *
 * 沿用 C1 已验证的方式：mock 只是 electron 的 ipcMain 注册容器，
 * 调用的是产品代码里**真实的 `registerIpc()`**，因此验证的是真实 handler 的
 * 身份判定与参数校验，而不是靠界面隐藏按钮。
 *
 * 覆盖：Owner 可读/增/删；Agent 与未绑定通道被拒绝（unauthorized）且无副作用；
 * 畸形参数被拒（invalid-input）；store 不可用时报错；孤儿引用可经 IPC 删除；
 * 重复新增返回 conflict 且不产生第二条。
 */

const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) => {
      handlers.set(channel, handler);
    },
  },
}));

const OWNER_WC = 701;
const AGENT_WC = 702;
const STRANGER_WC = 703;

let root: string;
let taskStore: TaskStore;
let cards: CardSettingsService | null;
let principals: PrincipalRegistry;
let org: OrgConfigService;
let broker: TextBroker;
let grants: GrantStore;
let knownProjects: string[];

function invoke(channel: string, arg: unknown, senderId: number) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`channel not registered: ${channel}`);
  return handler({ sender: { id: senderId } }, arg);
}

beforeEach(async () => {
  handlers.clear();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-c3-ipc-'));
  const archive = path.join(root, 'archive');
  fs.mkdirSync(path.join(archive, '02-项目档案', 'Alpha'), { recursive: true });
  fs.writeFileSync(path.join(archive, '02-项目档案', 'Alpha', '00-项目入口.md'), '# Alpha\n', 'utf8');

  taskStore = new TaskStore({ dataRoot: root });
  taskStore.open();

  const db = taskStore.database;
  grants = new GrantStore(db);
  principals = new PrincipalRegistry();
  knownProjects = ['Alpha', 'Beta', 'Gamma'];
  org = new OrgConfigService(db, { knownProjects: async () => knownProjects });
  cards = new CardSettingsService(db, { knownProjects: async () => knownProjects });
  broker = new TextBroker({
    archiveRoot: archive,
    grants,
    managed: async () => buildManagedRegistry([]),
  });

  const { registerIpc } = await import('../../src/main/ipc');
  registerIpc(
    {} as never,
    () => ({ isDestroyed: () => false, webContents: { id: OWNER_WC } }) as never,
    '0.0.0-c3',
    {} as never,
    () => org,
    {
      principals,
      grants: () => grants,
      broker: () => broker,
      cards: () => cards,
      lookupAgent: async () => ({ status: 'enabled' }),
    },
  );

  principals.registerOwner(OWNER_WC);
});

afterEach(() => {
  try {
    if (taskStore?.isOpen) taskStore.close();
  } catch {
    /* closed */
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const LINK_CHANNELS = ['cards:links', 'cards:link-add', 'cards:link-remove'] as const;

describe('C3-6 Owner 可读 / 增 / 删相关项目引用', () => {
  it('Owner 初始读取为空列表（成功读回，区别于未读）', async () => {
    const response = (await invoke('cards:links', undefined, OWNER_WC)) as {
      ok: boolean;
      data?: { links: unknown[] };
    };
    expect(response.ok).toBe(true);
    expect(response.data?.links).toEqual([]);
  });

  it('Owner 新增后读回，反向新增返回 conflict', async () => {
    const added = (await invoke(
      'cards:link-add',
      { projectName: 'Alpha', relatedName: 'Beta' },
      OWNER_WC,
    )) as { ok: boolean; data?: { projectName: string; relatedName: string } };
    expect(added.ok).toBe(true);
    expect(added.data).toMatchObject({ projectName: 'Alpha', relatedName: 'Beta' });

    const list = (await invoke('cards:links', undefined, OWNER_WC)) as {
      ok: boolean;
      data?: { links: { projectName: string; relatedName: string }[] };
    };
    expect(list.data?.links).toHaveLength(1);

    const reverse = (await invoke(
      'cards:link-add',
      { projectName: 'Beta', relatedName: 'Alpha' },
      OWNER_WC,
    )) as { ok: boolean; error?: { code: string } };
    expect(reverse.ok).toBe(false);
    expect(reverse.error?.code).toBe('conflict');
    expect(cards!.listLinks()).toHaveLength(1);
  });

  it('Owner 删除后读回为空，删除不存在的对是幂等空操作', async () => {
    await invoke('cards:link-add', { projectName: 'Alpha', relatedName: 'Beta' }, OWNER_WC);
    const removed = (await invoke(
      'cards:link-remove',
      { projectName: 'Beta', relatedName: 'Alpha' },
      OWNER_WC,
    )) as { ok: boolean; data?: { removed: unknown } };
    expect(removed.ok).toBe(true);
    expect(removed.data?.removed).not.toBeNull();

    const noop = (await invoke(
      'cards:link-remove',
      { projectName: 'Gamma', relatedName: 'Alpha' },
      OWNER_WC,
    )) as { ok: boolean; data?: { removed: unknown } };
    expect(noop.ok).toBe(true);
    expect(noop.data?.removed).toBeNull();
  });

  it('孤儿引用可经 IPC 删除（删除不校验 knownProjects）', async () => {
    await invoke('cards:link-add', { projectName: 'Alpha', relatedName: 'Beta' }, OWNER_WC);
    // 模拟 Beta 移出索引
    knownProjects = ['Alpha', 'Gamma'];
    const removed = (await invoke(
      'cards:link-remove',
      { projectName: 'Alpha', relatedName: 'Beta' },
      OWNER_WC,
    )) as { ok: boolean; data?: { removed: unknown } };
    expect(removed.ok).toBe(true);
    expect(removed.data?.removed).not.toBeNull();
  });
});

describe('C3-7 拒绝：自引用 / 未知项目 / 畸形参数', () => {
  it('自引用返回 invalid-input，不落库', async () => {
    const response = (await invoke(
      'cards:link-add',
      { projectName: 'Alpha', relatedName: 'Alpha' },
      OWNER_WC,
    )) as { ok: boolean; error?: { code: string } };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('invalid-input');
    expect(cards!.listLinks()).toEqual([]);
  });

  it('未知项目返回 not-found，不落库', async () => {
    const response = (await invoke(
      'cards:link-add',
      { projectName: 'Alpha', relatedName: 'Ghost' },
      OWNER_WC,
    )) as { ok: boolean; error?: { code: string } };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('not-found');
    expect(cards!.listLinks()).toEqual([]);
  });

  it.each([
    ['空 projectName', { projectName: '', relatedName: 'Beta' }],
    ['空 relatedName', { projectName: 'Alpha', relatedName: '   ' }],
    ['非字符串', { projectName: 1, relatedName: 'Beta' }],
    ['缺字段', {}],
  ])('畸形参数（%s）在 IPC 层被拒绝为 invalid-input', async (_label, payload) => {
    const response = (await invoke('cards:link-add', payload, OWNER_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('invalid-input');
    expect(cards!.listLinks()).toEqual([]);
  });
});

describe('C3-8 仅 Owner：Agent 与未绑定通道一律拒绝且无副作用', () => {
  it.each(LINK_CHANNELS)('Agent 通道调用 %s 被拒绝（unauthorized）', async (channel) => {
    const agent = await org.createAgent({ name: 'Agent-C3' });
    principals.bindAgent(AGENT_WC, agent.id);

    const response = (await invoke(
      channel,
      { projectName: 'Alpha', relatedName: 'Beta' },
      AGENT_WC,
    )) as { ok: boolean; error?: { code: string } };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('unauthorized');
    // 未产生任何写入
    expect(cards!.listLinks()).toEqual([]);
  });

  it.each(LINK_CHANNELS)('未绑定通道调用 %s 同样被拒绝', async (channel) => {
    const response = (await invoke(
      channel,
      { projectName: 'Alpha', relatedName: 'Beta' },
      STRANGER_WC,
    )) as { ok: boolean; error?: { code: string } };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('unauthorized');
  });

  it('Agent 无法覆盖 Owner 已保存的引用', async () => {
    await invoke('cards:link-add', { projectName: 'Alpha', relatedName: 'Beta' }, OWNER_WC);
    const before = cards!.listLinks();

    const agent = await org.createAgent({ name: 'Agent-C3-2' });
    principals.bindAgent(AGENT_WC, agent.id);
    await invoke('cards:link-remove', { projectName: 'Alpha', relatedName: 'Beta' }, AGENT_WC);
    await invoke('cards:link-add', { projectName: 'Alpha', relatedName: 'Gamma' }, AGENT_WC);

    expect(cards!.listLinks()).toEqual(before);
  });
});

describe('C3-9 store 不可用时报错', () => {
  it('cards 返回 null 时三条通道都失败为 store-unavailable', async () => {
    const saved = cards;
    cards = null;
    try {
      for (const channel of LINK_CHANNELS) {
        const response = (await invoke(
          channel,
          { projectName: 'Alpha', relatedName: 'Beta' },
          OWNER_WC,
        )) as { ok: boolean; error?: { code: string } };
        expect(response.ok).toBe(false);
        expect(response.error?.code).toBe('store-unavailable');
      }
    } finally {
      cards = saved;
    }
  });
});
