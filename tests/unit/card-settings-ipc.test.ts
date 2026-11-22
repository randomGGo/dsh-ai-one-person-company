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
 * M2-C1 定向安全单测：卡片显示设置**只由 Owner 管理**。
 *
 * 复用 B2A/R1-R3 已建立的 Owner/Agent 通道分离：卡片设置通道注册在 `handleOwner` 上，
 * 因此 Agent 通道调用一律 `unauthorized`。这里用**真实 `registerIpc()`** 验证，
 * 不是靠界面隐藏按钮，也不是只测 service。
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
let cards: CardSettingsService;
let principals: PrincipalRegistry;
let org: OrgConfigService;
let broker: TextBroker;
let grants: GrantStore;

function invoke(channel: string, arg: unknown, senderId: number) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`channel not registered: ${channel}`);
  return handler({ sender: { id: senderId } }, arg);
}

beforeEach(async () => {
  handlers.clear();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-c1-ipc-'));
  const archive = path.join(root, 'archive');
  fs.mkdirSync(path.join(archive, '02-项目档案', 'Alpha'), { recursive: true });
  fs.writeFileSync(path.join(archive, '02-项目档案', 'Alpha', '00-项目入口.md'), '# Alpha\n', 'utf8');

  taskStore = new TaskStore({ dataRoot: root });
  taskStore.open();

  const db = taskStore.database;
  grants = new GrantStore(db);
  principals = new PrincipalRegistry();
  org = new OrgConfigService(db, { knownProjects: async () => ['Alpha'] });
  cards = new CardSettingsService(db, { knownProjects: async () => ['Alpha'] });
  broker = new TextBroker({
    archiveRoot: archive,
    grants,
    managed: async () => buildManagedRegistry([]),
  });

  const { registerIpc } = await import('../../src/main/ipc');
  registerIpc(
    {} as never,
    () => ({ isDestroyed: () => false, webContents: { id: OWNER_WC } }) as never,
    '0.0.0-c1',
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

const CARD_CHANNELS = [
  'cards:settings',
  'cards:save-order',
  'cards:update',
  'cards:move',
  'cards:reset',
] as const;

describe('C1-7 卡片设置仅 Owner 可读写', () => {
  it('Owner 可读取（初始为空）', async () => {
    const response = (await invoke('cards:settings', undefined, OWNER_WC)) as {
      ok: boolean;
      data?: { settings: unknown[] };
    };
    expect(response.ok).toBe(true);
    expect(response.data?.settings).toEqual([]);
  });

  it('Owner 可保存顺序并读回', async () => {
    const saved = (await invoke('cards:save-order', { order: ['Alpha'], visible: { Alpha: true } }, OWNER_WC)) as {
      ok: boolean;
      data?: { settings: { projectName: string }[] };
    };
    expect(saved.ok).toBe(true);
    expect(saved.data?.settings.map((item) => item.projectName)).toEqual(['Alpha']);
  });

  it.each(CARD_CHANNELS)('Agent 通道调用 %s 被拒绝（unauthorized）', async (channel) => {
    const agent = await org.createAgent({ name: 'Agent-C1' });
    principals.bindAgent(AGENT_WC, agent.id);

    const response = (await invoke(channel, { order: ['Alpha'], projectName: 'Alpha', visible: true }, AGENT_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('unauthorized');
    // 未产生任何写入
    expect(cards.list()).toEqual([]);
  });

  it('未绑定通道调用同样被拒绝', async () => {
    const response = (await invoke('cards:settings', undefined, STRANGER_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('unauthorized');
  });

  it('Agent 无法覆盖 Owner 已保存的布局', async () => {
    await invoke('cards:save-order', { order: ['Alpha'], visible: { Alpha: true } }, OWNER_WC);
    const before = cards.list();

    const agent = await org.createAgent({ name: 'Agent-C1-2' });
    principals.bindAgent(AGENT_WC, agent.id);
    await invoke('cards:save-order', { order: [], visible: {} }, AGENT_WC);
    await invoke('cards:reset', undefined, AGENT_WC);

    expect(cards.list()).toEqual(before);
  });

  it('Owner 传入畸形参数被拒绝（不做归一化）', async () => {
    for (const payload of [
      { order: 'not-an-array' },
      { order: ['Alpha'], visible: { Alpha: 'yes' } },
      { order: ['Alpha'], visible: [] },
    ]) {
      const response = (await invoke('cards:save-order', payload, OWNER_WC)) as {
        ok: boolean;
        error?: { code: string };
      };
      expect(response.ok).toBe(false);
      expect(response.error?.code).toBe('invalid-input');
    }
    expect(cards.list()).toEqual([]);
  });
});
