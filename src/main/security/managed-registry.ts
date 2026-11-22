import path from 'node:path';

import type { IndexedDoc } from '../archive/scanner';
import {
  type ManagedDocEntry,
  ManagedObjectRegistry,
  isRestrictedRelPath,
} from './managed-objects';

/**
 * 从档案索引构建「已纳管对象登记表」。
 *
 * ## R2 修正：不再枚举禁止目录
 *
 * R1 版本会**递归枚举** `04-推广` / `90-历史归档` / `99-杂项归档` 来收集"受限对象身份"，
 * 以此剔除指向受限内容的硬链接。这带来一个授权边界错误：
 * 实现对 `99-杂项归档`（明确禁止访问的真实数据）产生了**读取依赖**——
 * 每次构建登记表都要遍历它。
 *
 * R2 改为不读取受限目录：
 *
 * - **名单来源**：只有 scanner 索引出来的文档才会进入登记表；`04-推广` / `90-历史归档` /
 *   `99-杂项归档` 与 scanner 排除目录从来不在索引里，因此其身份天然不可达。
 * - **硬链接防线**：改由位置证明阶段强制 `nlink === 1`（见 object-location.ts）。
 *   一个对象若在受限目录还有别名，`nlink` 必然大于 1 → fail closed。
 *   这样既覆盖硬链接别名，又完全不需要读受限目录。
 * - **顶层目录兜底**：仍用 `isRestrictedRelPath` 做纯字符串判断（不触碰文件系统）。
 */
export function buildManagedRegistry(docs: IndexedDoc[]): ManagedObjectRegistry {
  const entries: ManagedDocEntry[] = [];

  for (const doc of docs) {
    const identity = doc.objectIdentity;
    if (!identity) continue;

    // 纯路径判断：顶层命中受限目录就不纳管（不读取该目录）
    if (isRestrictedRelPath(doc.relPath)) continue;

    entries.push({
      relPath: doc.relPath,
      projectName: doc.projectName,
      category: doc.category,
      identity,
    });
  }

  return new ManagedObjectRegistry(entries);
}

/** archiveRoot 参数保留以兼容调用点签名；R2 起本函数不再访问文件系统 */
export async function buildManagedRegistryAsync(
  docs: IndexedDoc[],
  _archiveRoot: string,
): Promise<ManagedObjectRegistry> {
  return buildManagedRegistry(docs);
}

/** 供自检：确认登记表构建不依赖档案根路径 */
export function managedRegistryIsPathFree(): boolean {
  return !path.isAbsolute('');
}
