import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GrantStore } from '../../src/main/security/grants';
import { BrokerError, type TextBroker } from '../../src/main/security/text-broker';
import { makeRealBroker, writeFixture } from './helpers/b2a-fixtures';

/**
 * B2A-R1 性质裁定：目录切换场景下的**保证强度**。
 *
 * B2A 初版按路径判定、再重解路径比对；复查用真实 ABA 切换证明这不成立。
 * 现在改为 identity-first：授权只依赖**已打开句柄**的身份，并要求该身份在纳管登记表中。
 *
 * 因此下面两个场景的语义是：
 *
 * 场景 A：打开**之前**把目录切成指向 04-推广 的 junction
 *   → 打开的句柄就是 04-推广 里的文件，其身份不在纳管表 → 拒绝。
 *
 * 场景 B：打开**之后**把目录切成指向 04-推广 的 junction
 *   → 句柄仍指向打开时的**安全对象**（且该身份在纳管表里）
 *   → 返回的是这个安全对象的内容，绝不是 04-推广 的内容。
 *
 * 两者的安全后果相同（不泄漏 D052 内容），机制不同：一个靠拒绝，一个靠对象绑定。
 */

let root: string;
let archiveRoot: string;
let db: DatabaseSync;
let grants: GrantStore;
let broker: TextBroker;
let hooks: {
  beforeOpen?: (ctx: { relPath: string }) => void | Promise<void>;
  afterOpen?: (ctx: { relPath: string; identityKey: string }) => void | Promise<void>;
  beforeRead?: (ctx: { relPath: string }) => void | Promise<void>;
};

const RESOURCE = '02-项目档案/ProjectA/sub/doc.md';

async function rebuild(): Promise<void> {
  const made = await makeRealBroker({ archiveRoot, grants, hooks });
  broker = made.broker;
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b2a-nature-'));
  archiveRoot = path.join(root, 'archive');
  writeFixture(archiveRoot, RESOURCE, '# doc\n\nSAFE_BEFORE_SWAP\n');
  writeFixture(archiveRoot, '04-推广/doc.md', '# promo\n\nPROMO_SENSITIVE\n');
  writeFixture(archiveRoot, '90-历史归档/doc.md', '# hist\n\nHIST_SENSITIVE\n');

  db = new DatabaseSync(path.join(root, 'rt.sqlite3'));
  grants = new GrantStore(db);
  grants.upsert({
    agentId: 'a',
    projectName: 'ProjectA',
    action: 'read',
    resource: '*',
    effect: 'allow',
  });
  hooks = {};
  await rebuild();
});

afterEach(() => {
  try {
    db.close();
  } catch {
    /* closed */
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('场景 A：打开前换成 junction → 对象不在纳管表，拒绝', () => {
  it('beforeOpen 换成指向 04-推广 的 junction：拒绝且错误中无 D052 正文', async () => {
    const victimDir = path.join(archiveRoot, '02-项目档案/ProjectA/sub');
    let swapped = false;
    hooks.beforeOpen = () => {
      if (swapped) return;
      swapped = true;
      fs.rmSync(victimDir, { recursive: true, force: true });
      fs.symlinkSync(path.join(archiveRoot, '04-推广'), victimDir, 'junction');
    };

    let error: unknown = null;
    try {
      await broker.read({
        agentId: 'a',
        action: 'read',
        projectName: 'ProjectA',
        resource: RESOURCE,
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BrokerError);
    // R3：句柄最终路径指向 04-推广 → 归属证明失败（denied / not-managed / resource-mismatch 均属明确拒绝）
    expect(['denied', 'not-managed', 'resource-mismatch']).toContain((error as BrokerError).code);
    expect(JSON.stringify(error)).not.toContain('PROMO_SENSITIVE');
    expect(JSON.stringify(error)).not.toContain('SAFE_BEFORE_SWAP');
  });
});

describe('场景 B：打开后换父目录 → 句柄仍绑定安全对象，不读 D052 内容', () => {
  it('afterOpen 换成指向 04-推广 的 junction：读到的仍是安全对象内容', async () => {
    const victimDir = path.join(archiveRoot, '02-项目档案/ProjectA/sub');
    let swapped = false;
    hooks.afterOpen = () => {
      if (swapped) return;
      swapped = true;
      fs.rmSync(victimDir, { recursive: true, force: true });
      fs.symlinkSync(path.join(archiveRoot, '04-推广'), victimDir, 'junction');
    };

    let text: string | null = null;
    let error: unknown = null;
    try {
      const result = await broker.read({
        agentId: 'a',
        action: 'read',
        projectName: 'ProjectA',
        resource: RESOURCE,
      });
      if (result.status === 'ok' && result.action === 'read') text = result.text;
      else error = result;
    } catch (caught) {
      error = caught;
    }

    // 无论拒绝还是成功，**都不能**返回 D052 内容
    expect(JSON.stringify({ text, error })).not.toContain('PROMO_SENSITIVE');

    if (text !== null) {
      // 成功路径必须是打开时那个安全对象
      expect(text).toContain('SAFE_BEFORE_SWAP');
    } else {
      expect(error).toBeInstanceOf(BrokerError);
    }
  });

  it('afterOpen 换成指向 90-历史归档 的 junction：同样不读受限内容', async () => {
    const victimDir = path.join(archiveRoot, '02-项目档案/ProjectA/sub');
    let swapped = false;
    hooks.afterOpen = () => {
      if (swapped) return;
      swapped = true;
      fs.rmSync(victimDir, { recursive: true, force: true });
      fs.symlinkSync(path.join(archiveRoot, '90-历史归档'), victimDir, 'junction');
    };

    let text: string | null = null;
    try {
      const result = await broker.read({
        agentId: 'a',
        action: 'read',
        projectName: 'ProjectA',
        resource: RESOURCE,
      });
      if (result.status === 'ok' && result.action === 'read') text = result.text;
    } catch {
      /* 拒绝也是可接受结果 */
    }

    if (text !== null) expect(text).not.toContain('HIST_SENSITIVE');
  });
});
