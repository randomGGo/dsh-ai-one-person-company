import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M2-B2A-H1-R2 定向安全单测：**list 既有句柄 size 的安全整数 guard**。
 *
 * 源审残留（H1-R1）：read 路径已校验 `opened.size` 为安全整数，list 路径只校验了
 * native size，没有校验打开时观察到的 `opened.size`。
 *
 * 本文件只测这一条判据：
 * - `opened.size` 不可安全表示 → list **整次拒绝**（resource-mismatch /
 *   rule=opened-size-unsafe），且在拒绝前**不调用** native helper、不返回任何 entries；
 * - 已有第一条有效 entry 之后，第二条 `opened.size` 不安全 → 仍然整次拒绝，不返回部分列表；
 * - 对照组：size 均为安全整数时 list 正常返回，证明该 guard 不会误伤正常路径。
 *
 * 隔离与故障注入方式：临时合成 archive + 真实 `ArchiveService` 索引 + 合成 grant；
 * 本文件的 DI 僅在测试侧（`native-handle` 与 `object-location` 的窄替换），
 * 不新增任何生产故障开关。
 */

const nativeState = vi.hoisted(() => ({
  calls: [] as { mode: string; approvedAbsolutePath: string }[],
  impl: null as null | ((options: { mode: string; approvedAbsolutePath: string }) => unknown),
}));

const openedState = vi.hoisted(() => ({
  /** 每次 openVerifiedObject 返回的 size；null 表示按磁盘真实大小 */
  sizes: [] as (number | null)[],
  calls: [] as string[],
  failOnRelPath: null as string | null,
}));

vi.mock('../../src/main/security/native-handle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/security/native-handle')>();
  const readViaNativeHandle = (options: { mode: string; approvedAbsolutePath: string }) => {
    nativeState.calls.push({ mode: options.mode, approvedAbsolutePath: options.approvedAbsolutePath });
    if (!nativeState.impl) throw new Error('native impl not configured');
    return nativeState.impl(options);
  };
  return { ...actual, readViaNativeHandle };
});

vi.mock('../../src/main/security/object-location', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/security/object-location')>();
  const openVerifiedObject = async (options: {
    root: { realPath: string };
    relPath: string;
  }): Promise<unknown> => {
    const index = openedState.calls.length;
    openedState.calls.push(options.relPath);
    if (openedState.failOnRelPath === options.relPath) {
      throw new Error('injected open failure');
    }
    const full = path.join(options.root.realPath, ...options.relPath.split('/'));
    const stat = fs.statSync(full, { bigint: true });
    const override = openedState.sizes[index] ?? null;
    return {
      // 只用于本文件：broker 在 finally 里 close()，这里用无副作用的替身
      handle: { fd: -1, close: async () => {} },
      identity: { dev: stat.dev, ino: stat.ino, nlink: stat.nlink },
      finalPath: full,
      relPath: options.relPath,
      size: override === null ? Number(stat.size) : override,
      mtimeMs: Number(stat.mtimeMs),
    };
  };
  return { ...actual, openVerifiedObject };
});

const { TextBroker } = await import('../../src/main/security/text-broker');
const { GrantStore } = await import('../../src/main/security/grants');
const { ArchiveService } = await import('../../src/main/archive/archive-service');
const { buildManagedRegistry } = await import('../../src/main/security/managed-registry');
const { TaskStore } = await import('../../src/main/tasks/task-store');

const P = '02-项目档案';
const DOC_A = `${P}/Alpha/a.md`;
const DOC_B = `${P}/Alpha/b.md`;

let tmp: string;
let archive: string;
let taskStore: InstanceType<typeof TaskStore>;
let grants: InstanceType<typeof GrantStore>;
let index: { docs: unknown[] };

function write(rel: string, content: string) {
  const full = path.join(archive, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function allow(projectName: string, action: 'list' | 'read', resource: string, agentId = 'agent-h1r2') {
  grants.upsert({ agentId, projectName, action, resource, effect: 'allow' });
}

/** native metadata 正例替身：字段来自磁盘，时间用高位 FILETIME */
function realNativeImpl() {
  nativeState.impl = (options) => {
    const full = options.approvedAbsolutePath;
    const stat = fs.statSync(full, { bigint: true });
    return {
      volumeSerial: 1n,
      fileIndex: 2n,
      finalPath: full,
      nlink: 1n,
      size: stat.size,
      lastWriteTicks: 134375608272375900n,
      readBytes: 0n,
      body: null,
    };
  };
}

function makeBroker() {
  return new TextBroker({
    archiveRoot: archive,
    grants,
    managed: async () => buildManagedRegistry(index.docs as never),
  });
}

beforeEach(async () => {
  nativeState.calls = [];
  nativeState.impl = null;
  openedState.sizes = [];
  openedState.calls = [];
  openedState.failOnRelPath = null;

  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-h1r2-opened-size-'));
  archive = path.join(tmp, 'archive');
  write(`${P}/Alpha/00-项目入口.md`, '# Alpha 入口\n\n中文。\n');
  write(DOC_A, '# A 标题\n\n第一条正文。\n');
  write(DOC_B, '# B 标题\n\n第二条正文。\n');

  taskStore = new TaskStore({ dataRoot: path.join(tmp, 'data') });
  taskStore.open();
  grants = new GrantStore(taskStore.database);
  const service = new ArchiveService(archive);
  index = await service.ensureIndex();

  allow('Alpha', 'list', '*');
  allow('Alpha', 'read', DOC_A);
  allow('Alpha', 'read', DOC_B);
});

afterEach(() => {
  try {
    if (taskStore?.isOpen) taskStore.close();
  } catch {
    /* closed */
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe('H1-R2 list opened.size 安全整数 guard', () => {
  it('opened.size 超出安全整数 → 整次拒绝，且不调用 native helper', async () => {
    // 2^53 精确可表示但**不是**安全整数
    openedState.sizes = [null, 2 ** 53];
    realNativeImpl();
    const broker = makeBroker();

    let returned: unknown = null;
    try {
      returned = await broker.list({ agentId: 'agent-h1r2', action: 'list', projectName: 'Alpha' });
    } catch (error) {
      returned = { thrown: error };
    }

    const thrown = (returned as { thrown?: { code?: string; detail?: { rule?: string } } }).thrown;
    expect(thrown).toBeTruthy();
    expect(thrown?.code).toBe('resource-mismatch');
    expect(thrown?.detail?.rule).toBe('opened-size-unsafe');
    // 拒绝时不得返回 entries
    expect(JSON.stringify(returned)).not.toContain('"entries"');
    // 第一条有效 entry 已通过（1 次 native），第二条在 guard 处被拒（未调用 native）
    expect(nativeState.calls.length).toBe(1);
  });

  it('单条文档 opened.size 不安全 → 整次拒绝（不返回空 ok）', async () => {
    openedState.sizes = [2 ** 53];
    realNativeImpl();
    const broker = makeBroker();

    let returned: unknown = null;
    try {
      returned = await broker.list({ agentId: 'agent-h1r2', action: 'list', projectName: 'Alpha' });
    } catch (error) {
      returned = { thrown: error };
    }

    expect((returned as { thrown?: unknown }).thrown).toBeTruthy();
    expect(nativeState.calls.length).toBe(0);
  });

  it('对照组：opened.size 均为安全整数时 list 正常返回全部条目', async () => {
    realNativeImpl();
    const broker = makeBroker();
    const r = await broker.list({ agentId: 'agent-h1r2', action: 'list', projectName: 'Alpha' });
    if (r.status !== 'ok' || r.action !== 'list') throw new Error('unexpected');
    const paths = r.entries.map((e) => e.relPath);
    expect(paths).toContain(DOC_A);
    expect(paths).toContain(DOC_B);
    expect(r.entries.length).toBe(paths.length);
    // 每个条目都经过一次 metadata 模式的 native 调用
    expect(nativeState.calls.length).toBe(r.entries.length);
    expect(nativeState.calls.every((c) => c.mode === 'metadata')).toBe(true);
  });

  it('read 路径的同一判据未被本次改动放宽（仍有 opened-size-unsafe 保护位）', async () => {
    // read 的既有 guard 由 broker-b2a-h1-safe.test.ts 覆盖；
    // 这里只做一次源码级存在性断言，避免 R2 改 list 时误删 read 的判据。
    const source = fs.readFileSync(path.join(process.cwd(), 'src/main/security/text-broker.ts'), 'utf8');
    const occurrences = source.split("rule: 'opened-size-unsafe'").length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2);
  });
});
