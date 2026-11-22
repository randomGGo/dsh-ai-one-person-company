import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GrantStore } from '../../src/main/security/grants';
import { BrokerError, type TextBroker } from '../../src/main/security/text-broker';
import { makeRealBroker, writeFixture } from './helpers/b2a-fixtures';

/**
 * B2A broker 的基础行为回归（identity-first 版）。
 *
 * 纳管清单来自**真实档案索引**（ArchiveService），因此
 * 「04-推广 / 90-历史归档 / 99-杂项归档 不在纳管里」是产品真实行为。
 * 五项复查缺陷的专项回归见 broker-b2a-r1-boundaries.test.ts。
 */

let root: string;
let archiveRoot: string;
let db: DatabaseSync;
let grants: GrantStore;
let broker: TextBroker;
let hooks: {
  beforeOpen?: (ctx: { relPath: string }) => Promise<void> | void;
  afterOpen?: (ctx: { relPath: string; identityKey: string }) => Promise<void> | void;
  beforeRead?: (ctx: { relPath: string }) => Promise<void> | void;
};

const write = (rel: string, content: string) => writeFixture(archiveRoot, rel, content);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b2a-broker-'));
  archiveRoot = path.join(root, 'archive');
  write('02-项目档案/ProjectA/a1.md', '# A1\n\nPROJECT_A_ONE\n');
  write('02-项目档案/ProjectA/a2.md', '# A2\n\nPROJECT_A_TWO\n');
  write('02-项目档案/ProjectB/b1.md', '# B1\n\nPROJECT_B_SECRET\n');
  write('04-推广/promo.md', '# Promo\n\nPROMO_SECRET\n');
  write('04-推广/promo.png', 'PNG');
  write('90-历史归档/hist.md', '# Hist\n\nHISTORY_SECRET\n');
  write('99-杂项归档/secret.md', '# Secret\n\nNINETY_NINE_SECRET\n');

  const dbPath = path.join(root, 'runtime.sqlite3');
  db = new DatabaseSync(dbPath);
  grants = new GrantStore(db);
  hooks = {};
  // 用真实索引构建纳管登记表（异步，各用例内按需重建）
  broker = null as unknown as TextBroker;
});

/** 按需重建 broker（真实索引 + 纳管登记表） */
async function rebuild(): Promise<TextBroker> {
  const made = await makeRealBroker({ archiveRoot, grants, hooks });
  broker = made.broker;
  return broker;
}
afterEach(() => {
  try {
    db.close();
  } catch {
    /* already closed */
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const AGENT = 'agent-a';
const PROJECT = 'ProjectA';
const DOC = '02-项目档案/ProjectA/a1.md';

async function grantAllow(resource = DOC, action: 'list' | 'read' = 'read') {
  await rebuild();
  grants.upsert({ agentId: AGENT, projectName: PROJECT, action, resource, effect: 'allow' });
}

describe('B2A broker 正例：allow 后可列可读', () => {
  it('allow 的 read grant 能读到正文', async () => {
    await rebuild();
    await grantAllow();
    const result = await broker.read({ agentId: AGENT, action: 'read', projectName: PROJECT, resource: DOC });
    expect(result.status).toBe('ok');
    if (result.status === 'ok' && result.action === 'read') {
      expect(result.text).toContain('PROJECT_A_ONE');
      expect(result.relPath).toBe(DOC);
    }
  });

  it('list 需要 list grant，且只暴露 read 也被 allow 的文档', async () => {
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'list', resource: '*', effect: 'allow' });
    await rebuild();
    await grantAllow(DOC);
    const result = await broker.list({ agentId: AGENT, action: 'list', projectName: PROJECT });
    expect(result.status).toBe('ok');
    if (result.status === 'ok' && result.action === 'list') {
      // 只有 a1 同时有 read allow
      expect(result.entries.map((e) => e.relPath)).toEqual([DOC]);
    }
  });
});

describe('B2A 默认拒绝与待审批', () => {
  it('无策略时 read 拒绝且不返回正文', async () => {
    await rebuild();
    await expect(
      broker.read({ agentId: AGENT, action: 'read', projectName: PROJECT, resource: DOC }),
    ).rejects.toMatchObject({ code: 'denied' });
  });

  it('deny 策略同样拒绝', async () => {
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: DOC, effect: 'deny' });
    await expect(
      broker.read({ agentId: AGENT, action: 'read', projectName: PROJECT, resource: DOC }),
    ).rejects.toMatchObject({ code: 'denied' });
  });

  it('require-approval 返回待审批状态且不含正文', async () => {
    await rebuild();
    grants.upsert({
      agentId: AGENT,
      projectName: PROJECT,
      action: 'read',
      resource: DOC,
      effect: 'require-approval',
    });
    const result = await broker.read({
      agentId: AGENT,
      action: 'read',
      projectName: PROJECT,
      resource: DOC,
    });
    expect(result.status).toBe('pending-approval');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('PROJECT_A_ONE');
    expect(result).toHaveProperty('meta');
  });

  it('别的 Agent 的 allow 不生效', async () => {
    await rebuild();
    await grantAllow();
    await expect(
      broker.read({ agentId: 'agent-other', action: 'read', projectName: PROJECT, resource: DOC }),
    ).rejects.toMatchObject({ code: 'denied' });
  });
});

describe('B2A 跨项目与未知资源', () => {
  it('授权项目 A 后读项目 B 被拒（词法项目不匹配）', async () => {
    await rebuild();
    await grantAllow();
    await expect(
      broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: PROJECT,
        resource: '02-项目档案/ProjectB/b1.md',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('给 A 的 grant 不能用于 B 项目（策略按项目隔离）', async () => {
    await rebuild();
    grants.upsert({
      agentId: AGENT,
      projectName: 'ProjectB',
      action: 'read',
      resource: '02-项目档案/ProjectB/b1.md',
      effect: 'allow',
    });
    // 用 ProjectA 名义请求 B 的文档 → 词法项目不匹配
    await expect(
      broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: PROJECT,
        resource: '02-项目档案/ProjectB/b1.md',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('未知文档被拒且无正文', async () => {
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });
    let error: unknown = null;
    try {
      await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: PROJECT,
        resource: '02-项目档案/ProjectA/nope.md',
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BrokerError);
    expect(['not-managed', 'not-found']).toContain((error as BrokerError).code);
  });

  it('未知项目被拒', async () => {
    await rebuild();
    await expect(
      broker.list({ agentId: AGENT, action: 'list', projectName: 'NoSuchProject' }),
    ).rejects.toMatchObject({ code: 'not-found' });
  });

});
describe('B2A 路径逃逸与变体', () => {
  it.each([
    ['上跳', '../../04-推广/promo.md'],
    ['绝对路径', 'C:/Windows/win.ini'],
    ['前导斜杠', '/02-项目档案/ProjectA/a1.md'],
    ['反斜杠变体', '02-项目档案/ProjectA/../../04-推广/promo.md'],
    ['大小写变体', '02-项目档案/projecta/a1.md'],
  ])('拒绝路径变体：%s', async (_label, resource) => {
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });
    await expect(
      broker.read({ agentId: AGENT, action: 'read', projectName: PROJECT, resource }),
    ).rejects.toBeInstanceOf(BrokerError);
  });

  it('非 Markdown / 图片不被读（含 04-推广 的 png）', async () => {
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });
    await expect(
      broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: PROJECT,
        resource: '04-推广/promo.png',
      }),
    ).rejects.toBeInstanceOf(BrokerError);
  });
});

describe('B2A D052 硬拒绝：即使 grant 覆盖也拒', () => {
  it.each([
    ['04-推广 正文', '04-推广/promo.md'],
    ['90-历史归档 正文', '90-历史归档/hist.md'],
    ['99-杂项归档 正文', '99-杂项归档/secret.md'],
  ])('D052 拒绝 %s（即使策略为 allow、且项目名伪装）', async (_label, resource) => {
    // 即使给出这些目录的 allow（策略若被误用也不得放行）
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource, effect: 'allow' });
    await expect(
      broker.read({ agentId: AGENT, action: 'read', projectName: PROJECT, resource }),
    ).rejects.toBeInstanceOf(BrokerError);
  });

  it('list 不会把 D052 目录的文档列出来', async () => {
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'list', resource: '*', effect: 'allow' });
    // 造一个项目里指向 04-推广 的别名（junction），确认 list 也不会泄漏
    const junk = path.join(archiveRoot, '02-项目档案/ProjectA/alias');
    fs.symlinkSync(path.join(archiveRoot, '04-推广'), junk, 'junction');
    write('02-项目档案/ProjectA/alias/leak.md', '# leak\n\nLEAKED\n');

    const result = await broker.list({ agentId: AGENT, action: 'list', projectName: PROJECT });
    if (result.status === 'ok' && result.action === 'list') {
      expect(result.entries.map((e) => e.relPath)).not.toContain(
        '02-项目档案/ProjectA/alias/leak.md',
      );
    }
    fs.rmSync(junk, { recursive: false, force: true });
  });
});

describe('B2A junction / 别名：最终归属必须作用于实际对象', () => {
  it('项目 A 内的 junction 指向 04-推广 → read 被拒（realpath 命中 D052）', async () => {
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });
    const linkDir = path.join(archiveRoot, '02-项目档案/ProjectA/linkpromo');
    fs.symlinkSync(path.join(archiveRoot, '04-推广'), linkDir, 'junction');

    const resource = '02-项目档案/ProjectA/linkpromo/promo.md';
    await expect(
      broker.read({ agentId: AGENT, action: 'read', projectName: PROJECT, resource }),
    ).rejects.toBeInstanceOf(BrokerError);
    fs.rmSync(linkDir, { recursive: false, force: true });
  });

  it('项目 A 内的 junction 指向 90-历史归档 → read 被拒', async () => {
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });
    const linkDir = path.join(archiveRoot, '02-项目档案/ProjectA/linkhist');
    fs.symlinkSync(path.join(archiveRoot, '90-历史归档'), linkDir, 'junction');

    await expect(
      broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: PROJECT,
        resource: '02-项目档案/ProjectA/linkhist/hist.md',
      }),
    ).rejects.toBeInstanceOf(BrokerError);
    fs.rmSync(linkDir, { recursive: false, force: true });
  });

  it('项目 A 内的 junction 指向项目 B → read 被拒（跨项目）', async () => {
      await rebuild();
      grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });
      const linkDir = path.join(archiveRoot, '02-项目档案/ProjectA/linkb');
      fs.symlinkSync(path.join(archiveRoot, '02-项目档案/ProjectB'), linkDir, 'junction');

      let error: unknown = null;
      try {
        await broker.read({
          agentId: AGENT,
          action: 'read',
          projectName: PROJECT,
          resource: '02-项目档案/ProjectA/linkb/b1.md',
        });
      } catch (caught) {
        error = caught;
      }
      // 跨项目别名不纳管：先被 not-managed 拦下，或按项目归属 forbidden —— 两者都必须拒绝
      expect(error).toBeInstanceOf(BrokerError);
      expect(['not-managed', 'forbidden']).toContain((error as BrokerError).code);
      expect(JSON.stringify(error)).not.toContain('PROJECT_B_SECRET');
      fs.rmSync(linkDir, { recursive: false, force: true });
    });
});
describe('B2A 检查与打开之间的切换（确定性故障注入）', () => {
  it('beforeOpen 把目录换成指向 04-推广 的 junction → 拒绝，且不返回正文', async () => {
    const victimDir = path.join(archiveRoot, '02-项目档案/ProjectA/sub');
    write('02-项目档案/ProjectA/sub/doc.md', '# doc\n\nSAFE_BEFORE_SWAP\n');
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });

    const resource = '02-项目档案/ProjectA/sub/doc.md';

    let swapped = false;
    hooks.beforeOpen = () => {
      if (swapped) return;
      swapped = true;
      // 词法路径仍指向项目 A 的 sub，但把 sub 换成指向 04-推广 的 junction
      fs.rmSync(victimDir, { recursive: true, force: true });
      fs.symlinkSync(path.join(archiveRoot, '04-推广'), victimDir, 'junction');
      // 在 junction 目标里放同名文件，确保"若被穿透就能读到敏感内容"
      write('04-推广/doc.md', '# promo\n\nPROMO_AFTER_SWAP\n');
    };

    let error: unknown = null;
    try {
      const result = await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: PROJECT,
        resource,
      });
      expect(result.status).toBe('ok');
    } catch (caught) {
      error = caught;
    }

    // 词法路径检查发生在 open 之前，因此第一次通过；realpath/recheck 必须拦住
    expect(error).toBeInstanceOf(BrokerError);
    expect((error as BrokerError).code).toBeDefined();
    expect(JSON.stringify(error)).not.toContain('PROMO_AFTER_SWAP');

    fs.rmSync(victimDir, { recursive: false, force: true });
  });

  it('beforeOpen 换成指向项目 B 的 junction → 拒绝（跨项目）', async () => {
    const victimDir = path.join(archiveRoot, '02-项目档案/ProjectA/sub2');
    write('02-项目档案/ProjectA/sub2/doc.md', '# doc\n\nSAFE\n');
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });
    const resource = '02-项目档案/ProjectA/sub2/doc.md';

    let swapped = false;
    hooks.beforeOpen = () => {
      if (swapped) return;
      swapped = true;
      fs.rmSync(victimDir, { recursive: true, force: true });
      fs.symlinkSync(path.join(archiveRoot, '02-项目档案/ProjectB'), victimDir, 'junction');
      write('02-项目档案/ProjectB/doc.md', '# b\n\nPROJECT_B_AFTER_SWAP\n');
    };

    await expect(
      broker.read({ agentId: AGENT, action: 'read', projectName: PROJECT, resource }),
    ).rejects.toBeInstanceOf(BrokerError);

    fs.rmSync(victimDir, { recursive: false, force: true });
  });

  it('afterOpen 替换同名文件 → 句柄最终路径变化，fail closed 拒绝', async () => {
    // 打开时写入夹具并建索引
    write('02-项目档案/ProjectA/a2.md', '# A2\n\nPROJECT_A_TWO\n');
    await rebuild();
    grants.upsert({ agentId: AGENT, projectName: PROJECT, action: 'read', resource: '*', effect: 'allow' });
    const docPath = path.join(archiveRoot, '02-项目档案/ProjectA/a2.md');

    let swapped = false;
    hooks.afterOpen = () => {
      if (swapped) return;
      swapped = true;
      // 打开之后把同名文件替换成新对象（内容不同、身份不同）
      fs.rmSync(docPath, { force: true });
      fs.writeFileSync(docPath, '# replaced\n\nREPLACED_AFTER_OPEN\n', 'utf8');
    };

    // R3：句柄级归属证明。打开后替换同名文件会让该句柄的最终路径离开档案根
    // （NTFS 上表现为 $Extend\$Deleted），归属证明失败 → 明确拒绝。
    let error: unknown = null;
    try {
      await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: PROJECT,
        resource: '02-项目档案/ProjectA/a2.md',
      });
    } catch (caught) {
      error = caught;
    }

    expect(swapped).toBe(true);
    expect(error).toBeInstanceOf(BrokerError);
    expect(['denied', 'resource-mismatch']).toContain((error as BrokerError).code);
    // 绝不返回替换进来的内容，也不返回已脱离根的对象内容
    expect(JSON.stringify(error)).not.toContain('REPLACED_AFTER_OPEN');
    expect(JSON.stringify(error)).not.toContain('PROJECT_A_TWO');
  });
});
