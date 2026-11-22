import { isBlockedSegment, LISTED_ONLY_TOP_DIRS, toPosix } from '../archive/guard';

/**
 * M2-B2A-R1：纳管对象登记（identity-first）。
 *
 * 复查确认的五项缺陷有同一个根因：**授权决策建立在路径字符串上，而路径可以被
 * 硬链接、junction、别名和检查/打开之间的切换改指向别的对象**。
 *
 * 因此这里改成以「实际打开对象的身份（dev+ino）」为主键：
 *
 * - `ManagedObjectRegistry`：把档案索引里的每个已纳管文档登记为 **对象身份 → 文档条目**。
 *   只有出现在这里的对象才可能被授权；scanner 排除、未索引、04-推广 / 90-历史归档 /
 *   99-杂项归档 里的文件**从来不会**进入索引，所以它们的对象身份天然不在登记表里。
 * - `restrictedObjectSet()`：额外枚举仅登记目录下的文件身份，用于在拒绝时给出明确的
 *   D052 理由（真正的强制力来自「必须已纳管」这一条，两者是「与」的关系）。
 *
 * 关键性质：**对象身份来自已打开句柄的 `handle.stat()`，不经过任何路径重解**。
 * 因此无论路径在什么时候被换成什么（含 ABA 切换），被打开的到底是哪个对象，
 * 就按哪个对象的身份判定，不存在「先按安全路径校验、再读 secret 对象」的缺口。
 */

export interface ObjectIdentity {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
}

export interface ManagedDocEntry {
  relPath: string;
  projectName: string | null;
  category: string;
  identity: { dev: string; ino: string; nlink: string };
}

export function identityKey(dev: bigint | string, ino: bigint | string): string {
  return `${String(dev)}:${String(ino)}`;
}

export function identityKeyOf(identity: { dev: bigint; ino: bigint }): string {
  return identityKey(identity.dev, identity.ino);
}

/**
 * 已纳管文档的对象索引。
 *
 * 同一个对象可能通过多个已纳管路径可达（junction / 别名），此时登记表里会有多个条目。
 * broker 要求**恰好一个**条目（见 text-broker 的 `resolveCanonical`），否则 fail closed：
 * 无法证明 grant 指的是哪个名字，就不授权。
 */
export class ManagedObjectRegistry {
  private readonly byIdentity = new Map<string, ManagedDocEntry[]>();
  private readonly byRelPath = new Map<string, ManagedDocEntry>();

  constructor(entries: ManagedDocEntry[]) {
    for (const entry of entries) {
      this.byRelPath.set(entry.relPath, entry);
      const key = identityKey(entry.identity.dev, entry.identity.ino);
      const list = this.byIdentity.get(key);
      if (list) list.push(entry);
      else this.byIdentity.set(key, [entry]);
    }
  }

  get size(): number {
    return this.byRelPath.size;
  }

  entriesForIdentity(key: string): ManagedDocEntry[] {
    return this.byIdentity.get(key) ?? [];
  }

  entryForRelPath(relPath: string): ManagedDocEntry | undefined {
    return this.byRelPath.get(relPath);
  }

  allEntries(): ManagedDocEntry[] {
    return [...this.byRelPath.values()];
  }
}

/** 仅登记 / 禁止访问的顶层目录（D052：任何 grant 都不能覆盖） */
export const RESTRICTED_TOP_DIRS = [...LISTED_ONLY_TOP_DIRS, '99-杂项归档'];

/** 相对路径的顶层目录是否命中 D052 */
export function isRestrictedRelPath(relPath: string): boolean {
  const top = toPosix(relPath).split('/').filter(Boolean)[0] ?? '';
  return RESTRICTED_TOP_DIRS.includes(top);
}

export function hasBlockedSegment(relPath: string): string | null {
  for (const segment of toPosix(relPath).split('/')) {
    if (segment.length === 0) continue;
    if (isBlockedSegment(segment)) return segment;
  }
  return null;
}
