import { spawnSync } from 'node:child_process';
import { statSync as fsStatSync } from 'node:fs';
import path from 'node:path';

/**
 * 受控 helper：从**同一个已打开句柄**取得其最终路径（Windows）。
 *
 * ## 为什么需要它
 *
 * Node 的 `FileHandle` 没有暴露 `GetFinalPathNameByHandleW`。分开调用 pathname
 * `lstat` / `realpath` 得到的是"路径"的快照，不能证明句柄当前位于何处。
 * 本 helper 让 Windows 内核回答「这个句柄指向哪个最终路径」，并且会穿透 junction、
 * 反映 rename 后的新名字——这正是合同要求的句柄级归属证明。
 *
 * ## 受控约束（本文件即接口边界）
 *
 * - 只接收一个**已打开的 fd**（由主进程继承为 stdin），不接收路径、命令、脚本或任意输入；
 * - PowerShell 脚本是**固定常量**，不做字符串拼接，不接受外部参数；
 * - 只调用两个 Win32 函数：`GetStdHandle(-10)` 与 `GetFinalPathNameByHandleW`；
 * - 输出只有一行最终路径（或 `ERR:<code>`），由调用方解析；
 * - 每次调用都 `windowsHide: true`，不弹窗。
 *
 * 若 helper 无法执行、返回空或报错，调用方必须 fail closed（见 object-location.ts）。
 */

/** 固定脚本：不拼接任何外部输入 */
const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -Namespace AiWbNative -Name FinalPath -MemberDefinition @"
[DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
public static extern uint GetFinalPathNameByHandleW(System.IntPtr hFile, System.Text.StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);
[DllImport("kernel32.dll", SetLastError=true)]
public static extern System.IntPtr GetStdHandle(int nStdHandle);
"@
$handle = [AiWbNative.FinalPath]::GetStdHandle(-10)
if ($handle -eq [System.IntPtr]::Zero -or $handle -eq [System.IntPtr]::new(-1)) {
  Write-Output "ERR:NO_STDIN_HANDLE"
  exit 0
}
$buffer = New-Object System.Text.StringBuilder 4096
$len = [AiWbNative.FinalPath]::GetFinalPathNameByHandleW($handle, $buffer, 4096, 0)
if ($len -eq 0) {
  $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
  Write-Output ("ERR:WIN32_" + $code)
  exit 0
}
# M2-B2A-R5：返回值是所需字符数（含结尾 NUL）。>= 4096 表示缓冲区不足，
# 此时 buffer 内容不是完整路径 —— 绝不能序列化成路径使用，直接失败关闭。
if ($len -ge 4096) {
  Write-Output "ERR:BUFFER_TOO_SMALL"
  exit 0
}
$bytes = [System.Text.Encoding]::UTF8.GetBytes($buffer.ToString())
$stdout = [Console]::OpenStandardOutput()
$stdout.Write($bytes, 0, $bytes.Length)
$stdout.Flush()
`;

/** 固定 buffer 的宽字符容量（见 HELPER_SCRIPT 的 4096） */
const HELPER_BUFFER_CHARS = 4096;
/** 允许的输出上限：留出余量，超出即视为不可信 */
const MAX_HELPER_OUTPUT_CHARS = HELPER_BUFFER_CHARS - 1;

/**
 * 解析受信任的 Windows PowerShell 绝对路径。
 *
 * 只使用 `SystemRoot`（系统环境变量）拼接标准位置，**不搜索 PATH**、不读注册表、
 * 不加配置。以下任一情况都返回 null，调用方据此 fail closed（M2-B2A-R5）：
 *
 * - `SystemRoot` 为空 / 全空白；
 * - `SystemRoot` 不是绝对路径（例如被设成 `.` 之类相对值）；
 * - 拼接出的 candidate 不是绝对路径；
 * - candidate 不是普通文件（stat 失败或类型不符）。
 *
 * 真实的 Windows 系统绝对路径（如 `C:\Windows`）照常通过。
 */
export function resolveSystemPowershell(): string | null {
  const systemRoot = process.env.SystemRoot;
  // 1) 空值 / 空白值直接拒绝
  if (typeof systemRoot !== 'string' || systemRoot.trim().length === 0) return null;
  // 2) 相对 SystemRoot 拒绝：避免被 cwd 影响而指向非系统位置
  if (!path.isAbsolute(systemRoot)) return null;

  const candidate = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // 3) candidate 必须是绝对路径
  if (!path.isAbsolute(candidate)) return null;

  // 4) 必须是普通文件
  try {
    return fsStatSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

export class HandlePathError extends Error {
  readonly code: 'helper-unavailable' | 'helper-failed' | 'non-windows';

  constructor(code: HandlePathError['code'], message: string) {
    super(message);
    this.name = 'HandlePathError';
    this.code = code;
  }
}

/** 超出 SCOPE 文档描述的返回形状 */
export interface HandleFinalPath {
  /** 去掉 `\\?\` 前缀后的绝对路径 */
  path: string;
  /** 原始输出，供审计 */
  raw: string;
}

/** 去掉 Windows 扩展路径前缀（`\\?\` 与 `\\?\UNC\`） */
export function stripExtendedPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

/**
 * 从一个**已打开的 fd** 取得最终路径。
 *
 * 只允许在 Windows 上使用；其他平台抛 `non-windows`，调用方据此 fail closed。
 */
export function finalPathOfFd(fd: number): HandleFinalPath {
  if (process.platform !== 'win32') {
    throw new HandlePathError('non-windows', '句柄路径 helper 仅在 Windows 上实现');
  }

  // M2-B2A-R4：不用裸 `powershell.exe`（会走 PATH 查找），改为受信任的系统绝对路径。
  // 不读注册表、不加配置、不加依赖：只按 SystemRoot 拼出标准位置。
  const powershellPath = resolveSystemPowershell();
  if (!powershellPath) {
    throw new HandlePathError('helper-unavailable', '找不到受信任的 Windows PowerShell 绝对路径');
  }

  const result = spawnSync(
    powershellPath,
    ['-NoProfile', '-NonInteractive', '-Command', HELPER_SCRIPT],
    {
      // 把已打开的 fd 作为子进程 stdin 继承，helper 用 GetStdHandle(-10) 取得它
      stdio: [fd, 'pipe', 'ignore'],
      // 不指定 encoding：拿 Buffer，由本模块按 UTF-8 解码，
      // 避免 Node 侧用系统 ACP 解码导致中文路径损坏。
      encoding: 'buffer',
      windowsHide: true,
      timeout: 20000,
    },
  );

  if (result.error) {
    throw new HandlePathError('helper-unavailable', `句柄路径 helper 无法启动：${result.error.message}`);
  }
  if (typeof result.status === 'number' && result.status !== 0) {
    throw new HandlePathError('helper-failed', `句柄路径 helper 退出码 ${result.status}`);
  }

  const stdoutBuffer = result.stdout as unknown as Buffer | null;
  if (!stdoutBuffer || stdoutBuffer.length === 0) {
    throw new HandlePathError('helper-failed', '句柄路径 helper 未返回任何内容');
  }

  const raw = stdoutBuffer.toString('utf8').trim();
  if (raw.length === 0) {
    throw new HandlePathError('helper-failed', '句柄路径 helper 未返回任何内容');
  }
  if (raw.startsWith('ERR:')) {
    throw new HandlePathError('helper-failed', `句柄路径 helper 报错：${raw.slice(4)}`);
  }
  // 固定 buffer 是 4096 个宽字符；若返回内容异常长（缓冲不足或非预期输出），
  // 说明证明链路不可信，拒绝而不是截断后当作路径使用。
  if (raw.length > MAX_HELPER_OUTPUT_CHARS) {
    throw new HandlePathError('helper-failed', `句柄路径 helper 输出超出预期长度：${raw.length}`);
  }

  return { path: stripExtendedPrefix(raw), raw };
}
