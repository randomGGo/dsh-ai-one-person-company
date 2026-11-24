import path from 'node:path';

/**
 * 档案访问边界（M0 技术基线的一部分）。
 *
 * - 只允许访问协作档案根目录内的 Markdown；
 * - 任何层级出现敏感 / 原始资料或工具缓存目录（99-*、.obsidian 等）时一律拒绝；
 * - 拒绝绝对路径、盘符、`..` 上跳与 NUL 字符，避免路径逃逸。
 *
 * 该模块是纯函数集合，便于单元测试；主进程所有档案读取都必须经过这里。
 */

export class ArchiveAccessError extends Error {
  readonly code:
    | 'outside-root'
    | 'blocked-segment'
    | 'not-markdown'
    | 'invalid-path'
    | 'not-indexed'
    | 'reparse-point'
    | 'not-allowed'
    | 'too-large'
    | 'changed-during-read';

  constructor(code: ArchiveAccessError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ArchiveAccessError';
    this.code = code;
  }
}

/** 任何层级命中即拒绝（不含 readdir 本身，也未授权列举内容） */
export const BLOCKED_SEGMENT_PATTERNS: RegExp[] = [
  /^99-/,
  /^\.obsidian$/i,
  /^\.workbuddy$/i,
  /^\.git$/i,
  /^\.trash$/i,
  /^node_modules$/i,
  /^CodeBuddy桥接$/i,
];

/** 顶层目录：登记但不读取正文（历史归档、推广素材不进入当前索引） */
export const LISTED_ONLY_TOP_DIRS = new Set(['04-推广', '90-历史归档']);

/** 顶层目录：完全不读取 */
export const BLOCKED_TOP_DIRS = new Set(['99-杂项归档']);

export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

export function isBlockedSegment(segment: string): boolean {
  return BLOCKED_SEGMENT_PATTERNS.some((re) => re.test(segment));
}

/** 规范化档案内相对路径；非法输入抛错而不是返回 null，避免调用方静默降级 */
export function normalizeRelPath(relPath: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new ArchiveAccessError('invalid-path', '路径为空');
  }
  if (relPath.includes('\0')) {
    throw new ArchiveAccessError('invalid-path', '路径包含非法字符');
  }
  const unified = toPosix(relPath).trim();
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified)) {
    throw new ArchiveAccessError('outside-root', '拒绝绝对路径');
  }
  const segments = unified.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0) {
    throw new ArchiveAccessError('invalid-path', '路径为空');
  }
  for (const segment of segments) {
    if (segment === '..') {
      throw new ArchiveAccessError('outside-root', '拒绝路径上跳');
    }
    if (isBlockedSegment(segment)) {
      throw new ArchiveAccessError('blocked-segment', `策略禁止访问：${segment}`);
    }
  }
  return segments.join('/');
}

export function isMarkdownPath(relPath: string): boolean {
  return /\.md$/i.test(relPath);
}

/**
 * 把档案内相对路径解析为绝对路径，并验证结果仍位于根目录内。
 * 仅做路径判定；真实读取前还须由调用方确认文件类型与索引归属。
 */
export function resolveInsideRoot(archiveRoot: string, relPath: string): string {
  const normalized = normalizeRelPath(relPath);
  const rootAbs = path.resolve(archiveRoot);
  const targetAbs = path.resolve(rootAbs, normalized);
  const relative = path.relative(rootAbs, targetAbs);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ArchiveAccessError('outside-root', '目标不在档案根目录内');
  }
  return targetAbs;
}

/** 供 UI 与文档展示的绝对路径 */
export function displayPath(archiveRoot: string, relPath: string): string {
  return path.join(path.resolve(archiveRoot), ...normalizeRelPath(relPath).split('/'));
}
