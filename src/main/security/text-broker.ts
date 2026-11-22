import { normalizeRelPath } from '../archive/guard';
import type { GrantAction, GrantStore } from './grants';
import { WILDCARD_RESOURCE } from './grants';
import type { ManagedDocEntry, ManagedObjectRegistry } from './managed-objects';
import { NativeHandleError, fileTimeTicksToUnixMs, readViaNativeHandle, toSafeSize } from './native-handle';
import { FixedRoot, LocationError, type OpenedObject, openVerifiedObject } from './object-location';

/**
 * M2-B2A-R2 受控文本只读 broker。
 *
 * ## R2 修正的三项缺陷
 *
 * 1. **跨项目移动**：对象移到另一个项目后，旧项目 grant 仍能读到它。
 * 2. **根外 ABA**：对象被移到档案根外、旧路径变成指向根外的 junction，
 *    再用真实 `realpath` 时窗取到根内字符串，句柄实际打开根外对象仍被放行。
 * 3. **list 元数据竞态**：验证句柄关闭后再按可替换路径取 `size/mtime`。
 *
 * 共同根因：`dev+ino` 命中登记表只证明「对象身份」，**不证明对象当前所在位置**；
 * 而位置是用独立的 pathname `realpath` / `stat` 推断的，这些可以被替换。
 *
 * ## R2 的判定结构
 *
 * - 位置证明由 `object-location.ts` 的 `openVerifiedObject()` 完成：
 *   两段「无重解析点的 lstat 链」观察 + 句柄身份锚定 + `nlink === 1`。
 * - 因此「当前路径归属」不再由登记表里的 scan-time 项目名决定：
 *   请求名必须**逐段与档案根下的纯净链一致**，链上不允许任何 junction，
 *   否则拒绝。这直接挡住了跨项目移动与根外 ABA（两者都必须经过 junction）。
 * - `size/mtime` 一律取自**同一个已通过校验的句柄**，绝不在关闭句柄后再按路径 stat。
 * - 不再枚举 `99-杂项归档`：硬链接别名由 `nlink === 1` 保守 fail closed 覆盖。
 *
 * ## 边界
 *
 * 不是 OS 沙箱；没有句柄级路径证明。详见 object-location.ts 的说明。
 */

export const MAX_BROKER_READ_BYTES = 512 * 1024;

export class BrokerError extends Error {
  readonly code:
    | 'invalid-input'
    | 'not-found'
    | 'forbidden'
    | 'denied'
    | 'pending-approval'
    | 'resource-mismatch'
    | 'not-managed';

  readonly detail: Record<string, unknown>;

  constructor(code: BrokerError['code'], message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'BrokerError';
    this.code = code;
    this.detail = detail;
  }
}

export interface BrokerRequest {
  agentId: string;
  action: GrantAction;
  projectName: string;
  resource?: string;
}

export interface BrokerListEntry {
  relPath: string;
  title: string;
  category: string;
  bytes: number;
  modifiedAt: string;
  lineCount: number;
}

export type BrokerResult =
  | { status: 'ok'; action: 'list'; entries: BrokerListEntry[] }
  | {
      status: 'ok';
      action: 'read';
      relPath: string;
      title: string;
      text: string;
      truncated: boolean;
      bytes: number;
    }
  | {
      status: 'pending-approval';
      action: GrantAction;
      reason: string;
      meta: Record<string, unknown>;
    };

export interface BrokerHooks {
  beforeOpen?: (ctx: { relPath: string }) => Promise<void> | void;
  afterOpen?: (ctx: { relPath: string; identityKey: string }) => Promise<void> | void;
  /** 仅测试用：在 list 组装条目之前调用（用于注入路径切换） */
  beforeListStat?: (ctx: { relPath: string }) => Promise<void> | void;
  beforeRead?: (ctx: { relPath: string }) => Promise<void> | void;
}

export interface BrokerOptions {
  archiveRoot: string;
  grants: GrantStore;
  managed: () => Promise<ManagedObjectRegistry>;
  hooks?: BrokerHooks;
  /** 仅测试用：替换句柄最终路径 helper（便于注入 helper 失败） */
  finalPathOf?: (fd: number) => string;
}

export class TextBroker {
  private readonly grants: GrantStore;
  private readonly managed: () => Promise<ManagedObjectRegistry>;
  private readonly hooks: BrokerHooks;
  private readonly finalPathOf: ((fd: number) => string) | undefined;
  private readonly rootPromise: Promise<FixedRoot | null>;
  private rootFailure: LocationError | null = null;

  /**
   * R3：archive root 在**构造时**真实解析并固定一次。
   *
   * 解析失败不抛（应用仍需启动），而是记录失败：此后**所有** list/read 都 fail closed。
   * 这同时满足"初始化时固定 root"与"无法固定则拒绝读取"。
   */
  constructor(options: BrokerOptions) {
    this.grants = options.grants;
    this.managed = options.managed;
    this.hooks = options.hooks ?? {};
    this.finalPathOf = options.finalPathOf;
    this.rootPromise = FixedRoot.create(options.archiveRoot).catch((error: unknown) => {
      this.rootFailure =
        error instanceof LocationError
          ? error
          : new LocationError('root-unavailable', '无法固定档案根的真实路径');
      return null;
    });
  }

  /** 取得已固定的 root；无法固定时抛 root-unavailable（调用方据此拒绝） */
  private async fixedRoot(): Promise<FixedRoot> {
    const root = await this.rootPromise;
    if (this.rootFailure) throw this.rootFailure;
    if (!root) {
      throw new LocationError('root-unavailable', '档案根未成功固定，拒绝读取');
    }
    return root;
  }

  /** 供自检 / IPC：root 是否已固定 */
  async rootStatus(): Promise<{ fixed: boolean; realPath: string | null; error: string | null }> {
    const root = await this.rootPromise;
    return {
      fixed: Boolean(root) && !this.rootFailure,
      realPath: root ? root.realPath : null,
      error: this.rootFailure ? this.rootFailure.message : null,
    };
  }


  /**
   * list：只列出当前纳管、策略允许、且**当前位置归属**已通过句柄级证明的文档。
   *
   * 每个条目的 `bytes/modifiedAt` 取自该条目**同一个已打开并通过校验的句柄**；
   * 校验失败的条目直接不列出（不靠吞异常、不返回受限 metadata）。
   */
  async list(request: BrokerRequest): Promise<BrokerResult> {
    const projectName = requireText(request?.projectName, 120, 'projectName');
    // R3：先确认 root 已固定；无法固定即拒绝（不进入任何文件访问）
    const root = await this.fixedRoot().catch((error: unknown) => {
      throw toBrokerError(error, '');
    });
    await this.assertProjectKnown(projectName);

    const decision = this.grants.resolve({
      agentId: request.agentId,
      projectName,
      action: 'list',
      resource: WILDCARD_RESOURCE,
    });
    if (decision.effect === 'deny') {
      throw new BrokerError('denied', '没有可用的 list 策略（默认拒绝）', {
        rule: 'default-deny',
        reason: decision.reason,
      });
    }
    if (decision.effect === 'require-approval') {
      return {
        status: 'pending-approval',
        action: 'list',
        reason: 'list-requires-approval',
        meta: { projectName, action: 'list', grantId: decision.matchedGrantId },
      };
    }

    const registry = await this.managed();
    const entries: BrokerListEntry[] = [];

    for (const entry of registry.allEntries()) {
      if (entry.projectName !== projectName) continue;

      const perDoc = this.grants.resolve({
        agentId: request.agentId,
        projectName,
        action: 'read',
        resource: entry.relPath,
      });
      if (perDoc.effect !== 'allow') continue;

      if (this.hooks.beforeListStat) {
        await this.hooks.beforeListStat({ relPath: entry.relPath });
      }

      // 打开并通过句柄级归属证明；metadata 取自同一个句柄
      let opened: OpenedObject | null = null;
      try {
        opened = await openVerifiedObject({
          root,
          relPath: entry.relPath,
          finalPathOf: this.finalPathOf,
        });
      } catch (error) {
        if (error instanceof LocationError) {
          // M2-B2A-R4：区分「单文档问题」与「基础设施/证明故障」。
          //
          // - not-found / not-a-file：该文档确实不存在或不是普通文件 → 过滤掉它，
          //   保留其余有效条目（这是正常的缺失/删除语义）。
          // - helper-unavailable / root-unavailable / identity-mismatch / outside-root /
          //   hardlink-alias：句柄归属证明本身无法完成或结论为否 → **整次 list 明确拒绝**。
          //   绝不能静默跳过并返回 ok 空/部分列表，否则会掩盖证明基础设施失效。
          if (error.code === 'not-found' || error.code === 'not-a-file') {
            continue;
          }
          throw toBrokerError(error, entry.relPath);
        }
        throw error;
      }

      try {
        // 必须仍是登记表里的同一对象。
        //
        // M2-B2A-H1-R1：身份不一致**不得** `continue` —— 那是证明链不一致
        // （打开对象与登记表不是同一对象），属基础设施故障，必须整次 list 明确拒绝，
        // 绝不返回部分或空 ok 列表。R4 对 open 前 not-found/not-a-file 的过滤保持不变。
        const key = `${String(opened.identity.dev)}:${String(opened.identity.ino)}`;
        if (key !== `${entry.identity.dev}:${entry.identity.ino}`) {
          throw new BrokerError('resource-mismatch', '打开对象的身份与登记表不一致，拒绝整次 list', {
            rule: 'registry-identity-mismatch',
            relPath: entry.relPath,
            openedIdentity: key,
            registryIdentity: `${entry.identity.dev}:${entry.identity.ino}`,
          });
        }

        // M2-B2A-H1-R2：既有句柄 size 也必须是安全整数（与 read 路径同一判据）。
        // 这不是输出路径上的 size（输出仍以 native size 为准），而是**证明链**上的
        // 「打开时观察到的对象大小」：若它已不能用 Number 精确表示，说明既有 number
        // 字段不可信 → 整次 list 拒绝，绝不输出任何舍入后的 metadata。
        if (!Number.isSafeInteger(opened.size) || opened.size < 0) {
          throw new BrokerError('resource-mismatch', '既有句柄 size 不是安全整数，拒绝输出元数据', {
            rule: 'opened-size-unsafe',
            relPath: entry.relPath,
          });
        }

        // M2-B2A-H1：metadata-only 也走**同一个受限 native handle**，不读正文。
        // native 读失败（身份/路径/root/元数据/协议任一不符）→ 整次 list 拒绝，不返回部分列表。
        let native: ReturnType<typeof readViaNativeHandle>;
        try {
          native = readViaNativeHandle({
            approvedAbsolutePath: opened.finalPath,
            anchorFd: opened.handle.fd,
            mode: 'metadata',
          });
        } catch (error) {
          // NativeHandleError 是**证明基础设施故障**，一律整次拒绝（不当作单文档缺失过滤）
          throw toBrokerError(error, entry.relPath);
        }
        const modifiedMs = fileTimeTicksToUnixMs(native.lastWriteTicks);
        if (modifiedMs === null) {
          throw new BrokerError('resource-mismatch', 'native 句柄返回的最后写入时间超出可表示范围', {
            rule: 'mtime-out-of-range',
          });
        }
        // M2-B2A-H1-R1：size 必须是可安全表示的整数，否则拒绝（不输出舍入值）。
        const byteCount = toSafeSize(native.size, 'SIZE');

        entries.push({
          relPath: entry.relPath,
          title: entry.relPath.split('/').pop()?.replace(/\.md$/i, '') ?? entry.relPath,
          category: entry.category,
          // 来自同一个已通过校验的 native handle
          bytes: byteCount,
          modifiedAt: new Date(modifiedMs).toISOString(),
          lineCount: 0,
        });
      } finally {
        await opened.handle.close().catch(() => {});
      }
    }

    return { status: 'ok', action: 'list', entries };
  }

  /**
   * read：身份 + **当前位置归属** 都绑定到实际打开的句柄。
   */
  async read(request: BrokerRequest): Promise<BrokerResult> {
    const projectName = requireText(request?.projectName, 120, 'projectName');
    const resource = requireText(request?.resource, 400, 'resource');
    // R3：先确认 root 已固定；无法固定即拒绝
    const root = await this.fixedRoot().catch((error: unknown) => {
      throw toBrokerError(error, '');
    });
    await this.assertProjectKnown(projectName);

    let normalized: string;
    try {
      normalized = normalizeRelPath(resource);
    } catch (error) {
      throw new BrokerError('invalid-input', `路径不被接受：${(error as Error).message}`, {
        rule: 'lexical-normalize',
      });
    }
    if (!/\.md$/i.test(normalized)) {
      throw new BrokerError('invalid-input', 'broker 只读取 Markdown 文本', { rule: 'markdown-only' });
    }

    const registry = await this.managed();

    const declared = registry.entryForRelPath(normalized);
    if (!declared) {
      throw new BrokerError('not-managed', '该文档不在当前纳管清单内', {
        rule: 'not-managed-name',
        relPath: normalized,
      });
    }
    if (declared.projectName !== projectName) {
      throw new BrokerError('forbidden', '文档不属于请求授权的项目', {
        rule: 'declared-project-mismatch',
        requested: projectName,
        actual: declared.projectName,
      });
    }

    const pre = this.grants.resolve({
      agentId: request.agentId,
      projectName,
      action: 'read',
      resource: normalized,
    });
    if (pre.effect === 'deny') {
      throw new BrokerError('denied', '没有可用的 read 策略（默认拒绝）', {
        rule: 'default-deny',
        reason: pre.reason,
      });
    }
    if (pre.effect === 'require-approval') {
      return {
        status: 'pending-approval',
        action: 'read',
        reason: 'read-requires-approval',
        meta: { projectName, relPath: normalized, grantId: pre.matchedGrantId },
      };
    }

    // R3 句柄级归属证明：从同一个已打开句柄取最终路径，据此判定 root 与项目归属
    let opened: OpenedObject;
    try {
      opened = await openVerifiedObject({
        root,
        relPath: normalized,
        finalPathOf: this.finalPathOf,
        hooks: { beforeOpen: this.hooks.beforeOpen, afterOpen: this.hooks.afterOpen },
      });
    } catch (error) {
      throw toBrokerError(error, normalized);
    }

    try {
      const key = `${String(opened.identity.dev)}:${String(opened.identity.ino)}`;

      // 打开的对象必须是登记表里唯一的纳管对象
      const canonical = registry.entriesForIdentity(key);
      if (canonical.length === 0) {
        throw new BrokerError('denied', '打开的对象不在当前纳管清单内', {
          rule: 'object-not-managed',
          identity: key,
        });
      }
      if (canonical.length > 1) {
        throw new BrokerError('denied', '该对象对应多个纳管文档名，无法确定授权目标', {
          rule: 'ambiguous-object-alias',
          identity: key,
          names: canonical.map((item) => item.relPath),
        });
      }

      const doc = canonical[0] as ManagedDocEntry;

      // 当前路径必须就是这条纳管文档的名字（对象移动后名字会不一致 → 拒绝）
      if (doc.relPath !== normalized) {
        throw new BrokerError('forbidden', '实际读取对象当前归属与请求的纳管文档不一致', {
          rule: 'canonical-path-mismatch',
          requested: normalized,
          canonical: doc.relPath,
        });
      }

      if (doc.projectName !== projectName) {
        throw new BrokerError('forbidden', '实际读取对象不属于请求授权的项目', {
          rule: 'object-project-mismatch',
          requested: projectName,
          actual: doc.projectName,
        });
      }

      // 最终文档级 grant：按规范资源名重新判定
      const finalDecision = this.grants.resolve({
        agentId: request.agentId,
        projectName,
        action: 'read',
        resource: doc.relPath,
      });
      if (finalDecision.effect === 'deny') {
        throw new BrokerError('denied', '实际读取对象没有可用的 read 策略', {
          rule: 'final-resource-denied',
          reason: finalDecision.reason,
          canonicalRelPath: doc.relPath,
        });
      }
      if (finalDecision.effect === 'require-approval') {
        return {
          status: 'pending-approval',
          action: 'read',
          reason: 'final-resource-requires-approval',
          meta: { projectName, relPath: doc.relPath, grantId: finalDecision.matchedGrantId },
        };
      }

      if (this.hooks.beforeRead) {
        await this.hooks.beforeRead({ relPath: normalized });
      }

      // M2-B2A-H1：正文**只**从受限 native handle 有界读取，绝不回退到 Node 读取。
      // helper 内部已做「读前身份/普通文件/nlink/size/时间」与「同 handle 读后复核」；
      // Main 再独立核对协议字段、最终长度与 truncated 语义。
      let native: ReturnType<typeof readViaNativeHandle>;
      try {
        native = readViaNativeHandle({
          approvedAbsolutePath: opened.finalPath,
          anchorFd: opened.handle.fd,
          mode: 'read',
          maxBytes: MAX_BROKER_READ_BYTES,
        });
      } catch (error) {
        // native 证明/读取失败：明确拒绝，**不**回退到 Node 读取，也不返回任何正文字节。
        throw toBrokerError(error, normalized);
      }

      if (native.nlink !== 1n) {
        throw new BrokerError('denied', 'native 句柄报告该文件有多个硬链接', { rule: 'native-nlink-not-one' });
      }

      // 既有前缀语义：返回最多 512 KiB；超过上限时 truncated=true 且 bytes 为原文件总大小。
      // M2-B2A-H1-R1：size 必须是可安全表示的整数，否则拒绝（不输出舍入值）。
      // 既有 opened.size 也必须是安全整数；native size 必须与之一致。
      if (!Number.isSafeInteger(opened.size) || opened.size < 0) {
        throw new BrokerError('resource-mismatch', '既有句柄 size 不是安全整数，拒绝返回内容', {
          rule: 'opened-size-unsafe',
        });
      }
      const byteCount = toSafeSize(native.size, 'SIZE');

      // 既有前缀语义：返回最多 512 KiB；超过上限时 truncated=true 且 bytes 为原文件总大小。
      const totalSize = native.size;
      const truncated = totalSize > BigInt(MAX_BROKER_READ_BYTES);
      const expectedLength = truncated ? MAX_BROKER_READ_BYTES : Number(totalSize);
      if (!native.body || native.body.length !== expectedLength) {
        throw new BrokerError('resource-mismatch', 'native 读取长度与预期不等，拒绝返回内容', {
          rule: 'native-length-mismatch',
          expected: expectedLength,
          actual: native.body ? native.body.length : null,
        });
      }

      // 读后再核对大小（与打开时观察一致）
      if (BigInt(opened.size) !== totalSize) {
        throw new BrokerError('resource-mismatch', '读取期间文件大小变化，拒绝返回内容', {
          rule: 'size-changed-after-read',
        });
      }

      // read 与 list 必须用**同一个 BigInt 换算函数**；无效即拒绝。
      const modifiedMs = fileTimeTicksToUnixMs(native.lastWriteTicks);
      if (modifiedMs === null) {
        throw new BrokerError('resource-mismatch', 'native 句柄返回的最后写入时间超出可表示范围', {
          rule: 'mtime-out-of-range',
        });
      }
      if (!Number.isFinite(new Date(modifiedMs).getTime())) {
        throw new BrokerError('resource-mismatch', '最后写入时间无法构造成有效 Date，拒绝返回内容', {
          rule: 'mtime-date-invalid',
        });
      }

      const text = native.body.toString('utf8');
      return {
        status: 'ok',
        action: 'read',
        relPath: doc.relPath,
        title: parseTitle(text, doc.relPath),
        text,
        truncated,
        bytes: byteCount,
      };
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  private async assertProjectKnown(projectName: string): Promise<void> {
    const registry = await this.managed();
    const known = new Set(
      registry
        .allEntries()
        .map((entry) => entry.projectName)
        .filter((name): name is string => typeof name === 'string'),
    );
    if (!known.has(projectName)) {
      throw new BrokerError('not-found', `未纳管的项目：${projectName}`, { rule: 'unknown-project' });
    }
  }
}

function toBrokerError(error: unknown, relPath: string): BrokerError {
  if (error instanceof BrokerError) return error;
  if (error instanceof LocationError) {
    switch (error.code) {
      case 'root-unavailable':
        // 根无法固定：明确拒绝所有读取（fail closed）
        return new BrokerError('denied', error.message, { ...error.detail, rule: 'root-unavailable' });
      case 'helper-unavailable':
        // 无法取得句柄最终路径：明确拒绝，不降级为路径检查
        return new BrokerError('denied', error.message, { ...error.detail, rule: 'handle-path-unavailable' });
      case 'outside-root':
        return new BrokerError('denied', '句柄指向的对象不在档案根内', { ...error.detail, rule: 'outside-root' });
      case 'hardlink-alias':
        return new BrokerError('denied', error.message, { ...error.detail, rule: 'hardlink-alias' });
      case 'identity-mismatch':
        return new BrokerError('resource-mismatch', error.message, error.detail);
      case 'not-a-file':
        return new BrokerError('forbidden', error.message, error.detail);
      default:
        return new BrokerError('not-found', error.message, { ...error.detail, relPath });
    }
  }
  if (error instanceof NativeHandleError) {
    // M2-B2A-H1：native 句柄证明失败一律 fail closed。
    // 单文档缺失/非普通文件仍按 R4 可过滤；其余（身份/路径/链接/元数据/短读/协议/超时/不可用）
    // 都是**证明基础设施故障**，抛出让 list 整次拒绝、read 拒绝返回正文。
    const detail = { rule: 'native-handle-failed', nativeCode: error.code, relPath };
    switch (error.code) {
      case 'not-a-file':
        return new BrokerError('forbidden', error.message, detail);
      case 'hardlink-alias':
        return new BrokerError('denied', error.message, detail);
      case 'identity-mismatch':
      case 'path-mismatch':
      case 'metadata-mismatch':
      case 'short-read':
        return new BrokerError('resource-mismatch', error.message, detail);
      case 'helper-timeout':
        return new BrokerError('denied', error.message, detail);
      default:
        return new BrokerError('denied', error.message, detail);
    }
  }
  throw error;
}

function requireText(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BrokerError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new BrokerError('invalid-input', `参数 ${field} 超出长度限制`);
  }
  return trimmed;
}

function parseTitle(text: string, relPath: string): string {
  const match = /^#\s+(.+?)\s*$/m.exec(text);
  if (match) return match[1].replace(/[*_`]/g, '').trim();
  const file = relPath.split('/').pop() ?? relPath;
  return file.replace(/\.md$/i, '');
}
