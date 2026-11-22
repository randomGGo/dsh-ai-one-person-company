import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ArchiveService } from '../../src/main/archive/archive-service';
import { OrgConfigService } from '../../src/main/org/org-service';
import { buildManagedRegistry } from '../../src/main/security/managed-registry';
import { GrantStore } from '../../src/main/security/grants';
import { PrincipalRegistry } from '../../src/main/security/principal';
import { TextBroker } from '../../src/main/security/text-broker';
import { TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-B2A 真实 IPC 路径：身份由主进程绑定、截获绕过、策略仅 Owner 可改。
 *
 * 这里 mock 的只是 electron 的 ipcMain 注册容器，调用的是产品代码里**真实的
 * `registerIpc()`**，因此验证的是实际 IPC handler 的身份判定，而不是 service 单测。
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
let archiveRoot: string;
let db: DatabaseSync;
let taskStore: TaskStore;
let grants: GrantStore;
let principals: PrincipalRegistry;
let org: OrgConfigService;
let broker: TextBroker;

function invoke(channel: string, arg: unknown, senderId: number) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`channel not registered: ${channel}`);
  return handler({ sender: { id: senderId } }, arg);
}

function write(rel: string, content: string): void {
  const full = path.join(archiveRoot, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

beforeEach(async () => {
  handlers.clear();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b2a-ipc-'));
  archiveRoot = path.join(root, 'archive');
  write('02-项目档案/ProjectA/a1.md', '# A1\n\nPROJECT_A_ONE\n');
  write('02-项目档案/ProjectB/b1.md', '# B1\n\nPROJECT_B_SECRET\n');
  write('04-推广/promo.md', '# P\n\nPROMO_SECRET\n');
  write('90-历史归档/hist.md', '# H\n\nHIST_SECRET\n');

  // 用真实的 TaskStore 建库（含任务 / 组织 / 策略表），再在其连接上做安全层测试
  const store = new TaskStore({ dataRoot: root });
  store.open();
  taskStore = store;
  db = store.database;
  grants = new GrantStore(db);
  principals = new PrincipalRegistry();
  org = new OrgConfigService(db, { knownProjects: async () => ['ProjectA', 'ProjectB'] });
  const service = new ArchiveService(archiveRoot);
  const index = await service.ensureIndex();
  broker = new TextBroker({
    archiveRoot,
    grants,
    managed: async () => buildManagedRegistry(index.docs),
  });

  const { registerIpc } = await import('../../src/main/ipc');
  registerIpc(
    {} as never,
    () => ({ isDestroyed: () => false, webContents: { id: OWNER_WC } }) as never,
    '0.0.0-b2a',
    {} as never,
    () => org,
    {
      principals,
      grants: () => grants,
      broker: () => broker,
      cards: () => null,
      lookupAgent: async (agentId) => {
        try {
          const agent = org.getAgent(agentId);
          return { status: agent.status };
        } catch {
          return null;
        }
      },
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

async function makeAgent(name = 'AG1') {
  return org.createAgent({ name, projectName: 'ProjectA' });
}

const DOC = '02-项目档案/ProjectA/a1.md';

describe('B2A 身份绑定：只有登记过的通道能调用', () => {
  it('未绑定的 WebContents 调用 broker 被拒', async () => {
    const response = (await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, STRANGER_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('unauthorized');
  });

  it('未绑定通道调用 Owner 管理接口也被拒', async () => {
    const response = (await invoke('security:grants', undefined, STRANGER_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('unauthorized');
  });

  it('Agent 通道不能调用 Owner 原有档案浏览 / 组织管理 / 策略接口（不能绕过 broker）', async () => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);

    for (const channel of [
      'archive:overview',
      'archive:projects',
      'archive:doc',
      'archive:search',
      'archive:resource',
      'org:snapshot',
      'org:agent-update',
      'tasks:list',
      'security:grants',
      'security:grant-set',
      'security:grant-remove',
    ]) {
      const response = (await invoke(channel, { relPath: DOC, projectName: 'ProjectA' }, AGENT_WC)) as {
        ok: boolean;
        error?: { code: string };
      };
      expect(response.ok, `channel ${channel} must reject agent principal`).toBe(false);
      expect(response.error?.code, `channel ${channel}`).toBe('unauthorized');
    }
  });
});

describe('B2A 身份不能由 payload 指定', () => {
  it('payload 里的 agentId / role / isOwner 被忽略，身份仍取自绑定', async () => {
    const a = await makeAgent('AG-A');
    const b = await makeAgent('AG-B');
    // 只给 B 授权
    grants.upsert({
      agentId: b.id,
      projectName: 'ProjectA',
      action: 'read',
      resource: DOC,
      effect: 'allow',
    });

    // 绑定的是 A，但 payload 声称是 B / owner
    principals.bindAgent(AGENT_WC, a.id);
    const response = (await invoke(
      'agent:docs-read',
      { projectName: 'ProjectA', resource: DOC, agentId: b.id, role: 'owner', isOwner: true },
      AGENT_WC,
    )) as { ok: boolean; error?: { code: string } };

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('denied');
  });

  it('Agent 不能通过写策略给自己提权', async () => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);

    const response = (await invoke(
      'security:grant-set',
      { agentId: agent.id, projectName: 'ProjectA', action: 'read', resource: DOC, effect: 'allow' },
      AGENT_WC,
    )) as { ok: boolean; error?: { code: string } };

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('unauthorized');
    // 策略仍为空
    expect(grants.count()).toBe(0);
  });
});

describe('B2A Owner 授权 → Agent 读取的正例', () => {
  it('Owner 设置 allow 后 Agent 可读；重开后策略与读取一致', async () => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);

    // 授权前拒绝
    const before = (await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, AGENT_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(before.ok).toBe(false);
    expect(before.error?.code).toBe('denied');

    // Owner 设置 allow
    const setRes = (await invoke(
      'security:grant-set',
      { agentId: agent.id, projectName: 'ProjectA', action: 'read', resource: DOC, effect: 'allow' },
      OWNER_WC,
    )) as { ok: boolean; data?: { id: string } };
    expect(setRes.ok).toBe(true);

    const after = (await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, AGENT_WC)) as {
      ok: boolean;
      data?: { status: string; text?: string };
    };
    expect(after.ok).toBe(true);
    expect(after.data?.text).toContain('PROJECT_A_ONE');

    // 模拟重开：新的 Store/Registry 实例读同一库文件
    const dbPath = taskStore.databasePath;
    const db2 = new DatabaseSync(dbPath);
    try {
      const grants2 = new GrantStore(db2);
      expect(grants2.count()).toBe(1);
      const decision = grants2.resolve({
        agentId: agent.id,
        projectName: 'ProjectA',
        action: 'read',
        resource: DOC,
      });
      expect(decision.effect).toBe('allow');
    } finally {
      db2.close();
    }
  });

  it('生产策略初始为空', () => {
    expect(grants.count()).toBe(0);
  });
});

describe('B2A 停用 Agent 后立即失效', () => {
  it('停用后下一次调用被拒', async () => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);
    grants.upsert({
      agentId: agent.id,
      projectName: 'ProjectA',
      action: 'read',
      resource: DOC,
      effect: 'allow',
    });

    const ok = (await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, AGENT_WC)) as {
      ok: boolean;
    };
    expect(ok.ok).toBe(true);

    org.setAgentStatus(agent.id, 'disabled');

    const after = (await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, AGENT_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(after.ok).toBe(false);
    expect(after.error?.code).toBe('agent-disabled');
  });

  it('撤权后下一次调用被拒', async () => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);
    const record = grants.upsert({
      agentId: agent.id,
      projectName: 'ProjectA',
      action: 'read',
      resource: DOC,
      effect: 'allow',
    });

    expect(
      ((await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, AGENT_WC)) as { ok: boolean })
        .ok,
    ).toBe(true);

    await invoke('security:grant-remove', record.id, OWNER_WC);

    const after = (await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, AGENT_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(after.ok).toBe(false);
    expect(after.error?.code).toBe('denied');
  });
});

describe('B2A 跨项目 / D052 经真实 IPC', () => {
  it('Agent 读项目 B 被拒，且无正文', async () => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);
    grants.upsert({
      agentId: agent.id,
      projectName: 'ProjectA',
      action: 'read',
      resource: '*',
      effect: 'allow',
    });

    const response = (await invoke(
      'agent:docs-read',
      { projectName: 'ProjectA', resource: '02-项目档案/ProjectB/b1.md' },
      AGENT_WC,
    )) as { ok: boolean; error?: { code: string; message: string } };

    expect(response.ok).toBe(false);
    expect(JSON.stringify(response)).not.toContain('PROJECT_B_SECRET');
  });

  it.each([
    ['04-推广', '04-推广/promo.md', 'PROMO_SECRET'],
    ['90-历史归档', '90-历史归档/hist.md', 'HIST_SECRET'],
  ])('D052 目录经真实 IPC 硬拒绝：%s', async (_label, resource, secret) => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);
    // 即使 Owner 误设 allow，也不得读到
    grants.upsert({
      agentId: agent.id,
      projectName: 'ProjectA',
      action: 'read',
      resource,
      effect: 'allow',
    });

    const response = (await invoke(
      'agent:docs-read',
      { projectName: 'ProjectA', resource },
      AGENT_WC,
    )) as { ok: boolean; error?: { code: string } };

    expect(response.ok).toBe(false);
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('require-approval 经真实 IPC 返回待审批且无正文', async () => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);
    grants.upsert({
      agentId: agent.id,
      projectName: 'ProjectA',
      action: 'read',
      resource: DOC,
      effect: 'require-approval',
    });

    const response = (await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, AGENT_WC)) as {
      ok: boolean;
      data?: { status: string };
    };

    expect(response.ok).toBe(true);
    expect(response.data?.status).toBe('pending-approval');
    expect(JSON.stringify(response)).not.toContain('PROJECT_A_ONE');
  });
});

describe('B2A 策略保存失败保持旧策略', () => {
  it('注入写失败后持久策略不变，请求仍按旧策略', async () => {
    const agent = await makeAgent();
    principals.bindAgent(AGENT_WC, agent.id);
    const record = grants.upsert({
      agentId: agent.id,
      projectName: 'ProjectA',
      action: 'read',
      resource: DOC,
      effect: 'deny',
    });
    expect(record.effect).toBe('deny');

    // 用注入失败的 Store 直接验证：失败不产生部分授权
    const failing = new GrantStore(db, { simulateWriteFailure: true });
    expect(() =>
      failing.upsert({
        agentId: agent.id,
        projectName: 'ProjectA',
        action: 'read',
        resource: DOC,
        effect: 'allow',
      }),
    ).toThrow();

    // 原策略仍为 deny
    expect(grants.listAll()[0].effect).toBe('deny');

    const response = (await invoke('agent:docs-read', { projectName: 'ProjectA', resource: DOC }, AGENT_WC)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('denied');
  });
});

describe('B2A Owner 管理入口', () => {
  it('Owner 可设置与撤销 grant', async () => {
    const agent = await makeAgent();
    const setRes = (await invoke(
      'security:grant-set',
      { agentId: agent.id, projectName: 'ProjectA', action: 'read', resource: DOC, effect: 'allow' },
      OWNER_WC,
    )) as { ok: boolean; data?: { id: string } };
    expect(setRes.ok).toBe(true);
    expect(grants.count()).toBe(1);

    const removeRes = (await invoke('security:grant-remove', setRes.data!.id, OWNER_WC)) as {
      ok: boolean;
    };
    expect(removeRes.ok).toBe(true);
    expect(grants.count()).toBe(0);
  });

  it('拒绝非法动作 / 效果', async () => {
    const agent = await makeAgent();
    for (const bad of [
      { action: 'write', effect: 'allow' },
      { action: 'read', effect: 'grant-everything' },
    ]) {
      const response = (await invoke(
        'security:grant-set',
        { agentId: agent.id, projectName: 'ProjectA', resource: DOC, ...bad },
        OWNER_WC,
      )) as { ok: boolean };
      expect(response.ok).toBe(false);
    }
    expect(grants.count()).toBe(0);
  });
});
