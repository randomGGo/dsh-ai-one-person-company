import fs from 'node:fs/promises';
import path from 'node:path';

import {
  ArchiveAccessError,
  isBlockedSegment,
  LISTED_ONLY_TOP_DIRS,
  normalizeRelPath,
  resolveInsideRoot,
  toPosix,
} from './guard';

/**
 * 共同的可信文件读取边界（M1 P1 修复）。
 *
 * 这里集中做三件事，供「正文读取」与「正文内本地资源读取」共用：
 *
 * 1. 词法校验：相对路径规范化、拒绝上跳 / 绝对路径 / 策略禁止段 / 仅登记顶层目录；
 * 2. 最终目标校验：用 realpath 解析重解析点（junction / symlink），证明最终文件仍在档案根内，
 *    且最终路径的每一段都不命中策略禁止段，最终根相对顶层目录也非仅登记目录；
 * 3. 读取后再校验：打开前后重新解析的路径与校验时一致（尽量捕捉校验后被换掉），
 *    并在读取后核对大小是否变化，失败按「读取期间文件变化」处理而不是返回内容。
 *
 * 边界说明（不得夸大）：
 * - 这些检查把「词法路径」提升为「解析后的真实路径」校验，能拒绝先索引后被 junction /
 *   symlink 替换到根外的读取，也能拒绝任意层级指向禁止或仅登记目录的重解析。
 * - 它不是操作系统级沙箱。校验与读取之间仍存在理论上的替换窗口；本模块用「打开后按
 *   路径再次 realpath 并比对」把窗口缩到打开操作前后，并在内容长度变化时失败关闭。真正
 *   抵御并发替换需要 OS 级强制（例如受限令牌 / 句柄级路径校验），属后续阶段。
 */

/** 允许作为「正文内本地资源」展示的文件类型（仅图片，不含 SVG，避免脚本能力） */
const ALLOWED_RESOURCE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.avif',
]);

export const MAX_RESOURCE_BYTES = 8 * 1024 * 1024;

export function isAllowedResourceExtension(relOrAbsPath: string): boolean {
  return ALLOWED_RESOURCE_EXTENSIONS.has(path.extname(relOrAbsPath).toLowerCase());
}

function isInside(parentAbs: string, childAbs: string): boolean {
  const relative = path.relative(parentAbs, childAbs);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function assertNoBlockedSegmentInAbsolute(absolutePath: string): void {
  for (const segment of toPosix(absolutePath).split('/')) {
    if (segment.length === 0) continue;
    if (isBlockedSegment(segment)) {
      throw new ArchiveAccessError('blocked-segment', `策略禁止访问：${segment}`);
    }
  }
}

function assertNotListedOnlyTopDir(relPath: string): void {
  const topDir = toPosix(relPath).split('/')[0];
  if (topDir && LISTED_ONLY_TOP_DIRS.has(topDir)) {
    throw new ArchiveAccessError('not-allowed', `仅登记目录默认禁止读取：${topDir}`);
  }
}

/**
 * 把相对路径解析为「已证明位于档案根内」的真实绝对路径。
 *
 * 与 resolveInsideRoot 的差别：后者只做词法层面的字符串校验，本函数额外解析
 * 重解析点并校验最终目标与最终路径各段，因此可用于索引之后目标被替换的场景。
 */
export async function resolveTrustedRealPath(
  archiveRoot: string,
  relPath: string,
): Promise<{ relPath: string; lexicalPath: string; realPath: string }> {
  const normalized = normalizeRelPath(relPath);
  assertNotListedOnlyTopDir(normalized);
  const lexicalPath = resolveInsideRoot(archiveRoot, normalized);

  let realRoot: string;
  let realPath: string;
  try {
    realRoot = await fs.realpath(path.resolve(archiveRoot));
    realPath = await fs.realpath(lexicalPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new ArchiveAccessError('not-indexed', '目标文件已不存在（可能在索引后被移动或删除）');
    }
    throw new ArchiveAccessError('invalid-path', `无法解析目标路径：${code ?? 'unknown'}`, { cause: error });
  }

  if (!isInside(realRoot, realPath)) {
    throw new ArchiveAccessError(
      'reparse-point',
      '目标的最终位置不在档案根目录内（可能是重解析点或链接）',
    );
  }
  const realRelPath = toPosix(path.relative(realRoot, realPath));
  assertNotListedOnlyTopDir(realRelPath);
  assertNoBlockedSegmentInAbsolute(realPath);

  return { relPath: normalized, lexicalPath, realPath };
}

export interface TrustedFileHandle {
  handle: fs.FileHandle;
  /** 校验通过的真实绝对路径 */
  realPath: string;
  /** 校验通过时的真实路径（posix 相对档案根） */
  realRelPath: string;
  size: number;
  mtimeMs: number;
  /**
   * 已打开句柄自身的对象身份（dev+ino）与硬链接计数。
   *
   * M2-B2A-R1：授权决策必须绑定到**实际打开的对象**，而不是路径字符串。
   * 这个字段来自 `handle.stat()`，是句柄自己的身份，不经过任何路径重解。
   */
  identity: { dev: bigint; ino: bigint; nlink: bigint };
}

/**
 * 打开并校验一个可信文件。
 *
 * 顺序：词法校验 → realpath 校验 → 打开 → 再解析路径并比对 → 大小复核。
 * 任一步不符即关闭句柄并抛出，调用方不得使用未经校验的内容。
 */
export async function openTrustedFile(
  archiveRoot: string,
  relPath: string,
  options: { maxBytes?: number; allowExtensions?: Set<string> } = {},
): Promise<TrustedFileHandle> {
  const { realPath } = await resolveTrustedRealPath(archiveRoot, relPath);

  if (options.allowExtensions) {
    const ext = path.extname(realPath).toLowerCase();
    if (!options.allowExtensions.has(ext)) {
      throw new ArchiveAccessError('not-allowed', `不允许的本地资源类型：${ext || '（无扩展名）'}`);
    }
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(realPath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ArchiveAccessError('invalid-path', `无法打开目标文件：${code ?? 'unknown'}`, { cause: error });
  }

  try {
    // 打开后重新解析路径并复核；Windows Node 没有稳定的按 fd 取路径接口
    const fdRealPath = await realpathOfHandle(handle, realPath);

    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      throw new ArchiveAccessError('invalid-path', '目标不是普通文件');
    }
    if (options.maxBytes !== undefined && Number(stat.size) > options.maxBytes) {
      throw new ArchiveAccessError('too-large', `文件超过允许大小（${stat.size} 字节）`);
    }

    if (path.resolve(fdRealPath) !== path.resolve(realPath)) {
      throw new ArchiveAccessError('changed-during-read', '打开期间目标路径发生变化');
    }

    const realRoot = await fs.realpath(path.resolve(archiveRoot));
    if (!isInside(realRoot, path.resolve(fdRealPath))) {
      throw new ArchiveAccessError('reparse-point', '打开的最终目标不在档案根目录内');
    }

    return {
      handle,
      realPath,
      realRelPath: toPosix(path.relative(realRoot, path.resolve(fdRealPath))),
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
      identity: { dev: stat.dev, ino: stat.ino, nlink: stat.nlink },
    };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/**
 * 取「已打开句柄」对应的最终路径。
 *
 * Windows 的 Node 目前没有按 fd 取路径的稳定接口，因此退回对同一路径再次 realpath；
 * 结合随后的 stat 与读取后大小复核，能捕获「校验后被替换」的常见情况。这是本模块
 * 残余限制的边界，详见模块头注释。
 */
async function realpathOfHandle(handle: fs.FileHandle, validatedPath: string): Promise<string> {
  void handle;
  return fs.realpath(validatedPath);
}

/** 读取全部文本；读取后复核长度，长度变化视为读取期间被替换。超长时截断，不报错。 */
export async function readTrustedText(
  archiveRoot: string,
  relPath: string,
  maxBytes: number,
): Promise<{
  text: string;
  truncated: boolean;
  size: number;
  mtimeMs: number;
  realRelPath: string;
  identity: { dev: bigint; ino: bigint; nlink: bigint };
}> {
  const opened = await openTrustedFile(archiveRoot, relPath);
  try {
    const truncated = opened.size > maxBytes;
    const length = Math.min(opened.size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await opened.handle.read(buffer, 0, length, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');

    const after = await opened.handle.stat({ bigint: true });
    if (Number(after.size) !== opened.size) {
      throw new ArchiveAccessError('changed-during-read', '读取期间文件大小发生变化');
    }
    return {
      text,
      truncated,
      size: opened.size,
      mtimeMs: opened.mtimeMs,
      realRelPath: opened.realRelPath,
      identity: opened.identity,
    };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/** 读取图片等二进制资源，返回原始字节（由主进程转成 data URL 交给渲染层） */
export async function readTrustedResource(
  archiveRoot: string,
  relPath: string,
): Promise<{ bytes: Buffer; realRelPath: string; size: number }> {
  const opened = await openTrustedFile(archiveRoot, relPath, {
    maxBytes: MAX_RESOURCE_BYTES,
    allowExtensions: ALLOWED_RESOURCE_EXTENSIONS,
  });
  try {
    const buffer = Buffer.alloc(opened.size);
    const { bytesRead } = await opened.handle.read(buffer, 0, opened.size, 0);
    const after = await opened.handle.stat();
    if (after.size !== opened.size) {
      throw new ArchiveAccessError('changed-during-read', '读取期间资源文件大小发生变化');
    }
    return {
      bytes: buffer.subarray(0, bytesRead),
      realRelPath: opened.realRelPath,
      size: bytesRead,
    };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/** 把 Markdown 内相对资源引用解析成档案内相对路径；不解析绝对 / 外部 / 协议路径 */
export function resolveResourceRelPath(fromDocRelPath: string, src: string): string | null {
  if (typeof src !== 'string') return null;
  const trimmed = src.trim();
  if (trimmed.length === 0) return null;
  // 外部、协议、绝对盘符一律不处理
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return null;

  const withoutQuery = trimmed.split('?')[0]?.split('#')[0] ?? '';
  if (withoutQuery.length === 0) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return null;
  }

  const fromDir = fromDocRelPath.includes('/')
    ? fromDocRelPath.slice(0, fromDocRelPath.lastIndexOf('/'))
    : '';
  const base = decoded.startsWith('/') ? decoded.slice(1) : `${fromDir}/${decoded}`;

  const stack: string[] = [];
  for (const part of toPosix(base).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      // 上跳出档案根后不再是「档案内资源」
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  if (stack.length === 0) return null;

  const candidate = stack.join('/');
  // 这里只做候选构造；真正的放行判定仍由 resolveTrustedRealPath / openTrustedFile 完成
  return candidate;
}
