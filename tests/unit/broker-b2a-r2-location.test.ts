import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ArchiveService } from '../../src/main/archive/archive-service';
import { GrantStore } from '../../src/main/security/grants';
import { buildManagedRegistry } from '../../src/main/security/managed-registry';
import { BrokerError, type TextBroker } from '../../src/main/security/text-broker';
import { TextBroker as Broker } from '../../src/main/security/text-broker';
import { writeFixture } from './helpers/b2a-fixtures';

/**
 * M2-B2A-R2：三项新确认缺陷的回归。
 *
 *  1. 跨项目移动后旧项目 grant 仍可读 → 必须拒绝；
 *  2. 对象移出档案根、旧路径为根外 junction，realpath 时窗取根内字符串 → 必须拒绝；
 *  3. list 验证句柄关闭后按可替换路径取 metadata → 不得返回受限 metadata。
 *
 * 所有夹具都在临时合成根内，不触碰真实档案或真实 99。
 */

const AGENT = 'agent-a';
const P = '02-项目档案';

let root: string;
let archiveRoot: string;
let db: DatabaseSync;
let grants: GrantStore;
let broker: TextBroker;
let service: ArchiveService;
let hooks: Record<string, unknown>;

async function rebuild(): Promise<void> {
  // 每次按最新索引重建登记表（模拟生产：registry 每次从索引 docs 重建）
  const index = await service.ensureIndex();
  broker = new Broker({
    archiveRoot,
    grants,
    managed: async () => buildManagedRegistry(index.docs),
    hooks: hooks as never,
  });
}

async function freshService(): Promise<void> {
  service = new ArchiveService(archiveRoot);
  await service.ensureIndex();
  await rebuild();
}

function allow(resource: string, action: 'list' | 'read' = 'read', project = 'A') {
  return grants.upsert({ agentId: AGENT, projectName: project, action, resource, effect: 'allow' });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b2a-r2-'));
  archiveRoot = path.join(root, 'archive');
  hooks = {};
  db = new DatabaseSync(path.join(root, 'rt.sqlite3'));
  grants = new GrantStore(db);
});

afterEach(() => {
  try {
    db.close();
  } catch {
    /* closed */
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('R2-1 跨项目移动：旧项目 grant 不得读取当前位于别处的对象', () => {
  it('对象移到 ProjectB 且旧路径为 junction → 拒绝且无 B_PROJECT_PRIVATE_SECRET', async () => {
    // ProjectA/sub/doc.md 与 ProjectB/other.md
    writeFixture(archiveRoot, `${P}/A/sub/doc.md`, '# A DOC\nSAFE_A\n');
    writeFixture(archiveRoot, `${P}/B/other.md`, '# B OTHER\nSAFE_B\n');
    await freshService();

    // 只给 ProjectA 的旧 relPath 授权
    allow(`${P}/A/sub/doc.md`);

    // 把 A/sub 物理移到 B/moved，写入私密内容，旧路径设为 junction
    const aSub = path.join(archiveRoot, ...`${P}/A/sub`.split('/'));
    const moved = path.join(archiveRoot, ...`${P}/B/moved`.split('/'));
    fs.renameSync(aSub, moved);
    fs.writeFileSync(path.join(moved, 'doc.md'), '# B PRIVATE\nB_PROJECT_PRIVATE_SECRET\n', 'utf8');
    fs.symlinkSync(moved, aSub, 'junction');

    // registry 基于旧索引（scan-time），broker 必须靠位置证明拒绝
    await rebuild();

    let error: unknown = null;
    try {
      await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'A',
        resource: `${P}/A/sub/doc.md`,
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BrokerError);
    expect(JSON.stringify(error)).not.toContain('B_PROJECT_PRIVATE_SECRET');
    expect(JSON.stringify(error)).not.toContain('SAFE_A');
  });

  it('未移动的 ProjectA 文档在 allow 下仍可读（正例）', async () => {
    writeFixture(archiveRoot, `${P}/A/doc.md`, '# A DOC\nSAFE_A_DOC\n');
    await freshService();
    allow(`${P}/A/doc.md`);

    const result = await broker.read({
      agentId: AGENT,
      action: 'read',
      projectName: 'A',
      resource: `${P}/A/doc.md`,
    });
    expect(result.status).toBe('ok');
    if (result.status === 'ok' && result.action === 'read') {
      expect(result.text).toContain('SAFE_A_DOC');
    }
  });
});

describe('R2-2 档案根外对象：根外 junction 必须拒绝', () => {
  it('对象移出档案根、旧路径为根外 junction → 拒绝且无 OUTSIDE_ONLY_SECRET', async () => {
    writeFixture(archiveRoot, `${P}/A/doc.md`, '# A\nSAFE_IN_ROOT\n');
    await freshService();
    allow(`${P}/A/doc.md`);

    // 把对象移到档案根外，并写入 secret
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const docPath = path.join(archiveRoot, ...`${P}/A/doc.md`.split('/'));
    const outsideFile = path.join(outsideDir, 'doc.md');
    fs.renameSync(docPath, outsideFile);
    fs.writeFileSync(outsideFile, '# OUTSIDE\nOUTSIDE_ONLY_SECRET\n', 'utf8');
    // 旧路径变成指向根外目录的 junction（先移除已存在的 A 目录）
    const aDir = path.join(archiveRoot, ...`${P}/A`.split('/'));
    fs.rmSync(aDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, aDir, 'junction');

    await rebuild();

    let error: unknown = null;
    try {
      await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'A',
        resource: `${P}/A/doc.md`,
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BrokerError);
    // 拒绝理由必须指向重解析点 / 根外，而不是"恰好没找到"
    const detail = JSON.stringify((error as BrokerError).detail ?? {});
    expect(detail).toMatch(/reparse-point|outside-root|chain-changed/);
    expect(JSON.stringify(error)).not.toContain('OUTSIDE_ONLY_SECRET');
  });

  it('beforeOpen 把安全目录换成根外 junction → 拒绝（身份/链锚定生效）', async () => {
    writeFixture(archiveRoot, `${P}/A/sub/doc.md`, '# A\nSAFE_SUB\n');
    await freshService();
    allow(`${P}/A/sub/doc.md`);

    const outsideDir = path.join(root, 'outside2');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'doc.md'), '# OUT\nOUTSIDE_ABA_SECRET\n', 'utf8');

    const victim = path.join(archiveRoot, ...`${P}/A/sub`.split('/'));
    let swapped = false;
    (hooks as { beforeOpen?: () => void }).beforeOpen = () => {
      if (swapped) return;
      swapped = true;
      fs.rmSync(victim, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, victim, 'junction');
    };

    await rebuild();

    let error: unknown = null;
    try {
      await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'A',
        resource: `${P}/A/sub/doc.md`,
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BrokerError);
    expect(JSON.stringify(error)).not.toContain('OUTSIDE_ABA_SECRET');
  });
});

describe('R2-3 list metadata 必须来自同一个已验证句柄', () => {
  it('list 组装前把父目录换成 04-推广 junction → 不返回该条与受限 metadata', async () => {
    writeFixture(archiveRoot, `${P}/A/alias/old.md`, '# Cached\nSAFE_CACHED_CONTENT\n');
    writeFixture(archiveRoot, '04-推广/old.md', '# PROMO\nPROMO_METADATA_SECRET\n');
    await freshService();

    allow('*', 'list', 'A');
    allow(`${P}/A/alias/old.md`);

    const before = await broker.list({ agentId: AGENT, action: 'list', projectName: 'A' });
    expect(before.status).toBe('ok');

    // 在 list 组装条目之前把 alias 换成指向 04-推广 的 junction
    const aliasDir = path.join(archiveRoot, ...`${P}/A/alias`.split('/'));
    (hooks as { beforeListStat?: () => void }).beforeListStat = () => {
      if (!fs.existsSync(aliasDir)) return;
      fs.rmSync(aliasDir, { recursive: true, force: true });
      fs.symlinkSync(path.join(archiveRoot, '04-推广'), aliasDir, 'junction');
    };

    // M2-B2A-R4：路径在 list 期间被换成受限目录 → 句柄归属证明失败（identity-mismatch），
    // 属于"证明基础设施/结论无效"，必须**整次 list 明确拒绝**，不得返回 ok 空/部分列表。
    let error: unknown = null;
    try {
      await broker.list({ agentId: AGENT, action: 'list', projectName: 'A' });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BrokerError);
    // 明确拒绝：resource-mismatch（identity-mismatch）或 denied
    expect(['resource-mismatch', 'denied']).toContain((error as BrokerError).code);
    // 不得返回受限目标的任何 metadata 或正文
    const promoSize = fs.statSync(path.join(archiveRoot, '04-推广/old.md')).size;
    expect(JSON.stringify(error)).not.toContain(String(promoSize));
    expect(JSON.stringify(error)).not.toContain('PROMO_METADATA_SECRET');
  });

  it('合法条目的 bytes/mtime 来自同一已验证句柄', async () => {
    writeFixture(archiveRoot, `${P}/A/doc.md`, '# A\nSAFE_ONLY\n');
    await freshService();
    allow('*', 'list', 'A');
    allow(`${P}/A/doc.md`);

    const result = await broker.list({ agentId: AGENT, action: 'list', projectName: 'A' });
    expect(result.status).toBe('ok');
    if (result.status === 'ok' && result.action === 'list') {
      const entry = result.entries.find((e) => e.relPath === `${P}/A/doc.md`);
      expect(entry).toBeDefined();
      const actual = fs.statSync(path.join(archiveRoot, ...`${P}/A/doc.md`.split('/')));
      expect(entry!.bytes).toBe(actual.size);
    }
  });
});
