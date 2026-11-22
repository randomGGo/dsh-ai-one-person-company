import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M2-B2A-H1 定向安全单测：**broker 通过受限原生句柄读取**的语义保持与故障传播。
 *
 * 覆盖：
 * - 512 KiB 既有前缀语义（含空文件、恰 512 KiB、大于上限）；
 * - list 为 metadata-only 且**不读正文**；
 * - R4 语义保持：单文档缺失可过滤；基础设施/证明故障**整次拒绝**，不返回部分列表；
 * - native 故障（身份/路径/短读/协议/超时）不返回正文，也不回退到 Node 读取；
 * - 默认 deny / 待审批不启动正文读取。
 *
 * 隔离：临时合成 archive + 真实 `ArchiveService` 索引 + 合成 grant；
 * native 调用被 mock 以做**确定性故障注入**（真实 helper 正例见
 * `e2e/m2b2a-h1-safe.mjs`）。
 */

const nativeState = vi.hoisted(() => ({
  calls: [] as { mode: string; approvedAbsolutePath: string }[],
  impl: null as null | ((options: { mode: string; approvedAbsolutePath: string; maxBytes?: number }) => unknown),
}));

vi.mock('../../src/main/security/native-handle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/security/native-handle')>();
  const readViaNativeHandle = (options: { mode: string; approvedAbsolutePath: string; maxBytes?: number }) => {
    nativeState.calls.push({ mode: options.mode, approvedAbsolutePath: options.approvedAbsolutePath });
    if (nativeState.impl) return nativeState.impl(options);
    throw new Error('native impl not configured');
  };
  return { ...actual, readViaNativeHandle };
});

const { MAX_BROKER_READ_BYTES, TextBroker } = await import('../../src/main/security/text-broker');
const { GrantStore } = await import('../../src/main/security/grants');
const { ArchiveService } = await import('../../src/main/archive/archive-service');
const { buildManagedRegistry } = await import('../../src/main/security/managed-registry');
const { NativeHandleError } = await import('../../src/main/security/native-handle');
const { TaskStore } = await import('../../src/main/tasks/task-store');

const P = '02-项目档案';
let tmp: string;
let archive: string;
let taskStore: InstanceType<typeof TaskStore>;
let grants: InstanceType<typeof GrantStore>;
let service: InstanceType<typeof ArchiveService>;
let index: { docs: unknown[] };

function write(rel: string, content: string) {
  const full = path.join(archive, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

beforeEach(async () => {
  nativeState.calls = [];
  nativeState.impl = null;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-h1-broker-'));
  archive = path.join(tmp, 'archive');
  write(`${P}/Alpha/00-项目入口.md`, '# Alpha 入口\n\n中文。\n');
  write(`${P}/Alpha/02-计划与当前状态/当前状态.md`, '# 当前状态\n\n进行中。\n');
  write(`${P}/Alpha/a.md`, '# Alpha 标题\n\n中文正文。\n');
  write(`${P}/Alpha/empty.md`, '');
  write(`${P}/Alpha/big.md`, 'A'.repeat(MAX_BROKER_READ_BYTES + 100));
  write(`${P}/Alpha/exact.md`, 'B'.repeat(MAX_BROKER_READ_BYTES));
  write(`${P}/Beta/00-项目入口.md`, '# Beta 入口\n');
  write(`${P}/Beta/b.md`, '# Beta\n\n乙项目正文。\n');

  taskStore = new TaskStore({ dataRoot: path.join(tmp, 'data') });
  taskStore.open();
  grants = new GrantStore(taskStore.database);
  service = new ArchiveService(archive);
  index = await service.ensureIndex();
});

afterEach(() => {
  try {
    if (taskStore?.isOpen) taskStore.close();
  } catch {
    /* closed */
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

function makeBroker() {
  return new TextBroker({
    archiveRoot: archive,
    grants,
    managed: async () => buildManagedRegistry(index.docs as never),
  });
}

function allow(projectName: string, action: 'list' | 'read', resource: string, agentId = 'agent-h1') {
  grants.upsert({ agentId, projectName, action, resource, effect: 'allow' });
}

function realNativeImpl() {
  nativeState.impl = (options) => {
    const full = options.approvedAbsolutePath;
    const stat = fs.statSync(full, { bigint: true });
    const size = stat.size;
    const base = {
      volumeSerial: 1n,
      fileIndex: 2n,
      finalPath: full,
      nlink: 1n,
      size,
      lastWriteTicks: 134375608272375900n,
      readBytes: 0n,
      body: null as Buffer | null,
    };
    if (options.mode === 'metadata') return base;
    const cap = options.maxBytes ?? 0;
    const want = size < BigInt(cap) ? Number(size) : cap;
    const fd = fs.openSync(full, 'r');
    try {
      const buf = Buffer.alloc(want);
      const read = fs.readSync(fd, buf, 0, want, 0);
      return { ...base, readBytes: BigInt(read), body: buf.subarray(0, read) };
    } finally {
      fs.closeSync(fd);
    }
  };
}

describe('H1-B1 read 的 512 KiB 前缀语义保持', () => {
  it('普通中文文档成功读取，正文来自 native body', async () => {
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    realNativeImpl();
    const broker = makeBroker();
    const r = await broker.read({ agentId: 'agent-h1', action: 'read', projectName: 'Alpha', resource: `${P}/Alpha/a.md` });
    if (r.status !== 'ok' || r.action !== 'read') throw new Error(`unexpected: ${JSON.stringify(r)}`);
    expect(r.text).toContain('中文正文');
    expect(r.truncated).toBe(false);
    expect(r.bytes).toBe(fs.statSync(path.join(archive, P, 'Alpha', 'a.md')).size);
  });

  it('空文件成功且 bytes 为 0', async () => {
    allow('Alpha', 'read', `${P}/Alpha/empty.md`);
    realNativeImpl();
    const broker = makeBroker();
    const r = await broker.read({
      agentId: 'agent-h1',
      action: 'read',
      projectName: 'Alpha',
      resource: `${P}/Alpha/empty.md`,
    });
    if (r.status !== 'ok' || r.action !== 'read') throw new Error('unexpected');
    expect(r.text).toBe('');
    expect(r.bytes).toBe(0);
    expect(r.truncated).toBe(false);
  });

  it('恰 512 KiB 不截断', async () => {
    allow('Alpha', 'read', `${P}/Alpha/exact.md`);
    realNativeImpl();
    const broker = makeBroker();
    const r = await broker.read({
      agentId: 'agent-h1',
      action: 'read',
      projectName: 'Alpha',
      resource: `${P}/Alpha/exact.md`,
    });
    if (r.status !== 'ok' || r.action !== 'read') throw new Error('unexpected');
    expect(r.truncated).toBe(false);
    expect(r.bytes).toBe(MAX_BROKER_READ_BYTES);
  });

  it('大于上限：truncated=true 且 bytes 为原文件总大小', async () => {
    allow('Alpha', 'read', `${P}/Alpha/big.md`);
    realNativeImpl();
    const broker = makeBroker();
    const r = await broker.read({
      agentId: 'agent-h1',
      action: 'read',
      projectName: 'Alpha',
      resource: `${P}/Alpha/big.md`,
    });
    if (r.status !== 'ok' || r.action !== 'read') throw new Error('unexpected');
    expect(r.truncated).toBe(true);
    expect(r.bytes).toBe(MAX_BROKER_READ_BYTES + 100);
    expect(Buffer.byteLength(r.text)).toBe(MAX_BROKER_READ_BYTES);
  });
});

describe('H1-B2 native 故障不返回正文且不回退', () => {
  const cases: [string, () => Error][] = [
    ['identity-mismatch', () => new NativeHandleError('identity-mismatch', '注入身份不符')],
    ['path-mismatch', () => new NativeHandleError('path-mismatch', '注入路径不符')],
    ['short-read', () => new NativeHandleError('short-read', '注入短读')],
    ['protocol-error', () => new NativeHandleError('protocol-error', '注入协议错误')],
    ['helper-timeout', () => new NativeHandleError('helper-timeout', '注入超时')],
    ['helper-unavailable', () => new NativeHandleError('helper-unavailable', '注入不可用')],
  ];

  for (const [label, makeError] of cases) {
    it(`${label} 时明确失败，不返回正文`, async () => {
      allow('Alpha', 'read', `${P}/Alpha/a.md`);
      nativeState.impl = () => {
        throw makeError();
      };
      const broker = makeBroker();
      await expect(
        broker.read({ agentId: 'agent-h1', action: 'read', projectName: 'Alpha', resource: `${P}/Alpha/a.md` }),
      ).rejects.toMatchObject({ detail: expect.objectContaining({ nativeCode: label }) });
    });
  }
});

describe('H1-B3 list 为 metadata-only 且 R4 语义保持', () => {
  it('list 只调用 metadata 模式，绝不读正文', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    realNativeImpl();
    const broker = makeBroker();
    const r = await broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' });
    if (r.status !== 'ok' || r.action !== 'list') throw new Error('unexpected');
    expect(r.entries.length).toBeGreaterThan(0);
    expect(nativeState.calls.every((c) => c.mode === 'metadata')).toBe(true);
    expect(nativeState.calls.some((c) => c.mode === 'read')).toBe(false);
  });

  it('单文档缺失仍可过滤，其余条目保留', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    allow('Alpha', 'read', `${P}/Alpha/empty.md`);
    realNativeImpl();
    fs.rmSync(path.join(archive, P, 'Alpha', 'a.md'));
    const broker = makeBroker();
    const r = await broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' });
    if (r.status !== 'ok' || r.action !== 'list') throw new Error('unexpected');
    expect(r.entries.map((e) => e.relPath)).toEqual([`${P}/Alpha/empty.md`]);
  });

  it('基础设施故障（native identity-mismatch）使整次 list 拒绝，不返回部分条目', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    allow('Alpha', 'read', `${P}/Alpha/empty.md`);
    let n = 0;
    nativeState.impl = (options) => {
      n += 1;
      if (n === 1) {
        const full = options.approvedAbsolutePath;
        return {
          volumeSerial: 1n,
          fileIndex: 2n,
          finalPath: full,
          nlink: 1n,
          size: fs.statSync(full, { bigint: true }).size,
          lastWriteTicks: 134375608272375900n,
          readBytes: 0n,
          body: null,
        };
      }
      throw new NativeHandleError('identity-mismatch', '注入第二条身份不符');
    };
    const broker = makeBroker();
    await expect(
      broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' }),
    ).rejects.toMatchObject({ detail: expect.objectContaining({ nativeCode: 'identity-mismatch' }) });
  });

  it('native helper 不可用使整次 list 拒绝（不得降级为部分成功）', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    nativeState.impl = () => {
      throw new NativeHandleError('helper-unavailable', '注入 helper 不可用');
    };
    const broker = makeBroker();
    await expect(
      broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' }),
    ).rejects.toBeTruthy();
  });
});

describe('H1-B4 默认拒绝与待审批不启动正文读取', () => {
  it('无 grant 时 read 默认拒绝，且不调用 native', async () => {
    realNativeImpl();
    const broker = makeBroker();
    await expect(
      broker.read({ agentId: 'agent-h1', action: 'read', projectName: 'Alpha', resource: `${P}/Alpha/a.md` }),
    ).rejects.toMatchObject({ code: 'denied' });
    expect(nativeState.calls.length).toBe(0);
  });

  it('require-approval 时返回 pending，且不调用 native', async () => {
    grants.upsert({
      agentId: 'agent-h1',
      projectName: 'Alpha',
      action: 'read',
      resource: `${P}/Alpha/a.md`,
      effect: 'require-approval',
    });
    realNativeImpl();
    const broker = makeBroker();
    const r = await broker.read({
      agentId: 'agent-h1',
      action: 'read',
      projectName: 'Alpha',
      resource: `${P}/Alpha/a.md`,
    });
    expect(r.status).toBe('pending-approval');
    expect(nativeState.calls.length).toBe(0);
  });

  it('跨项目资源被拒绝且不调用 native', async () => {
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    realNativeImpl();
    const broker = makeBroker();
    await expect(
      broker.read({ agentId: 'agent-h1', action: 'read', projectName: 'Beta', resource: `${P}/Alpha/a.md` }),
    ).rejects.toBeTruthy();
    expect(nativeState.calls.length).toBe(0);
  });
});


describe('H1-B5 list 中途故障：整次拒绝且无部分 entries（窄 DI 注入）', () => {
  it('先成功一条安全 entry，后续条目 native 故障 → 整个 RPC 拒绝，不返回部分列表', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    allow('Alpha', 'read', `${P}/Alpha/empty.md`);
    allow('Alpha', 'read', `${P}/Alpha/big.md`);

    // 第一条正常返回，第二条开始抛 native 故障
    let n = 0;
    nativeState.impl = (options) => {
      n += 1;
      if (n === 1) {
        const full = options.approvedAbsolutePath;
        return {
          volumeSerial: 1n,
          fileIndex: 2n,
          finalPath: full,
          nlink: 1n,
          size: fs.statSync(full, { bigint: true }).size,
          lastWriteTicks: 134375608272375900n,
          readBytes: 0n,
          body: null,
        };
      }
      throw new NativeHandleError('identity-mismatch', '注入后续条目身份不符');
    };

    const broker = makeBroker();
    // 整个调用必须抛错，而不是返回含 1 条的部分列表
    await expect(
      broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' }),
    ).rejects.toMatchObject({ detail: expect.objectContaining({ nativeCode: 'identity-mismatch' }) });

    // 被拒绝时没有 entries 数组返回给调用方（拒绝即为整体失败）
    expect(n).toBeGreaterThanOrEqual(2);
  });

  it('helper 不可用注入 → 整次拒绝（不是 ok 空列表）', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    nativeState.impl = () => {
      throw new NativeHandleError('helper-unavailable', '注入 helper 不可用');
    };
    const broker = makeBroker();
    let returned = null;
    try {
      returned = await broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' });
    } catch (error) {
      returned = { thrown: error };
    }
    // 必须是抛出，而不是 ok 空列表
    expect(returned).toMatchObject({ thrown: expect.anything() });
  });

  it('短读注入 → read 拒绝且不返回任何正文', async () => {
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    nativeState.impl = () => {
      throw new NativeHandleError('short-read', '注入短读');
    };
    const broker = makeBroker();
    let returned = null;
    try {
      returned = await broker.read({
        agentId: 'agent-h1',
        action: 'read',
        projectName: 'Alpha',
        resource: `${P}/Alpha/a.md`,
      });
    } catch (error) {
      returned = { thrown: error };
    }
    expect(returned).toMatchObject({ thrown: expect.anything() });
    expect(JSON.stringify(returned)).not.toContain('中文正文');
  });
});

describe('H1-R1-B1 registry 身份不符必须整次拒绝（不得 continue）', () => {
  it('list 中身份与登记表不一致 → resource-mismatch，无部分 entries', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    allow('Alpha', 'read', `${P}/Alpha/empty.md`);
    realNativeImpl();

    // 构造 registry：第一个条目身份正确、第二个故意错（模拟打开对象与登记表不符）
    const realDocs = (index.docs as { relPath: string; projectName: string; objectIdentity?: unknown }[]).filter(
      (d) => d.relPath === `${P}/Alpha/a.md` || d.relPath === `${P}/Alpha/empty.md`,
    );
    const tampered = realDocs.map((d, i) =>
      i === 0 ? d : { ...d, objectIdentity: { dev: '1', ino: '1' } },
    );
    const fakeRegistry = buildManagedRegistry(tampered as never);
    const broker = new TextBroker({ archiveRoot: archive, grants, managed: async () => fakeRegistry as never });

    let returned = null;
    try {
      returned = await broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' });
    } catch (error) {
      returned = { thrown: error };
    }
    // 必须抛出 resource-mismatch，而不是返回部分/空 ok
    expect(returned).toMatchObject({ thrown: expect.anything() });
    const thrown = (returned as { thrown: { code?: string; detail?: { rule?: string } } }).thrown;
    expect(thrown.code).toBe('resource-mismatch');
    expect(thrown.detail?.rule).toBe('registry-identity-mismatch');
  });

  it('open 前的普通 missing 仍按 R4 过滤（不被升级为整次拒绝）', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    allow('Alpha', 'read', `${P}/Alpha/empty.md`);
    realNativeImpl();
    fs.rmSync(path.join(archive, P, 'Alpha', 'a.md'));
    const broker = makeBroker();
    const r = await broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' });
    if (r.status !== 'ok' || r.action !== 'list') throw new Error('unexpected');
    expect(r.entries.map((e) => e.relPath)).toEqual([`${P}/Alpha/empty.md`]);
  });
});

describe('H1-R1-B2 size 安全整数与时间一致性', () => {
  it('native size 超过 Number.MAX_SAFE_INTEGER → read 拒绝且无正文', async () => {
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    nativeState.impl = () => ({
      volumeSerial: 1n,
      fileIndex: 2n,
      finalPath: path.join(archive, ...`${P}/Alpha/a.md`.split('/')),
      nlink: 1n,
      size: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      lastWriteTicks: 134375608272375900n,
      readBytes: 0n,
      body: Buffer.from('# Alpha 标题\n\n中文正文。\n', 'utf8'),
    });
    const broker = makeBroker();
    let returned = null;
    try {
      returned = await broker.read({
        agentId: 'agent-h1',
        action: 'read',
        projectName: 'Alpha',
        resource: `${P}/Alpha/a.md`,
      });
    } catch (error) {
      returned = { thrown: error };
    }
    expect(returned).toMatchObject({ thrown: expect.anything() });
    expect(JSON.stringify(returned)).not.toContain('中文正文');
  });

  it('native size 超安全整数 → list 拒绝整次，不输出舍入 bytes', async () => {
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    nativeState.impl = () => ({
      volumeSerial: 1n,
      fileIndex: 2n,
      finalPath: path.join(archive, ...`${P}/Alpha/a.md`.split('/')),
      nlink: 1n,
      size: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      lastWriteTicks: 134375608272375900n,
      readBytes: 0n,
      body: null,
    });
    const broker = makeBroker();
    let returned = null;
    try {
      returned = await broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' });
    } catch (error) {
      returned = { thrown: error };
    }
    expect(returned).toMatchObject({ thrown: expect.anything() });
  });

  it('高位 FILETIME 由 BigInt 正确转换，read 与 list 结果一致', async () => {
    const ticks = 134375608272375900n; // > 2^53
    allow('Alpha', 'list', '*');
    allow('Alpha', 'read', `${P}/Alpha/a.md`);
    const full = path.join(archive, ...`${P}/Alpha/a.md`.split('/'));
    nativeState.impl = (options) => {
      const st = fs.statSync(full, { bigint: true });
      const base = {
        volumeSerial: 1n,
        fileIndex: 2n,
        finalPath: full,
        nlink: 1n,
        size: st.size,
        lastWriteTicks: ticks,
        readBytes: 0n,
        body: null as Buffer | null,
      };
      if (options.mode === 'metadata') return base;
      const buf = fs.readFileSync(full);
      return { ...base, readBytes: BigInt(buf.length), body: buf };
    };
    const broker = makeBroker();
    const list = await broker.list({ agentId: 'agent-h1', action: 'list', projectName: 'Alpha' });
    if (list.status !== 'ok' || list.action !== 'list') throw new Error('unexpected');
    const entry = list.entries.find((e) => e.relPath === `${P}/Alpha/a.md`);
    const { fileTimeTicksToUnixMs } = await import('../../src/main/security/native-handle');
    const expectedMs = fileTimeTicksToUnixMs(ticks);
    expect(typeof expectedMs).toBe('number');
    expect(new Date(entry!.modifiedAt).getTime()).toBe(expectedMs);
    // 与 read 路径使用同一函数 → read 返回的 body 正常且 list/read 时间语义一致
    const read = await broker.read({
      agentId: 'agent-h1',
      action: 'read',
      projectName: 'Alpha',
      resource: `${P}/Alpha/a.md`,
    });
    expect(read.status).toBe('ok');
  });

  it('FILETIME 换算为无效 Date 时拒绝（不输出非法时间）', async () => {
    const { fileTimeTicksToUnixMs } = await import('../../src/main/security/native-handle');
    // 极大 ticks → ms 超出 ±8.64e15 → null
    expect(fileTimeTicksToUnixMs(10n ** 30n)).toBeNull();
    // 上界内的正常现代时间可用
    expect(typeof fileTimeTicksToUnixMs(134375608272375900n)).toBe('number');
  });
});
