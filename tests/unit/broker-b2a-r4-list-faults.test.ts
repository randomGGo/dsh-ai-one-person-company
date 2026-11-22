import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ArchiveService } from '../../src/main/archive/archive-service';
import { finalPathOfFd, resolveSystemPowershell } from '../../src/main/security/handle-path';
import { GrantStore } from '../../src/main/security/grants';
import { buildManagedRegistry } from '../../src/main/security/managed-registry';
import { BrokerError, TextBroker } from '../../src/main/security/text-broker';
import { writeFixture } from './helpers/b2a-fixtures';

/**
 * M2-B2A-R4：list 的故障语义。
 *
 * 修复点：R3 的 list 把所有 `LocationError` 静默跳过，导致 helper / root 句柄证明
 * 基础设施失效时仍可能返回 `ok` 的空列表或部分列表。现在区分：
 *
 * - 单文档问题（`not-found` / `not-a-file`）→ 过滤该条目，保留其余有效条目；
 * - 基础设施/证明故障（`helper-unavailable` / `root-unavailable` / `identity-mismatch` /
 *   `outside-root` / `hardlink-alias`）→ **整次 list 明确拒绝**，不返回部分 metadata。
 *
 * 全部断言针对具体错误规则，不把任意异常当作权限拒绝。
 * 夹具全部在临时合成根内；不访问真实档案、真实 99 或凭据。
 */

const AGENT = 'agent-a';
const P = '02-项目档案';
const DOC_A = `${P}/A/doc.md`;
const DOC_B = `${P}/A/second.md`;

let root: string;
let archiveRoot: string;
let db: DatabaseSync;
let grants: GrantStore;
let service: ArchiveService;
let registry: Awaited<ReturnType<typeof buildManagedRegistry>>;

function allow(resource: string, action: 'list' | 'read' = 'read', project = 'A') {
  return grants.upsert({ agentId: AGENT, projectName: project, action, resource, effect: 'allow' });
}

function makeBroker(options: { hooks?: Record<string, unknown>; finalPathOf?: (fd: number) => string } = {}) {
  return new TextBroker({
    archiveRoot,
    grants,
    managed: async () => registry,
    hooks: options.hooks as never,
    finalPathOf: options.finalPathOf,
  });
}

/** 授予项目 A 的 list，并给这两个文档 read allow（使其成为"可列安全条目"） */
function grantListable() {
  allow('*', 'list', 'A');
  allow(DOC_A);
  allow(DOC_B);
}

async function listOf(broker: TextBroker) {
  try {
    return { ok: true as const, result: await broker.list({ agentId: AGENT, action: 'list', projectName: 'A' }) };
  } catch (error) {
    return { ok: false as const, error };
  }
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b2a-r4-'));
  archiveRoot = path.join(root, 'archive');
  writeFixture(archiveRoot, DOC_A, '# A DOC\nSAFE_A\n');
  writeFixture(archiveRoot, DOC_B, '# SECOND\nSAFE_B\n');
  writeFixture(archiveRoot, `${P}/B/other.md`, '# B\nB_SECRET\n');
  writeFixture(archiveRoot, '04-推广/promo.md', '# PROMO\nPROMO_SECRET\n');

  db = new DatabaseSync(path.join(root, 'rt.sqlite3'));
  grants = new GrantStore(db);
  service = new ArchiveService(archiveRoot);
  const index = await service.ensureIndex();
  registry = buildManagedRegistry(index.docs);
});

afterEach(() => {
  try {
    db.close();
  } catch {
    /* closed */
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('R4-1 基础设施故障 → 整次 list 拒绝（不得返回 ok 空/部分结果）', () => {
  it('先有可列安全条目、随后 helper 故障 → 整次拒绝且无部分 metadata', async () => {
    grantListable();

    // 用计数注入：第一个条目走真实 helper 成功，第二个开始抛错。
    // 这样能证明"已有可列条目"之后遇到基础设施故障会整次拒绝，而不是返回部分列表。
    let calls = 0;
    const broker = makeBroker({
      finalPathOf: (fd: number) => {
        calls += 1;
        if (calls === 1) {
          // 第一个条目：真实 helper（需要在模块内取真实实现，见下方说明）
          return realFinalPath(fd);
        }
        throw new Error('synthetic helper failure after first entry');
      },
    });

    const outcome = await listOf(broker);
    expect(outcome.ok).toBe(false);
    const error = (outcome as { ok: false; error: unknown }).error;
    expect(error).toBeInstanceOf(BrokerError);
    // 必须是"证明基础设施不可用"这一类，而不是某个文档不存在
    expect((error as BrokerError).detail.rule).toBe('handle-path-unavailable');
    // 不得泄露任何正文或 metadata 片段
    expect(JSON.stringify(error)).not.toContain('SAFE_A');
    expect(JSON.stringify(error)).not.toContain('SAFE_B');
  });

  it('helper 返回空 → 整次 list 拒绝', async () => {
    grantListable();
    const broker = makeBroker({ finalPathOf: () => '' });

    const outcome = await listOf(broker);
    expect(outcome.ok).toBe(false);
    expect(((outcome as { ok: false; error: BrokerError }).error).detail.rule).toBe(
      'handle-path-unavailable',
    );
  });

  it('句柄最终路径在根外 → 整次 list 拒绝（不返回 ok 空列表）', async () => {
    grantListable();
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'doc.md'), '# OUT\nOUT_SECRET\n', 'utf8');

    const broker = makeBroker({ finalPathOf: () => path.join(outside, 'doc.md') });
    const outcome = await listOf(broker);

    expect(outcome.ok).toBe(false);
    expect(((outcome as { ok: false; error: BrokerError }).error).detail.rule).toBe('outside-root');
  });

  it('root 不可用 → list 拒绝', async () => {
    grantListable();
    const broken = new TextBroker({
      archiveRoot: path.join(root, 'no-such-archive'),
      grants,
      managed: async () => registry,
    });

    const status = await broken.rootStatus();
    expect(status.fixed).toBe(false);

    const outcome = await listOf(broken);
    expect(outcome.ok).toBe(false);
    expect(((outcome as { ok: false; error: BrokerError }).error).detail.rule).toBe('root-unavailable');
  });
});

describe('R4-2 普通单文档缺失仍可过滤，保留其余有效条目', () => {
  it('删掉其中一个文档后，list 返回 ok 且只含仍存在的条目', async () => {
    grantListable();

    // 删除 DOC_B 的物理文件，但保留其索引/登记条目
    fs.rmSync(path.join(archiveRoot, ...DOC_B.split('/')), { force: true });

    const broker = makeBroker();
    const outcome = await listOf(broker);

    expect(outcome.ok).toBe(true);
    const result = (outcome as { ok: true; result: { status: string } }).result;
    expect(result.status).toBe('ok');
    const entries = (result as unknown as { entries: { relPath: string }[] }).entries;
    expect(entries.map((e) => e.relPath)).toContain(DOC_A);
    expect(entries.map((e) => e.relPath)).not.toContain(DOC_B);
  });

  it('两个文档都在时 list 返回两条（正例）', async () => {
    grantListable();
    const broker = makeBroker();
    const outcome = await listOf(broker);

    expect(outcome.ok).toBe(true);
    const entries = (outcome as unknown as { result: { entries: { relPath: string; bytes: number }[] } }).result
      .entries;
    expect(entries.map((e) => e.relPath).sort()).toEqual([DOC_A, DOC_B].sort());
    // metadata 取自已验证句柄：与实际文件大小一致
    for (const entry of entries) {
      const actual = fs.statSync(path.join(archiveRoot, ...entry.relPath.split('/')));
      expect(entry.bytes).toBe(actual.size);
    }
  });
});

describe('R4-3 保留既有拒绝语义（断言具体规则）', () => {
  it('默认 deny：无 list grant 时拒绝，规则为 default-deny', async () => {
    // 只给 read，不给 list
    allow(DOC_A);
    const broker = makeBroker();
    const outcome = await listOf(broker);

    expect(outcome.ok).toBe(false);
    expect(((outcome as { ok: false; error: BrokerError }).error).detail.rule).toBe('default-deny');
  });

  it('require-approval：返回待审批，不读取任何正文', async () => {
    grants.upsert({
      agentId: AGENT,
      projectName: 'A',
      action: 'list',
      resource: '*',
      effect: 'require-approval',
    });
    const broker = makeBroker();
    const result = await broker.list({ agentId: AGENT, action: 'list', projectName: 'A' });
    expect(result.status).toBe('pending-approval');
    expect(JSON.stringify(result)).not.toContain('SAFE_A');
  });

  it('确定性 final-path 不匹配：句柄指向另一项目文档 → 整次拒绝，规则 final-path-mismatch', async () => {
    grantListable();
    const otherDoc = path.join(archiveRoot, ...`${P}/B/other.md`.split('/'));
    const broker = makeBroker({ finalPathOf: () => otherDoc });

    const outcome = await listOf(broker);
    expect(outcome.ok).toBe(false);
    const error = (outcome as { ok: false; error: BrokerError }).error;
    expect(error).toBeInstanceOf(BrokerError);
    // M2-B2A-R5：补齐具体规则断言（read/list 的错误映射未变）
    expect(error.code).toBe('resource-mismatch');
    expect(error.detail.rule).toBe('final-path-mismatch');
    expect(JSON.stringify(error)).not.toContain('B_SECRET');
  });

  it('D052 目录不在纳管表中，list 不会列出它', async () => {
    grantListable();
    const broker = makeBroker();
    const outcome = await listOf(broker);

    expect(outcome.ok).toBe(true);
    const entries = (outcome as unknown as { result: { entries: { relPath: string }[] } }).result.entries;
    expect(entries.some((e) => e.relPath.startsWith('04-推广'))).toBe(false);
  });
});

describe('R4-4 受信任 helper 路径与输出长度收敛', () => {
  it('resolveSystemPowershell 返回 System32 下的绝对路径（不依赖 PATH）', () => {
    const resolved = resolveSystemPowershell();
    if (process.platform !== 'win32') {
      expect(resolved).toBeNull();
      return;
    }
    expect(resolved).not.toBeNull();
    expect(path.isAbsolute(resolved as string)).toBe(true);
    expect((resolved as string).toLowerCase()).toContain('system32');
    expect((resolved as string).toLowerCase().endsWith('powershell.exe')).toBe(true);
  });
});

/** 取真实 helper 实现；测试里需要一个“照常成功”的路径源 */
function realFinalPath(fd: number): string {
  return finalPathOfFd(fd).path;
}
