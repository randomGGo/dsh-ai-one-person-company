import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M2-B2A-H1 定向安全单测：**受限原生句柄读取**的协议解析、字段校验与故障传播。
 *
 * 覆盖合同要求的注入型断言：两句柄 ID 匹配/不匹配、root/精确路径、普通文件/nlink、
 * 精确 size 与高位非零 FILETIME、短读、畸形/超限输出、超时/非零退出无部分正文。
 *
 * 说明：注入只验证**故障解析与传播**，不替代 `e2e/m2b2a-h1-safe.mjs` 里的
 * 真实 helper + 继承 fd 正例。默认路径解析（`resolveSystemPowershell`）需要真实
 * Windows 系统路径，故本文件对 helper 调用一律用 `vi.mock` 注入固定输出。
 */

const spawnSyncMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: spawnSyncMock };
});

const {
  NativeHandleError,
  MAX_NATIVE_OUTPUT_BYTES,
  fileTimeTicksToUnixMs,
  readViaNativeHandle,
} = await import('../../src/main/security/native-handle');

let tmp: string;
let file: string;
let approved: string;

beforeEach(() => {
  spawnSyncMock.mockReset();
  tmp = mkdtempSync(path.join(os.tmpdir(), 'aiwb-h1-native-'));
  file = path.join(tmp, 'doc.md');
  approved = path.resolve(file);
  writeFileSync(file, '# T\n', 'utf8');
  // 让 resolveSystemPowershell 认为系统 PowerShell 存在
  if (!process.env.SystemRoot) {
    process.env.SystemRoot = 'C:\\Windows';
  }
});

afterEach(() => {
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* ignore */
  }
});

/** 构造一个合法 helper 输出行集合 */
function okBody(overrides: Record<string, string | null> = {}): string {
  const base: Record<string, string | null> = {
    ANCHOR_VOLUME: '3795383587',
    ANCHOR_INDEX: '29554872554977750',
    NATIVE_VOLUME: '3795383587',
    NATIVE_INDEX: '29554872554977750',
    FINAL_PATH: approved,
    NLINK: '1',
    SIZE: '4',
    // 高位非零的 64 位 FILETIME
    LAST_WRITE: '134375608272375900',
    READ_BYTES: '4',
    BODY: Buffer.from('# T\n', 'utf8').toString('base64'),
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null) delete base[k];
    else base[k] = v;
  }
  const lines = ['OK'];
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && v !== null) lines.push(`${k} ${v}`);
  }
  lines.push('END');
  return `${lines.join('\n')}\n`;
}

function mockOutput(text: string, extra: Record<string, unknown> = {}) {
  spawnSyncMock.mockReturnValue({
    status: 0,
    stdout: Buffer.from(text, 'utf8'),
    stderr: Buffer.from(''),
    error: undefined,
    ...extra,
  });
}

function runWithFd(options: { mode?: 'metadata' | 'read'; maxBytes?: number } = {}) {
  const fd = openSync(file, 'r');
  try {
    return readViaNativeHandle({
      approvedAbsolutePath: approved,
      anchorFd: fd,
      mode: options.mode ?? 'metadata',
      maxBytes: options.maxBytes ?? 4,
    });
  } finally {
    closeSync(fd);
  }
}

describe('H1-1 合法输出与字段独立校验', () => {
  it('metadata 正例：返回 native 身份、size、高位非零 FILETIME', () => {
    mockOutput(okBody({ BODY: null, READ_BYTES: '0' }));
    const r = runWithFd({ mode: 'metadata' });
    expect(r.nlink).toBe(1n);
    expect(r.size).toBe(4n);
    expect(r.lastWriteTicks).toBe(134375608272375900n);
    expect(r.lastWriteTicks > 0xffffffffn).toBe(true);
    expect(r.body).toBeNull();
  });

  it('read 正例：正文解码且长度等于 min(size, 上限)', () => {
    mockOutput(okBody());
    const r = runWithFd({ mode: 'read', maxBytes: 4 });
    expect(r.body?.toString('utf8')).toBe('# T\n');
    expect(r.readBytes).toBe(4n);
  });

  it('FILETIME 高位非零值可往返（不被 32 位截断）', () => {
    const ticks = 134375608272375900n;
    const ms = fileTimeTicksToUnixMs(ticks);
    expect(typeof ms).toBe('number');
    // 与磁盘 mtime 对齐（该值对应真实文件时间量级）
    expect(ms).toBeGreaterThan(1_600_000_000_000);
    expect(ms).toBeLessThan(2_000_000_000_000);
  });

  it('FILETIME 超出可表示范围时返回 null（拒绝而非截断）', () => {
    expect(fileTimeTicksToUnixMs(10n ** 30n)).toBeNull();
    expect(fileTimeTicksToUnixMs(-1n)).toBeNull();
  });
});

describe('H1-2 两句柄身份与路径校验', () => {
  it('anchor 与 native 卷序列号不一致 → identity-mismatch', () => {
    mockOutput(okBody({ ANCHOR_VOLUME: '1', NATIVE_VOLUME: '2', BODY: null, READ_BYTES: '0' }));
    expect(() => runWithFd()).toThrowError(NativeHandleError);
    try {
      runWithFd();
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('identity-mismatch');
    }
  });

  it('anchor 与 native 64 位 file index 不一致 → identity-mismatch', () => {
    mockOutput(okBody({ ANCHOR_INDEX: '1', NATIVE_INDEX: '2', BODY: null, READ_BYTES: '0' }));
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('identity-mismatch');
    }
  });

  it('native 最终路径与批准路径不一致 → path-mismatch', () => {
    mockOutput(okBody({ FINAL_PATH: path.join(tmp, 'other.md'), BODY: null, READ_BYTES: '0' }));
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('path-mismatch');
    }
  });

  it('nlink 非 1 → hardlink-alias', () => {
    mockOutput(okBody({ NLINK: '2', BODY: null, READ_BYTES: '0' }));
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('hardlink-alias');
    }
  });
});

describe('H1-3 短读与协议故障', () => {
  it('正文长度小于 min(size, 上限) → short-read', () => {
    mockOutput(okBody({ SIZE: '10', BODY: Buffer.from('# T').toString('base64'), READ_BYTES: '10' }));
    try {
      runWithFd({ mode: 'read', maxBytes: 10 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('short-read');
    }
  });

  it('READ_BYTES 与实际 body 长度不符 → short-read', () => {
    mockOutput(okBody({ READ_BYTES: '99' }));
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('short-read');
    }
  });

  it('缺 END 标记 → protocol-error', () => {
    mockOutput(okBody({ BODY: null, READ_BYTES: '0' }).replace('END\n', ''));
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('未知字段 → protocol-error', () => {
    mockOutput(`OK\nEVIL x\n${okBody({ BODY: null, READ_BYTES: '0' }).split('\n').slice(1).join('\n')}`);
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('重复字段 → protocol-error', () => {
    const body = okBody({ BODY: null, READ_BYTES: '0' }).split('\n').filter((l) => l && l !== 'OK' && l !== 'END');
    const text = `OK\n${body.join('\n')}\nSIZE 4\nEND\n`;
    mockOutput(text);
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('非十进制 size → protocol-error', () => {
    mockOutput(okBody({ SIZE: '4.0', BODY: null, READ_BYTES: '0' }));
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('metadata 模式返回 BODY → protocol-error', () => {
    mockOutput(okBody({ READ_BYTES: '0' }));
    try {
      runWithFd({ mode: 'metadata' });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('read 模式缺少 BODY → protocol-error', () => {
    mockOutput(okBody({ BODY: null }));
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('非法 Base64 → protocol-error', () => {
    mockOutput(okBody({ BODY: '!!!not-base64!!!' }));
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('helper 返回 ERR 代码 → 对应错误且无正文', () => {
    mockOutput('ERR SHORT_READ\n');
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('short-read');
    }
  });

  it('空输出 → protocol-error', () => {
    mockOutput('');
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('超限输出被拒绝（不当作合法结果）', () => {
    spawnSyncMock.mockReturnValue({
      status: 0,
      stdout: Buffer.alloc(MAX_NATIVE_OUTPUT_BYTES + 1, 0x41),
      stderr: Buffer.from(''),
      error: undefined,
    });
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });
});

describe('H1-4 子进程故障（无部分正文）', () => {
  it('spawn 错误 → helper-unavailable', () => {
    spawnSyncMock.mockReturnValue({
      status: null,
      stdout: null,
      stderr: null,
      error: Object.assign(new Error('spawn failed'), { code: 'ENOENT' }),
    });
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      const e = error as InstanceType<typeof NativeHandleError>;
      expect(e.code).toBe('helper-unavailable');
      expect(e.message).not.toContain('# T');
    }
  });

  it('超时 → helper-timeout', () => {
    spawnSyncMock.mockReturnValue({
      status: null,
      stdout: null,
      stderr: null,
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    });
    try {
      runWithFd();
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('helper-timeout');
    }
  });

  it('非零退出码 → helper-failed，且不返回任何正文', () => {
    spawnSyncMock.mockReturnValue({
      status: 3,
      stdout: Buffer.from(okBody(), 'utf8'),
      stderr: Buffer.from('boom'),
      error: undefined,
    });
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      const e = error as InstanceType<typeof NativeHandleError>;
      expect(e.code).toBe('helper-failed');
      expect(e.message).not.toContain('# T');
    }
  });
});

describe('H1-5 固定 helper 脚本的结构约束', () => {
  it('脚本不含任何外部输入拼接：路径/模式/上限只经环境变量传入', async () => {
    // 本文件对 spawnSync 做了模块级 mock，因此这里只做**静态结构**断言；
    // 真实 helper + 继承 fd 的正例由 e2e/m2b2a-h1-safe.mjs 覆盖。
    const source = readFileSync(
      path.join(process.cwd(), 'src', 'main', 'security', 'native-handle.ts'),
      'utf8',
    );
    expect(source).toContain('AIWB_H1_PATH_B64');
    expect(source).toContain('AIWB_H1_MODE');
    expect(source).toContain('AIWB_H1_MAX_BYTES');
    // 结构体必须是 Pack=4（否则 BY_HANDLE_FILE_INFORMATION 字段会错位）
    expect(source).toContain('Pack = 4');
    // 必须用 -Command 而非 -File（here-string 内 C# 在 -File 下无法解析）
    expect(source).toContain("'-Command'");
    expect(source).not.toContain("'-File'");
    // 必须是 FileShare.Read
    expect(source).toContain('FileShare.Read');
    // 不得出现 Node 读取回退
    expect(source).not.toContain('.read(buffer');
  });

  it('输出上界覆盖 512 KiB 正文的 Base64 膨胀', () => {
    expect(MAX_NATIVE_OUTPUT_BYTES).toBeGreaterThanOrEqual(512 * 1024 * 2);
  });
});

describe('H1-R1 失败关闭与字段边界', () => {
  it('读前 path gate：helper 报告 final path 与批准路径不一致 → 无正文无 metadata', () => {
    mockOutput(`ERR PATH_MISMATCH_BEFORE_READ\n`);
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      const e = error as InstanceType<typeof NativeHandleError>;
      expect(e.code).toBe('path-mismatch');
      expect(e.message).not.toContain('# T');
    }
  });

  it('非磁盘文件类型被拒绝（NOT_DISK_FILE）', () => {
    mockOutput('ERR NOT_DISK_FILE\n');
    try {
      runWithFd({ mode: 'metadata' });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('not-a-file');
    }
  });

  it('status 为 null 且 signal 非空 → 失败关闭，不解析 stdout', () => {
    spawnSyncMock.mockReturnValue({
      status: null,
      signal: 'SIGTERM',
      stdout: Buffer.from(okBody(), 'utf8'),
      stderr: Buffer.from(''),
      error: undefined,
    });
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      const e = error as InstanceType<typeof NativeHandleError>;
      expect(e.code).toBe('helper-failed');
      expect(e.message).toContain('SIGTERM');
    }
  });

  it('status 为 null 且无 signal → 失败关闭', () => {
    spawnSyncMock.mockReturnValue({
      status: null,
      signal: null,
      stdout: Buffer.from(okBody(), 'utf8'),
      stderr: Buffer.from(''),
      error: undefined,
    });
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('helper-failed');
    }
  });

  it('size 超过 Number.MAX_SAFE_INTEGER → 拒绝（不输出舍入值）', () => {
    const huge = (BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString();
    mockOutput(okBody({ SIZE: huge, BODY: null, READ_BYTES: '0' }));
    try {
      runWithFd({ mode: 'metadata' });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('metadata-mismatch');
    }
  });

  it('volume serial 超出 uint32 → protocol-error', () => {
    mockOutput(okBody({ ANCHOR_VOLUME: '4294967296', NATIVE_VOLUME: '4294967296', BODY: null, READ_BYTES: '0' }));
    try {
      runWithFd({ mode: 'metadata' });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('file index 超出 uint64 → protocol-error', () => {
    const over = (0xffffffffffffffffn + 1n).toString();
    mockOutput(okBody({ ANCHOR_INDEX: over, NATIVE_INDEX: over, BODY: null, READ_BYTES: '0' }));
    try {
      runWithFd({ mode: 'metadata' });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('uint32/uint64 边界值被接受（0 与上界）', () => {
    mockOutput(
      okBody({
        ANCHOR_VOLUME: '4294967295',
        NATIVE_VOLUME: '4294967295',
        ANCHOR_INDEX: '18446744073709551615',
        NATIVE_INDEX: '18446744073709551615',
        BODY: null,
        READ_BYTES: '0',
      }),
    );
    const r = runWithFd({ mode: 'metadata' });
    expect(r.volumeSerial).toBe(4294967295n);
    expect(r.fileIndex).toBe(18446744073709551615n);
  });

  it('ERR 附带其它输出 → protocol-error（不得只取首行）', () => {
    mockOutput('ERR SHORT_READ\nOK\nSIZE 4\nEND\n');
    try {
      runWithFd({ mode: 'read', maxBytes: 4 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('非 canonical Base64（重新编码不匹配）→ protocol-error', () => {
    // "AB" 解码后再编码为 "AA==" 之类，彼此不等
    mockOutput(okBody({ SIZE: '1', READ_BYTES: '1', BODY: 'AB==' }));
    try {
      runWithFd({ mode: 'read', maxBytes: 1 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('Base64 长度不是 4 的倍数 → protocol-error', () => {
    mockOutput(okBody({ SIZE: '1', READ_BYTES: '1', BODY: 'AA=' }));
    try {
      runWithFd({ mode: 'read', maxBytes: 1 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
  });

  it('read 上限超过 512 KiB → protocol-error（不新增可配置上限）', () => {
    mockOutput(okBody());
    try {
      runWithFd({ mode: 'read', maxBytes: 512 * 1024 + 1 });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    }
    // 未启动 helper
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('批准路径为相对路径 → protocol-error（先验绝对再规范化）', () => {
    mockOutput(okBody({ BODY: null, READ_BYTES: '0' }));
    const fd = openSync(file, 'r');
    try {
      readViaNativeHandle({ approvedAbsolutePath: 'relative/doc.md', anchorFd: fd, mode: 'metadata' });
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as InstanceType<typeof NativeHandleError>).code).toBe('protocol-error');
    } finally {
      closeSync(fd);
    }
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('高位 FILETIME 仍由 BigInt 正确转换（不因 >2^53 拒绝）', () => {
    const ticks = 134375608272375900n; // > 2^53
    expect(ticks > 9007199254740991n).toBe(true);
    const ms = fileTimeTicksToUnixMs(ticks);
    expect(typeof ms).toBe('number');
    expect(Number.isSafeInteger(ms as number)).toBe(true);
    expect(Number.isFinite(new Date(ms as number).getTime())).toBe(true);
    // read 与 list 用同一函数，结果必然一致
    mockOutput(okBody({ BODY: null, READ_BYTES: '0', LAST_WRITE: ticks.toString() }));
    const meta = runWithFd({ mode: 'metadata' });
    expect(meta.lastWriteTicks).toBe(ticks);
    expect(fileTimeTicksToUnixMs(meta.lastWriteTicks)).toBe(ms);
  });
});
