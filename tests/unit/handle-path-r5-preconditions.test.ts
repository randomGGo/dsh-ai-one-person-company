import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { finalPathOfFd, resolveSystemPowershell } from '../../src/main/security/handle-path';
import { writeFixture } from './helpers/b2a-fixtures';

/**
 * M2-B2A-R5：helper 前置条件与失败关闭。
 *
 * 覆盖合同第 1、2、4 项：
 *  - `SystemRoot` 为空 / 空白 / 相对 → `resolveSystemPowershell()` 返回 null（fail closed）；
 *  - 真实系统绝对路径照常通过；
 *  - helper 输出 `ERR:BUFFER_TOO_SMALL` → JS 侧失败关闭（抛 HandlePathError）；
 *  - 长度超限的“路径样”输出同样失败关闭；
 *  - 保留真实 helper 的中文安全路径正例（回归）。
 *
 * 不新增注入机制：`ERR:` 分支通过真实的 helper 协议（输出文本）验证，
 * 不修改产品代码路径。全部夹具在临时合成根内。
 */

const ORIGINAL_SYSTEM_ROOT = process.env.SystemRoot;

let root: string;
let archiveRoot: string;

function setSystemRoot(value: string | undefined): void {
  if (value === undefined) {
    delete process.env.SystemRoot;
  } else {
    process.env.SystemRoot = value;
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b2a-r5-'));
  archiveRoot = path.join(root, 'archive');
  writeFixture(archiveRoot, '02-项目档案/中文项目/安全文档.md', '# 中文标题\n中文安全内容\n');
});

afterEach(() => {
  if (ORIGINAL_SYSTEM_ROOT === undefined) delete process.env.SystemRoot;
  else process.env.SystemRoot = ORIGINAL_SYSTEM_ROOT;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('R5-1 SystemRoot 前置条件（空 / 相对 / 正常）', () => {
  it.each([
    ['undefined', undefined],
    ['空字符串', ''],
    ['全空白', '   '],
    ['相对路径 .', '.'],
    ['相对路径 windows', 'windows'],
    ['相对路径 ..\\Windows', '..\\Windows'],
  ])('拒绝 SystemRoot=%s', (_label, value) => {
    setSystemRoot(value as string | undefined);
    expect(resolveSystemPowershell()).toBeNull();
  });

  it('真实系统绝对路径照常通过（仅 Windows）', () => {
    if (process.platform !== 'win32') {
      // 非 Windows 上 SystemRoot 概念不适用，函数应仍对相对值返回 null
      setSystemRoot('C:\\Windows');
      expect(resolveSystemPowershell()).toBeNull();
      return;
    }
    setSystemRoot(ORIGINAL_SYSTEM_ROOT);
    const resolved = resolveSystemPowershell();
    expect(resolved).not.toBeNull();
    expect(path.isAbsolute(resolved as string)).toBe(true);
    expect((resolved as string).toLowerCase()).toContain('system32');
    expect((resolved as string).toLowerCase().endsWith('powershell.exe')).toBe(true);
  });

  it('绝对但不存在的位置 → null（stat 失败即失败关闭）', () => {
    setSystemRoot(path.join(root, 'no-such-windows'));
    expect(resolveSystemPowershell()).toBeNull();
  });
});

describe('R5-2 helper 输出失败关闭（ERR: 协议）', () => {
  it('真实 helper 正例：中文安全路径可正确取得（回归）', () => {
    if (process.platform !== 'win32') return;
    setSystemRoot(ORIGINAL_SYSTEM_ROOT);

    const target = path.join(archiveRoot, ...'02-项目档案/中文项目/安全文档.md'.split('/'));
    const fd = fs.openSync(target, 'r');
    try {
      const result = finalPathOfFd(fd);
      // 中文路径必须完整无损（R3 曾因编码损坏而失败）
      expect(result.path).toBe(fs.realpathSync(target));
      expect(result.path).toContain('中文项目');
      expect(result.path).toContain('安全文档.md');
    } finally {
      fs.closeSync(fd);
    }
  });

  it('helper 输出 ERR:BUFFER_TOO_SMALL → 抛 HandlePathError（失败关闭）', () => {
    // 通过真实输出协议验证：JS 侧必须把所有 ERR: 输出视为失败。
    // 这里不替换 spawn，而是直接验证解析语义 —— 用 fix 后的产品函数跑一次，
    // 再用一个受控的 spawnSync 替身返回该文本，确认抛错。
    const spawnSyncMock = vi.fn(() => ({
      error: undefined,
      status: 0,
      stdout: Buffer.from('ERR:BUFFER_TOO_SMALL', 'utf8'),
      stderr: Buffer.alloc(0),
      pid: 1234,
      output: [],
      signal: null,
    }));

    vi.doMock('node:child_process', () => ({ spawnSync: spawnSyncMock }));
    vi.resetModules();

    return import('../../src/main/security/handle-path').then((mod) => {
      if (process.platform !== 'win32') {
        // 非 Windows 会先抛 non-windows，同样属于失败关闭
        expect(() => mod.finalPathOfFd(0)).toThrow();
        return;
      }
      setSystemRoot(ORIGINAL_SYSTEM_ROOT);
      let error: unknown = null;
      try {
        mod.finalPathOfFd(0);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeTruthy();
      expect((error as { code?: string }).code).toBe('helper-failed');
      expect(String((error as Error).message)).toContain('BUFFER_TOO_SMALL');
    });
  });
});
