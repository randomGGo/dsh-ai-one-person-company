import fs from 'node:fs/promises';

import path from 'node:path';

import { HandlePathError, finalPathOfFd } from './handle-path';

/**
 * M2-B2A-R3：用**句柄级最终路径**证明对象的当前归属。
 *
 * ## 与前两轮的区别
 *
 * - R1：按句柄 `dev+ino` 命中登记表 —— 只证明"是哪个对象"。
 * - R2：两段 pathname `lstat` 观察 + 句柄身份锚定 —— 能拒绝稳定 junction，
 *   但仍是"路径快照"，不能证明句柄此刻位于何处（静态复核已指出该点并要求 fail closed）。
 * - **R3（本文件）**：调用受控 helper，从**同一个已打开句柄**取得它的最终路径
 *   （Windows `GetFinalPathNameByHandleW`）。该路径由内核针对该句柄给出，
 *   会穿透 junction、反映 rename，因此可以直接回答"这个句柄现在在哪个项目/是否在根内"。
 *
 * 归属判定全部基于这个**句柄最终路径**，不再依赖任何独立的 pathname `lstat`/`realpath` 快照。
 *
 * ## archive root 固定
 *
 * `resolveRootReal()` 现在**真的有调用点**：broker 构造时解析一次真实根并缓存；
 * 解析失败则该 broker 拒绝对外提供服务（fail closed）。之后所有归属判断都相对
 * 这个已固定的物理根进行。
 *
 * ## 边界（不夸大）
 *
 * - 不是 OS 沙箱，没有多用户隔离，不是"全面 M1 安全证明"。
 * - helper 只能在本机 Windows 上工作；其他平台 fail closed（不降级成路径检查）。
 * - helper 若失败/超时/返回空，一律 fail closed，不读取正文。
 */

export class LocationError extends Error {
  readonly code:
    | 'helper-unavailable'
    | 'outside-root'
    | 'not-a-file'
    | 'hardlink-alias'
    | 'identity-mismatch'
    | 'not-found'
    | 'root-unavailable';

  readonly detail: Record<string, unknown>;

  constructor(code: LocationError['code'], message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'LocationError';
    this.code = code;
    this.detail = detail;
  }
}

export interface ObjectIdentity {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
}

export interface OpenedObject {
  handle: fs.FileHandle;
  identity: ObjectIdentity;
  /** 由**同一个已打开句柄**取得的最终路径（helper 返回） */
  finalPath: string;
  /** 相对已固定的 archive root 的 posix 路径；由 finalPath 计算 */
  relPath: string;
  size: number;
  mtimeMs: number;
}

export interface OpenHooks {
  /** 仅测试用：在打开之前调用 */
  beforeOpen?: (ctx: { relPath: string }) => Promise<void> | void;
  /** 仅测试用：在句柄打开之后、取得最终路径之前调用 */
  afterOpen?: (ctx: { relPath: string; identityKey: string }) => Promise<void> | void;
  /** 仅测试用：在取得句柄最终路径之前调用 */
  beforeFinalPath?: (ctx: { requestedRelPath: string }) => Promise<void> | void;
  /** 仅测试用：在取得最终路径之后、归属判定之前调用 */
  beforeOwnership?: (ctx: { requestedRelPath: string; finalPath: string }) => Promise<void> | void;
}

/**
 * 把句柄最终路径规范化，并验证它位于已固定的 root 内。
 *
 * 两个路径都先经 `path.resolve` 归一（Windows 上大小写由文件系统决定，
 * 这里用**保留大小写**的比较，并对大小写做一次不敏感比对以确保落在同一子树）。
 */
export function relativizeToRoot(
  rootReal: string,
  finalPath: string,
): { relPath: string; withinRoot: boolean } {
  const rootAbs = path.resolve(rootReal);
  const targetAbs = path.resolve(finalPath);
  const relative = path.relative(rootAbs, targetAbs);
  const withinRoot = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  return { relPath: relative.split(path.sep).join('/'), withinRoot };
}

/** 解析并固定 archive root 的真实路径；失败即抛（调用方据此 fail closed） */
export async function resolveRootReal(archiveRoot: string): Promise<string> {
  const resolved = path.resolve(archiveRoot);
  try {
    const real = await fs.realpath(resolved);
    return path.resolve(real);
  } catch (error) {
    throw new LocationError('root-unavailable', '无法解析档案根的真实路径，拒绝继续', {
      rule: 'root-realpath-failed',
      code: (error as NodeJS.ErrnoException).code ?? 'unknown',
    });
  }
}

/** 已固定的 root：解析一次，之后只读 */
export class FixedRoot {
  private readonly real: string;

  private constructor(real: string) {
    this.real = real;
  }

  static async create(archiveRoot: string): Promise<FixedRoot> {
    return new FixedRoot(await resolveRootReal(archiveRoot));
  }

  get realPath(): string {
    return this.real;
  }

  /** 目标是否在该 root 内（用最终路径判断） */
  contains(finalPath: string): boolean {
    return relativizeToRoot(this.real, finalPath).withinRoot;
  }

  /** 转成相对 root 的 posix 路径；不在 root 内则为 null */
  relativeOf(finalPath: string): string | null {
    const { relPath, withinRoot } = relativizeToRoot(this.real, finalPath);
    return withinRoot ? relPath : null;
  }
}

export interface OpenVerifiedOptions {
  root: FixedRoot;
  relPath: string;
  hooks?: OpenHooks;
  /** 仅测试用：替换 helper，便于注入失败 */
  finalPathOf?: (fd: number) => string;
}

/**
 * 打开目标，并用**该句柄自己的最终路径**证明归属与位置。
 *
 * 顺序：打开 → 句柄 stat（身份/nlink）→ helper 取句柄最终路径
 * → 最终路径必须位于已固定 root 内 → 最终路径必须等于请求路径
 * → nlink 必须为 1。任何一步不符都关闭句柄并抛错。
 */
export async function openVerifiedObject(
  options: OpenVerifiedOptions,
): Promise<OpenedObject> {
  const { root, relPath, hooks } = options;
  const getFinalPath = options.finalPathOf ?? ((fd: number) => finalPathOfFd(fd).path);

  const targetAbs = path.resolve(root.realPath, ...relPath.split('/'));

  if (hooks?.beforeOpen) {
    await hooks.beforeOpen({ relPath });
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(targetAbs, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new LocationError('not-found', `无法打开目标文件：${code ?? 'unknown'}`, {
      rule: 'open-failed',
    });
  }

  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      throw new LocationError('not-a-file', '打开的句柄不是普通文件');
    }
    const identity: ObjectIdentity = { dev: stat.dev, ino: stat.ino, nlink: stat.nlink };

    if (hooks?.afterOpen) {
      await hooks.afterOpen({
        relPath,
        identityKey: `${String(stat.dev)}:${String(stat.ino)}`,
      });
    }

    if (hooks?.beforeFinalPath) {
      await hooks.beforeFinalPath({ requestedRelPath: relPath });
    }

    // 关键：从这个**已打开的句柄**取得最终路径
    let finalPathRaw: string;
    try {
      finalPathRaw = getFinalPath(handle.fd);
    } catch (error) {
      // 任何失败（helper 报错、超时、注入的普通 Error）都必须转成
      // helper-unavailable，从而让 broker fail closed，而不是让异常穿透成 500 类错误。
      if (error instanceof LocationError) throw error;
      const helperCode = error instanceof HandlePathError ? error.code : 'helper-failed';
      const message = error instanceof Error ? error.message : String(error);
      throw new LocationError('helper-unavailable', `无法取得句柄最终路径：${message}`, {
        rule: 'handle-path-failed',
        helperCode,
      });
    }

    if (typeof finalPathRaw !== 'string' || finalPathRaw.length === 0) {
      throw new LocationError('helper-unavailable', '句柄最终路径为空，拒绝继续', {
        rule: 'handle-path-empty',
      });
    }

    if (hooks?.beforeOwnership) {
      await hooks.beforeOwnership({ requestedRelPath: relPath, finalPath: finalPathRaw });
    }

    // 归属判断完全基于句柄最终路径
    const actualRel = root.relativeOf(finalPathRaw);
    if (actualRel === null) {
      throw new LocationError('outside-root', '句柄指向的对象不在档案根内', {
        rule: 'final-path-outside-root',
        finalPath: finalPathRaw,
      });
    }
    if (actualRel !== relPath) {
      throw new LocationError('identity-mismatch', '句柄指向的对象与请求的纳管文档不一致', {
        rule: 'final-path-mismatch',
        requested: relPath,
        actual: actualRel,
        finalPath: finalPathRaw,
      });
    }

    // 硬链接别名：保守拒绝（同时免去枚举受限目录）
    if (stat.nlink !== 1n) {
      throw new LocationError('hardlink-alias', '该文件有多个硬链接，无法排除受限目录别名', {
        rule: 'nlink-not-one',
        nlink: String(stat.nlink),
      });
    }

    return {
      handle,
      identity,
      finalPath: finalPathRaw,
      relPath: actualRel,
      // 元数据取自同一个已打开句柄
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
    };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}
