import fs from 'node:fs';
import path from 'node:path';

import type { IndexedDoc } from '../../../src/main/archive/scanner';
import { ArchiveService } from '../../../src/main/archive/archive-service';
import type { GrantStore } from '../../../src/main/security/grants';
import { buildManagedRegistry } from '../../../src/main/security/managed-registry';
import { TextBroker, type BrokerHooks } from '../../../src/main/security/text-broker';

/**
 * M2-B2A-R1 测试共享夹具。
 *
 * 关键：broker 的纳管清单**必须来自真实档案索引**（scanner），
 * 这样「scanner 排除的目录 / 04-推广 / 90-历史归档 不在纳管里」才是产品真实行为，
 * 而不是测试自己造的一个集合。
 */
export function writeFixture(archiveRoot: string, rel: string, content: string): void {
  const full = path.join(archiveRoot, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

/** 用真实 ArchiveService 建索引，再用它构建纳管登记表 */
export async function makeRealBroker(options: {
  archiveRoot: string;
  grants: GrantStore;
  hooks?: BrokerHooks;
}): Promise<{ broker: TextBroker; service: ArchiveService; docs: IndexedDoc[] }> {
  const service = new ArchiveService(options.archiveRoot);
  const index = await service.ensureIndex();
  const broker = new TextBroker({
    archiveRoot: options.archiveRoot,
    grants: options.grants,
    managed: async () => buildManagedRegistry(index.docs),
    hooks: options.hooks,
  });
  return { broker, service, docs: index.docs };
}
