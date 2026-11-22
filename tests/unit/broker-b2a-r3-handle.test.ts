import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ArchiveService } from '../../src/main/archive/archive-service';
import { finalPathOfFd, stripExtendedPrefix } from '../../src/main/security/handle-path';
import { GrantStore } from '../../src/main/security/grants';
import { buildManagedRegistry } from '../../src/main/security/managed-registry';
import { FixedRoot, openVerifiedObject, relativizeToRoot } from '../../src/main/security/object-location';
import { BrokerError, TextBroker } from '../../src/main/security/text-broker';
import { writeFixture } from './helpers/b2a-fixtures';

/**
 * M2-B2A-R3：句柄级归属证明与 root 固定。
 *
 * 覆盖合同要求的正例 / fail closed / root 固定：
 *  - 受控 helper 能从**已打开句柄**取得最终路径（正例）；
 *  - helper 不可用 / 返回空 → broker fail closed，不读正文；
 *  - archive root 无法解析 → 所有读取拒绝；
 *  - 句柄最终路径指向根外 / 其它项目 → 拒绝。
 *
 * 全部夹具在临时合成根内；不访问真实档案、真实 99 或凭据。
 */

const AGENT = 'agent-a';
const P = '02-项目档案';
const RESOURCE = `${P}/A/doc.md`;

let root: string;
let archiveRoot: string;
let db: DatabaseSync;
let grants: GrantStore;
let service: ArchiveService;
let registry: Awaited<ReturnType<typeof buildManagedRegistry>>;

function allow(resource = RESOURCE, action: 'list' | 'read' = 'read', project = 'A') {
  return grants.upsert({ agentId: AGENT, projectName: project, action, resource, effect: 'allow' });
}

function makeBroker(options: {
  hooks?: Record<string, unknown>;
  finalPathOf?: (fd: number) => string;
} = {}): TextBroker {
  return new TextBroker({
    archiveRoot,
    grants,
    managed: async () => registry,
    hooks: options.hooks as never,
    finalPathOf: options.finalPathOf,
  });
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b2a-r3-'));
  archiveRoot = path.join(root, 'archive');
  writeFixture(archiveRoot, RESOURCE, '# A DOC\nSAFE_A_DOC\n');
  writeFixture(archiveRoot, `${P}/A/other.md`, '# OTHER\nSAFE_OTHER\n');
  writeFixture(archiveRoot, `${P}/B/private.md`, '# B\nB_PRIVATE_SECRET\n');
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

describe('R3 helper：从同一已打开句柄取得最终路径', () => {
  it('helper 返回的路径等于该文件的真实路径', async () => {
    const full = path.join(archiveRoot, ...RESOURCE.split('/'));
    const handle = await fs.promises.open(full, 'r');
    try {
      const result = finalPathOfFd(handle.fd);
      // helper 输出应去掉 \\?\ 前缀，并指向同一文件
      expect(result.path).toBe(fs.realpathSync(full));
      expect(result.raw.startsWith('\\\\?\\')).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('stripExtendedPrefix 正确去掉扩展前缀', () => {
    expect(stripExtendedPrefix('\\\\?\\C:\\a\\b')).toBe('C:\\a\\b');
    expect(stripExtendedPrefix('\\\\?\\UNC\\srv\\share\\x')).toBe('\\\\srv\\share\\x');
    expect(stripExtendedPrefix('C:\\a')).toBe('C:\\a');
  });

  it('openVerifiedObject 正例：句柄最终路径与请求一致', async () => {
    const fixedRoot = await FixedRoot.create(archiveRoot);
    const opened = await openVerifiedObject({ root: fixedRoot, relPath: RESOURCE });
    try {
      expect(opened.relPath).toBe(RESOURCE);
      expect(opened.identity.nlink).toBe(1n);
      // 最终路径由 helper 从句柄取得，应指向该文件
      expect(opened.finalPath).toBe(fs.realpathSync(path.join(archiveRoot, ...RESOURCE.split('/'))));
    } finally {
      await opened.handle.close();
    }
  });
});

describe('R3 fail closed：无法证明时明确拒绝', () => {
  it('helper 抛错 → broker 拒绝且不读正文', async () => {
    allow();
    const broker = makeBroker({
      finalPathOf: () => {
        throw new Error('synthetic helper failure');
      },
    });

    let error: unknown = null;
    try {
      await broker.read({ agentId: AGENT, action: 'read', projectName: 'A', resource: RESOURCE });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BrokerError);
    expect(['denied', 'resource-mismatch']).toContain((error as BrokerError).code);
    expect(JSON.stringify(error)).not.toContain('SAFE_A_DOC');
  });

  it('helper 返回空 → 拒绝', async () => {
    allow();
    const broker = makeBroker({ finalPathOf: () => '' });

    await expect(
      broker.read({ agentId: AGENT, action: 'read', projectName: 'A', resource: RESOURCE }),
    ).rejects.toBeInstanceOf(BrokerError);
  });

  it('句柄最终路径指向根外 → 拒绝且无正文', async () => {
    allow();
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'doc.md');
    fs.writeFileSync(outsideFile, '# OUT\nOUTSIDE_SECRET\n', 'utf8');

    // 模拟 helper 报告该句柄实际位于根外
    const broker = makeBroker({ finalPathOf: () => outsideFile });

    let error: unknown = null;
    try {
      await broker.read({ agentId: AGENT, action: 'read', projectName: 'A', resource: RESOURCE });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BrokerError);
    expect((error as BrokerError).detail.rule).toBe('outside-root');
    expect(JSON.stringify(error)).not.toContain('OUTSIDE_SECRET');
  });

  it('句柄最终路径指向另一个项目文档 → 拒绝', async () => {
    allow();
    const otherDoc = path.join(archiveRoot, ...`${P}/B/private.md`.split('/'));
    const broker = makeBroker({ finalPathOf: () => otherDoc });

    let error: unknown = null;
    try {
      await broker.read({ agentId: AGENT, action: 'read', projectName: 'A', resource: RESOURCE });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BrokerError);
    expect((error as BrokerError).detail.rule).toBe('final-path-mismatch');
    expect(JSON.stringify(error)).not.toContain('B_PRIVATE_SECRET');
  });

  it('archive root 不存在 → 所有读取拒绝（root 固定失败）', async () => {
    allow();
    const missing = new TextBroker({
      archiveRoot: path.join(root, 'no-such-archive'),
      grants,
      managed: async () => registry,
    });

    const status = await missing.rootStatus();
    expect(status.fixed).toBe(false);

    await expect(
      missing.read({ agentId: AGENT, action: 'read', projectName: 'A', resource: RESOURCE }),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(
      missing.list({ agentId: AGENT, action: 'list', projectName: 'A' }),
    ).rejects.toMatchObject({ code: 'denied' });
  });
});

describe('R3 root 固定：真实解析并缓存', () => {
  it('FixedRoot 保存 realpath 后的物理根', async () => {
    const fixed = await FixedRoot.create(archiveRoot);
    expect(fixed.realPath).toBe(fs.realpathSync(archiveRoot));
  });

  it('root 为 junction 时固定为真实目标', async () => {
    const realArchive = path.join(root, 'real-archive');
    fs.mkdirSync(realArchive, { recursive: true });
    writeFixture(realArchive, RESOURCE, '# A\nSAFE\n');
    const linkedArchive = path.join(root, 'linked-archive');
    fs.symlinkSync(realArchive, linkedArchive, 'junction');

    const fixed = await FixedRoot.create(linkedArchive);
    // 固定后应是真实目标，而不是 junction 路径
    expect(fixed.realPath).toBe(fs.realpathSync(realArchive));
  });

  it('relativizeToRoot 正确判定内外', () => {
    const base = path.resolve('C:/temp/archive');
    expect(relativizeToRoot(base, path.join(base, '02-项目档案/A/a.md')).withinRoot).toBe(true);
    expect(relativizeToRoot(base, path.resolve('C:/temp/other/a.md')).withinRoot).toBe(false);
    // NTFS 已删除文件的路径不属于根内
    expect(relativizeToRoot(base, 'C:\\$Extend\\$Deleted\\ABC').withinRoot).toBe(false);
  });
});

describe('R3 正例：安全文档可正常 list/read', () => {
  it('read 正例返回安全正文', async () => {
    allow();
    const broker = makeBroker();
    const result = await broker.read({
      agentId: AGENT,
      action: 'read',
      projectName: 'A',
      resource: RESOURCE,
    });
    expect(result.status).toBe('ok');
    if (result.status === 'ok' && result.action === 'read') {
      expect(result.text).toContain('SAFE_A_DOC');
      expect(result.relPath).toBe(RESOURCE);
    }
  });

  it('list 正例：条目 metadata 来自同一已校验句柄', async () => {
    allow('*', 'list', 'A');
    allow();
    const broker = makeBroker();
    const result = await broker.list({ agentId: AGENT, action: 'list', projectName: 'A' });
    expect(result.status).toBe('ok');
    if (result.status === 'ok' && result.action === 'list') {
      const entry = result.entries.find((item) => item.relPath === RESOURCE);
      expect(entry).toBeDefined();
      const actual = fs.statSync(path.join(archiveRoot, ...RESOURCE.split('/')));
      expect(entry!.bytes).toBe(actual.size);
    }
  });
});
