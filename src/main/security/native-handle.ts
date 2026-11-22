import { spawnSync } from 'node:child_process';
import { statSync as fsStatSync } from 'node:fs';
import path from 'node:path';

/**
 * M2-B2A-H1：受限**原生句柄**读取。
 *
 * ## 解决什么问题
 *
 * R3 已经用「Node 打开句柄 → helper 取该句柄的最终路径」证明了*位置*归属。
 * 但 metadata 与正文仍然由 Node `FileHandle` 读取 —— 也就是说，
 * 「证明过的那个句柄」与「真正读字节的句柄」是同一个 Node 句柄，而不是
 * 一个在**读前**就被 Win32 重新核验过、并且以 `FileShare.Read` 限制过的原生句柄。
 *
 * H1 把 metadata/read 收敛到**同一个受限 native read handle**上：
 *
 * 1. Main 先用 Node 只读打开目标作为 **anchor**（并持有至结束），完成 registry
 *    身份、固定 root、精确路径、普通文件、`nlink === 1` 等现有前置检查；
 * 2. 把该 anchor 的 fd 通过 **stdio 继承**给固定的 Windows 系统绝对 PowerShell
 *    helper（参数只经环境变量传入，绝不拼进脚本源码）；
 * 3. helper 以 `FileAccess.Read, FileShare.Read` 打开**已批准的绝对目标**，
 *    逐字段比对 anchor 与 native handle 的 Win32 `VolumeSerialNumber` 与
 *    `FileIndex`；再确认普通文件、`nlink === 1`、精确 size 与最后写入时间；
 * 4. 正文**只**从该 native handle 有界读取，并在同一 handle 上读后复核
 *    identity / final path / file type / nlink / size / 时间；
 * 5. Main 再独立核对 helper 协议与全部字段 —— 不信任 helper 的 `ok` 标志。
 *
 * ## 不做什么
 *
 * - **不**把 Node 读取作为失败回退（fail closed）；
 * - **不**假设 Node `dev/ino` 与 Win32 ID 数值等价：Main 用 Node ID 锚定 registry，
 *   helper 只证明「继承的 anchor 与它新开的 native handle 是同一对象」；
 * - 不加 AbortSignal / 取消协议 / 两阶段会话 / 后台 helper；
 * - `FileShare.Read` 只是**普通文件 handle 共享限制**，不是 OS 沙箱，也不锁祖先目录。
 *
 * ## 为什么结构体必须 `Pack = 4`
 *
 * `BY_HANDLE_FILE_INFORMATION` 是「DWORD + 3×LARGE_INTEGER + 6×DWORD」交替布局。
 * C# 默认按 8 字节对齐 `long`，会把后续 `DWORD` 字段推到错误偏移 —— 实测会读到
 * `NumberOfLinks = 6619136`、`VolumeSerialNumber = 0` 这种垃圾值。必须 `Pack = 4`。
 *
 * ## 调用形式
 *
 * 本实现固定以 -NoProfile -NonInteractive -Command <固定脚本内容> 启动 helper：
 * 参数只经环境变量传入，脚本内容不拼接任何外部输入。
 * 不使用 `-ExecutionPolicy` 开关（改由宿主策略决定），也不使用 `-File`。
 */


/**
 * 固定 helper 脚本。**不做任何字符串拼接**：目标路径 / 模式 / 上限一律经环境变量传入。
 *
 * 输出协议（严格、单一、有界）：
 * - 成功：`OK\n<k> <v>\n...\nEND\n`
 * - 失败：`ERR <CODE>\n`
 */
const NATIVE_HELPER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$cs = @"
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace AiWbH1Native {
  // Pack=4 是必须的：BY_HANDLE_FILE_INFORMATION 是 DWORD/LARGE_INTEGER 交替布局，
  // C# 默认 8 字节对齐会把后续 DWORD 推到错误偏移。
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  public struct FileInfo {
    public uint FileAttributes;
    public long CreationTime;
    public long LastAccessTime;
    public long LastWriteTime;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  public static class Handle {
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle h, out FileInfo i);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder b, uint cch, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int n);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint GetFileType(SafeFileHandle h);

    const uint FILE_TYPE_UNKNOWN = 0x0000;
    const uint FILE_TYPE_DISK = 0x0001;

    static ulong Combine(uint high, uint low) { return ((ulong)high << 32) | (ulong)low; }

    static void Emit(string text) {
      var bytes = Encoding.UTF8.GetBytes(text);
      var so = Console.OpenStandardOutput();
      so.Write(bytes, 0, bytes.Length);
      so.Flush();
    }

    static void Fail(string code) { Emit("ERR " + code + "\n"); }

    static string FinalPath(SafeFileHandle h) {
      var buf = new StringBuilder(4096);
      uint len = GetFinalPathNameByHandleW(h, buf, 4096, 0);
      if (len == 0) return null;
      if (len >= 4096) return null;
      string p = buf.ToString();
      if (p.StartsWith(@"\\?\")) p = p.Substring(4);
      return p;
    }

    public static void Run() {
      try {
        string path64 = Environment.GetEnvironmentVariable("AIWB_H1_PATH_B64");
        string mode = Environment.GetEnvironmentVariable("AIWB_H1_MODE");
        string maxText = Environment.GetEnvironmentVariable("AIWB_H1_MAX_BYTES");

        if (String.IsNullOrEmpty(path64)) { Fail("BAD_PARAMS"); return; }
        if (mode != "metadata" && mode != "read") { Fail("BAD_PARAMS"); return; }

        long maxBytes = 0;
        if (mode == "read") {
          if (!Int64.TryParse(maxText, out maxBytes)) { Fail("BAD_PARAMS"); return; }
          if (maxBytes < 0) { Fail("BAD_PARAMS"); return; }
        }

        string target;
        try { target = Encoding.UTF8.GetString(Convert.FromBase64String(path64)); }
        catch { Fail("BAD_PARAMS"); return; }

        IntPtr anchorRaw = GetStdHandle(-10);
        if (anchorRaw == IntPtr.Zero || anchorRaw == new IntPtr(-1)) { Fail("NO_STDIN_HANDLE"); return; }
        var anchor = new SafeFileHandle(anchorRaw, false);

        FileInfo ai;
        if (!GetFileInformationByHandle(anchor, out ai)) { Fail("ANCHOR_INFO_FAILED"); return; }

        FileStream fs;
        try {
          fs = new FileStream(target, FileMode.Open, FileAccess.Read, FileShare.Read, 4096, FileOptions.None);
        } catch (UnauthorizedAccessException) { Fail("OPEN_DENIED"); return; }
        catch (FileNotFoundException) { Fail("NOT_FOUND"); return; }
        catch (DirectoryNotFoundException) { Fail("NOT_FOUND"); return; }
        catch (IOException) { Fail("OPEN_IO_ERROR"); return; }

        using (fs) {
          var nh = fs.SafeFileHandle;
          FileInfo ni;
          if (!GetFileInformationByHandle(nh, out ni)) { Fail("NATIVE_INFO_FAILED"); return; }

          // 1) 继承 anchor 与 native handle 必须是同一对象（Win32 字段逐项比对）
          if (ai.VolumeSerialNumber != ni.VolumeSerialNumber) { Fail("IDENTITY_MISMATCH_VOLUME"); return; }
          if (Combine(ai.FileIndexHigh, ai.FileIndexLow) != Combine(ni.FileIndexHigh, ni.FileIndexLow)) {
            Fail("IDENTITY_MISMATCH_INDEX");
            return;
          }

          // 2) 读前 path gate：**先取 native final path**，并在任何读取/metadata 输出之前
          //    与 Main 批准的精确 target 逐字比较（Windows 大小写不敏感）。
          //    target 已由 Main 用固定 root + 已验证 relPath/finalPath 证明，这里只做等式确认。
          string finalPath = FinalPath(nh);
          if (finalPath == null) { Fail("FINALPATH_FAILED"); return; }
          if (!String.Equals(finalPath, target, StringComparison.OrdinalIgnoreCase)) {
            Fail("PATH_MISMATCH_BEFORE_READ");
            return;
          }

          // 3) 同一 native handle 的文件类型：只接受 FILE_TYPE_DISK
          uint ft = GetFileType(nh);
          if (ft != FILE_TYPE_DISK) { Fail("NOT_DISK_FILE"); return; }

          // 4) 普通文件 / 硬链接
          if ((ni.FileAttributes & 0x10) != 0) { Fail("IS_DIRECTORY"); return; }
          if (ni.NumberOfLinks != 1) { Fail("NLINK_NOT_ONE"); return; }

          ulong size = Combine(ni.FileSizeHigh, ni.FileSizeLow);
          long writeTicks = ni.LastWriteTime;
          long readBytes = 0;
          byte[] body = null;

          if (mode == "read") {
            long want = (long)Math.Min(size, (ulong)maxBytes);
            if (want > 0) {
              body = new byte[want];
              int total = 0;
              while (total < want) {
                int n = fs.Read(body, total, (int)(want - total));
                if (n <= 0) break;
                total += n;
              }
              // 短读明确拒绝：实际读取必须精确等于 min(size, cap)
              if (total != want) { Fail("SHORT_READ"); return; }
            } else {
              body = new byte[0];
            }
            readBytes = want;

            // 5) 同一 handle 上读后复核
            FileInfo post;
            if (!GetFileInformationByHandle(nh, out post)) { Fail("POST_INFO_FAILED"); return; }
            if (post.VolumeSerialNumber != ni.VolumeSerialNumber) { Fail("POST_IDENTITY_CHANGED"); return; }
            if (Combine(post.FileIndexHigh, post.FileIndexLow) != Combine(ni.FileIndexHigh, ni.FileIndexLow)) {
              Fail("POST_IDENTITY_CHANGED");
              return;
            }
            if ((post.FileAttributes & 0x10) != 0) { Fail("POST_IS_DIRECTORY"); return; }
            if (post.NumberOfLinks != 1) { Fail("POST_NLINK_CHANGED"); return; }
            if (Combine(post.FileSizeHigh, post.FileSizeLow) != size) { Fail("POST_SIZE_CHANGED"); return; }
            if (post.LastWriteTime != ni.LastWriteTime) { Fail("POST_TIME_CHANGED"); return; }
            if (GetFileType(nh) != FILE_TYPE_DISK) { Fail("POST_NOT_DISK_FILE"); return; }

            string postPath = FinalPath(nh);
            if (postPath == null) { Fail("POST_FINALPATH_FAILED"); return; }
            if (!String.Equals(postPath, finalPath, StringComparison.OrdinalIgnoreCase)) {
              Fail("POST_FINALPATH_CHANGED");
              return;
            }
          }

          var sb = new StringBuilder();
          sb.Append("OK\n");
          sb.Append("ANCHOR_VOLUME ").Append(ai.VolumeSerialNumber.ToString()).Append('\n');
          sb.Append("ANCHOR_INDEX ").Append(Combine(ai.FileIndexHigh, ai.FileIndexLow).ToString()).Append('\n');
          sb.Append("NATIVE_VOLUME ").Append(ni.VolumeSerialNumber.ToString()).Append('\n');
          sb.Append("NATIVE_INDEX ").Append(Combine(ni.FileIndexHigh, ni.FileIndexLow).ToString()).Append('\n');
          sb.Append("FINAL_PATH ").Append(finalPath).Append('\n');
          sb.Append("NLINK ").Append(ni.NumberOfLinks.ToString()).Append('\n');
          sb.Append("SIZE ").Append(size.ToString()).Append('\n');
          sb.Append("LAST_WRITE ").Append(writeTicks.ToString()).Append('\n');
          sb.Append("READ_BYTES ").Append(readBytes.ToString()).Append('\n');
          if (mode == "read") {
            sb.Append("BODY ").Append(Convert.ToBase64String(body)).Append('\n');
          }
          sb.Append("END\n");
          Emit(sb.ToString());
        }
      } catch (Exception e) {
        Fail("EXC_" + e.GetType().Name);
      }
    }
  }
}
"@

Add-Type -TypeDefinition $cs -Language CSharp
[AiWbH1Native.Handle]::Run()
`;

/** 512 KiB 正文按 Base64 膨胀后的上界 + 固定 envelope 余量 */
export const MAX_NATIVE_OUTPUT_BYTES = 2 * 1024 * 1024;

/**
 * 正文读取的硬上限（与既有 `MAX_BROKER_READ_BYTES` 一致，512 KiB）。
 *
 * M2-B2A-H1-R1：read 上限必须是 `[0, 本值]` 内的整数；**不新增可配置上限**。
 */
export const MAX_BROKER_READ_BYTES_LIMIT = 512 * 1024;

/** uint32 上界 / uint64 上界（用于字段范围校验；不做数值编码假设） */
const UINT32_MAX = 0xffffffffn;
const UINT64_MAX = 0xffffffffffffffffn;

export class NativeHandleError extends Error {
  readonly code:
    | 'helper-unavailable'
    | 'non-windows'
    | 'identity-mismatch'
    | 'path-mismatch'
    | 'not-a-file'
    | 'hardlink-alias'
    | 'metadata-mismatch'
    | 'short-read'
    | 'protocol-error'
    | 'helper-timeout'
    | 'helper-failed';

  constructor(code: NativeHandleError['code'], message: string) {
    super(message);
    this.name = 'NativeHandleError';
    this.code = code;
  }
}

/** 原生读取结果：全部字段由 Main 独立解析、独立校验后填充 */
export interface NativeReadResult {
  volumeSerial: bigint;
  fileIndex: bigint;
  /** helper 给出的该 native handle 最终路径（已去 `\\?\` 前缀） */
  finalPath: string;
  nlink: bigint;
  size: bigint;
  /** 最后写入时间，原始 64 位 FILETIME ticks（自 1601-01-01） */
  lastWriteTicks: bigint;
  readBytes: bigint;
  /** 仅 read 模式：有界读取到的正文字节 */
  body: Buffer | null;
}
/** FILETIME ticks 与 Unix epoch 之间的固定偏移（100ns 单位） */
const FILETIME_UNIX_EPOCH_DIFF_MS = 11644473600000n;


/** 十进制字符串 → bigint；必须是纯数字，拒绝 `+`/`-`/空白/小数 */
function parseUnsignedDecimal(value: string, field: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new NativeHandleError('protocol-error', `helper 字段 ${field} 不是合法的无符号十进制数`);
  }
  return BigInt(value);
}

/** uint32 字段：必须 <= 2^32-1 */
function parseUint32(value: string, field: string): bigint {
  const n = parseUnsignedDecimal(value, field);
  if (n > UINT32_MAX) {
    throw new NativeHandleError('protocol-error', `helper 字段 ${field} 超出 uint32 范围`);
  }
  return n;
}

/** uint64 字段：必须 <= 2^64-1 */
function parseUint64(value: string, field: string): bigint {
  const n = parseUnsignedDecimal(value, field);
  if (n > UINT64_MAX) {
    throw new NativeHandleError('protocol-error', `helper 字段 ${field} 超出 uint64 范围`);
  }
  return n;
}

/**
 * 安全整数校验：把 bigint 转成既有 `number` 字段前调用。
 *
 * M2-B2A-H1-R1：`size` 必须是非负安全整数，且 native size 不得超过
 * `Number.MAX_SAFE_INTEGER`；否则**拒绝**而不是输出舍入值。
 */
export function toSafeSize(value: bigint, field: string): number {
  if (value < 0n) {
    throw new NativeHandleError('protocol-error', `字段 ${field} 为负数`);
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new NativeHandleError('metadata-mismatch', `字段 ${field} 超出安全整数范围，拒绝输出舍入值`);
  }
  return Number(value);
}

/**
 * FILETIME ticks → Unix 毫秒。
 *
 * M2-B2A-H1-R1：**原始 ticks 通常大于 2^53，不得因此拒绝** —— 必须全程用 BigInt
 * 换算，只在结果毫秒上做有效性检查；绝不把原始 ticks 转 Number。
 */
export function fileTimeTicksToUnixMs(ticks: bigint): number | null {
  if (ticks < 0n) return null;
  if (ticks > UINT64_MAX) return null;
  const ms = ticks / 10000n - FILETIME_UNIX_EPOCH_DIFF_MS;
  // 只接受可被 Number 精确表示的范围（约 ±285 年），超出即拒绝
  if (ms > 9_000_000_000_000n || ms < -9_000_000_000_000n) return null;
  const asNumber = Number(ms);
  if (!Number.isSafeInteger(asNumber)) return null;
  // Date 范围有效性（±8.64e15 ms）
  if (!Number.isFinite(new Date(asNumber).getTime())) return null;
  return asNumber;
}

/** 解析固定协议；任何未知字段 / 多余输出 / 缺字段都拒绝 */
function parseNativeOutput(stdout: Buffer): Map<string, string> {
  const text = stdout.toString('utf8');
  if (text.length === 0) {
    throw new NativeHandleError('protocol-error', 'native helper 未返回任何内容');
  }
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) {
    throw new NativeHandleError('protocol-error', 'native helper 输出为空');
  }
  if (lines[0].startsWith('ERR ')) {
    const code = lines[0].slice(4).trim();
    // M2-B2A-H1-R1：ERR 只能是**单行错误码**；附带任何其它输出都必须失败关闭。
    if (lines.length !== 1) {
      throw new NativeHandleError('protocol-error', 'ERR 输出附带其它内容，拒绝解析');
    }
    if (code.length === 0 || /\s/.test(code)) {
      throw new NativeHandleError('protocol-error', 'native helper 返回畸形错误码');
    }
    throw new NativeHandleError(mapHelperErrorCode(code), `native helper 拒绝：${code}`);
  }
  if (lines[0] !== 'OK') {
    throw new NativeHandleError('protocol-error', 'native helper 首个标记不是 OK');
  }
  if (lines[lines.length - 1] !== 'END') {
    throw new NativeHandleError('protocol-error', 'native helper 输出未以 END 结束');
  }

  const allowed = new Set([
    'ANCHOR_VOLUME',
    'ANCHOR_INDEX',
    'NATIVE_VOLUME',
    'NATIVE_INDEX',
    'FINAL_PATH',
    'NLINK',
    'SIZE',
    'LAST_WRITE',
    'READ_BYTES',
    'BODY',
  ]);
  const fields = new Map<string, string>();
  for (const line of lines.slice(1, -1)) {
    const space = line.indexOf(' ');
    if (space <= 0) {
      throw new NativeHandleError('protocol-error', 'native helper 输出含畸形行');
    }
    const key = line.slice(0, space);
    if (!allowed.has(key)) {
      throw new NativeHandleError('protocol-error', `native helper 输出含未知字段：${key}`);
    }
    if (fields.has(key)) {
      throw new NativeHandleError('protocol-error', `native helper 输出含重复字段：${key}`);
    }
    fields.set(key, line.slice(space + 1));
  }
  return fields;
}

function mapHelperErrorCode(code: string): NativeHandleError['code'] {
  switch (code) {
    case 'IDENTITY_MISMATCH_VOLUME':
    case 'IDENTITY_MISMATCH_INDEX':
    case 'POST_IDENTITY_CHANGED':
      return 'identity-mismatch';
    case 'NLINK_NOT_ONE':
    case 'POST_NLINK_CHANGED':
      return 'hardlink-alias';
    case 'IS_DIRECTORY':
    case 'POST_IS_DIRECTORY':
      return 'not-a-file';
    case 'POST_SIZE_CHANGED':
    case 'POST_TIME_CHANGED':
    case 'POST_FINALPATH_CHANGED':
      return 'metadata-mismatch';
    case 'SHORT_READ':
      return 'short-read';
    case 'NO_STDIN_HANDLE':
    case 'OPEN_DENIED':
    case 'OPEN_IO_ERROR':
      return 'helper-failed';
    case 'NOT_FOUND':
    case 'FINALPATH_FAILED':
    case 'POST_FINALPATH_FAILED':
    // M2-B2A-H1-R1：helper 读前 path gate 与文件类型门
    case 'PATH_MISMATCH_BEFORE_READ':
      return 'path-mismatch';
    case 'NOT_DISK_FILE':
    case 'POST_NOT_DISK_FILE':
      return 'not-a-file';
    default:
      return 'helper-failed';
  }
}

/** 与 handle-path.ts 一致的受信任 PowerShell 绝对路径解析（不搜索 PATH） */
function resolveSystemPowershell(): string | null {
  const systemRoot = process.env.SystemRoot;
  if (typeof systemRoot !== 'string' || systemRoot.trim().length === 0) return null;
  if (!path.isAbsolute(systemRoot)) return null;
  const candidate = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!path.isAbsolute(candidate)) return null;
  try {
    return fsStatSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

export interface NativeReadOptions {
  /** Main 已批准的精确绝对目标路径 */
  approvedAbsolutePath: string;
  /** Node anchor 的 fd（已打开、已通过前置校验，调用方负责关闭） */
  anchorFd: number;
  mode: 'metadata' | 'read';
  /** read 模式下允许读取的上限字节（调用方传 MAX_BROKER_READ_BYTES） */
  maxBytes?: number;
}

/**
 * 在**已批准的绝对目标**上，用继承的 anchor fd 证明同一性，并从新 native handle
 * 读取 metadata 或正文。任何一步不符都抛错；**绝不回退到 Node 读取**。
 */
export function readViaNativeHandle(options: NativeReadOptions): NativeReadResult {
  if (process.platform !== 'win32') {
    throw new NativeHandleError('non-windows', '原生句柄读取仅在 Windows 上实现');
  }

  // M2-B2A-H1-R1：**先确认输入本身是绝对路径**，再做规范化。
  // 否则 `path.resolve` 会把相对值静默按 cwd 拼接成一个看似合法的绝对路径。
  const rawApproved = options.approvedAbsolutePath;
  if (typeof rawApproved !== 'string' || rawApproved.length === 0) {
    throw new NativeHandleError('protocol-error', '批准路径为空');
  }
  if (!path.isAbsolute(rawApproved)) {
    throw new NativeHandleError('protocol-error', '批准路径不是绝对路径');
  }
  const approved = path.resolve(rawApproved);
  if (!path.isAbsolute(approved) || approved.length === 0) {
    throw new NativeHandleError('protocol-error', '批准路径规范化后不是绝对路径');
  }
  if (options.mode !== 'metadata' && options.mode !== 'read') {
    throw new NativeHandleError('protocol-error', '不支持的读取模式');
  }

  // 读取上限必须是 [0, MAX_BROKER_READ_BYTES] 内的整数；不新增可配置上限。
  const maxBytes = options.mode === 'read' ? (options.maxBytes ?? 0) : 0;
  if (options.mode === 'read') {
    if (!Number.isInteger(maxBytes) || maxBytes < 0) {
      throw new NativeHandleError('protocol-error', '读取上限必须是非负整数');
    }
    if (maxBytes > MAX_BROKER_READ_BYTES_LIMIT) {
      throw new NativeHandleError('protocol-error', '读取上限超过 512 KiB 上限');
    }
  }

  const powershellPath = resolveSystemPowershell();
  if (!powershellPath) {
    throw new NativeHandleError('helper-unavailable', '找不到受信任的 Windows PowerShell 绝对路径');
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AIWB_H1_PATH_B64: Buffer.from(approved, 'utf8').toString('base64'),
    AIWB_H1_MODE: options.mode,
    AIWB_H1_MAX_BYTES: String(maxBytes),
  };

  const result = spawnSync(
    powershellPath,
    ['-NoProfile', '-NonInteractive', '-Command', NATIVE_HELPER_SCRIPT],
    {
      // 已打开的 Node anchor fd 作为子进程 stdin 继承
      stdio: [options.anchorFd, 'pipe', 'ignore'],
      encoding: 'buffer',
      windowsHide: true,
      timeout: 20000,
      maxBuffer: MAX_NATIVE_OUTPUT_BYTES,
      env,
    },
  );

  if (result.error) {
    const message = result.error.message;
    if (/ETIMEDOUT|timed?\s?out/i.test(message)) {
      throw new NativeHandleError('helper-timeout', `native helper 超时：${message}`);
    }
    throw new NativeHandleError('helper-unavailable', `native helper 无法启动：${message}`);
  }

  // M2-B2A-H1-R1：只有 **status 严格为 0 且 signal 为空** 才允许解析输出。
  // 之前只用 `typeof status === 'number'` 判断，status 为 null 且无 spawn error 时
  // 仍会去解析 stdout —— 那可能是不完整输出。
  if (result.signal !== null && result.signal !== undefined) {
    throw new NativeHandleError('helper-failed', `native helper 被信号终止：${String(result.signal)}`);
  }
  if (result.status !== 0) {
    throw new NativeHandleError(
      'helper-failed',
      `native helper 未正常退出：status=${String(result.status)}`,
    );
  }

  const stdout = result.stdout as unknown as Buffer | null;
  if (!stdout || stdout.length === 0) {
    throw new NativeHandleError('protocol-error', 'native helper 未返回任何内容');
  }
  if (stdout.length > MAX_NATIVE_OUTPUT_BYTES) {
    throw new NativeHandleError('protocol-error', 'native helper 输出超出上界');
  }

  const fields = parseNativeOutput(stdout);

  const required = ['ANCHOR_VOLUME', 'ANCHOR_INDEX', 'NATIVE_VOLUME', 'NATIVE_INDEX', 'FINAL_PATH', 'NLINK', 'SIZE', 'LAST_WRITE', 'READ_BYTES'];
  for (const key of required) {
    if (!fields.has(key)) {
      throw new NativeHandleError('protocol-error', `native helper 缺少字段：${key}`);
    }
  }
  if (options.mode === 'read' && !fields.has('BODY')) {
    throw new NativeHandleError('protocol-error', 'native helper 缺少 BODY 字段');
  }
  if (options.mode === 'metadata' && fields.has('BODY')) {
    throw new NativeHandleError('protocol-error', 'metadata 模式不得返回正文');
  }

  // ---- Main 独立核对（不信任 helper 的 OK） ----
  // volume serial 限定 uint32；file index / size / FILETIME ticks 验证为 uint64。
  const anchorVolume = parseUint32(fields.get('ANCHOR_VOLUME')!, 'ANCHOR_VOLUME');
  const anchorIndex = parseUint64(fields.get('ANCHOR_INDEX')!, 'ANCHOR_INDEX');
  const nativeVolume = parseUint32(fields.get('NATIVE_VOLUME')!, 'NATIVE_VOLUME');
  const nativeIndex = parseUint64(fields.get('NATIVE_INDEX')!, 'NATIVE_INDEX');

  if (anchorVolume !== nativeVolume || anchorIndex !== nativeIndex) {
    throw new NativeHandleError('identity-mismatch', 'anchor 与 native handle 不是同一对象');
  }

  const finalPath = fields.get('FINAL_PATH')!;
  if (typeof finalPath !== 'string' || finalPath.length === 0 || /[\r\n]/.test(finalPath)) {
    throw new NativeHandleError('protocol-error', 'native helper 返回的最终路径非法');
  }
  // Main 侧再确认：native handle 的最终路径必须就是已批准路径（Windows 大小写不敏感比较）
  if (finalPath.toLowerCase() !== approved.toLowerCase()) {
    throw new NativeHandleError('path-mismatch', 'native handle 最终路径与批准路径不一致');
  }

  const nlink = parseUint64(fields.get('NLINK')!, 'NLINK');
  if (nlink !== 1n) {
    throw new NativeHandleError('hardlink-alias', '该文件有多个硬链接，无法排除受限目录别名');
  }

  const size = parseUint64(fields.get('SIZE')!, 'SIZE');
  // M2-B2A-H1-R1：size 必须可安全表示为既有 number 字段，否则拒绝（不输出舍入值）
  toSafeSize(size, 'SIZE');
  const lastWriteTicks = parseUint64(fields.get('LAST_WRITE')!, 'LAST_WRITE');
  const readBytes = parseUint64(fields.get('READ_BYTES')!, 'READ_BYTES');

  let body: Buffer | null = null;
  if (options.mode === 'read') {
    const encoded = fields.get('BODY')!;
    // M2-B2A-H1-R1：canonical Base64 —— 合法字符集、长度 %4==0、重新编码逐字相同
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
      throw new NativeHandleError('protocol-error', 'BODY 不是合法的 canonical Base64');
    }
    body = Buffer.from(encoded, 'base64');
    if (body.toString('base64') !== encoded) {
      throw new NativeHandleError('protocol-error', 'BODY 不是规范的 canonical Base64（重新编码不匹配）');
    }
    // Main 独立校验：实际长度必须等于 min(size, cap)，且与 READ_BYTES 一致
    const cap = BigInt(maxBytes);
    const expected = size < cap ? size : cap;
    if (BigInt(body.length) !== expected) {
      throw new NativeHandleError('short-read', 'native 读取长度与 min(size, 上限) 不符');
    }
    if (readBytes !== expected) {
      throw new NativeHandleError('short-read', 'native READ_BYTES 与实际长度不符');
    }
  } else if (readBytes !== 0n) {
    throw new NativeHandleError('protocol-error', 'metadata 模式不得报告读取字节');
  }

  return {
    volumeSerial: nativeVolume,
    fileIndex: nativeIndex,
    finalPath,
    nlink,
    size,
    lastWriteTicks,
    readBytes,
    body,
  };
}
