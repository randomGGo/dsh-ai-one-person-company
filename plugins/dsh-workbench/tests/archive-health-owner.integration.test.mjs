import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../src/shared/default-organization.mjs';

describe('bound archive routine health at the desktop Owner entry', () => {
  it('reports a scoped broken link, then routes new issues to the archive Agent without starting a model', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-health-owner-'));
    const root = path.join(base, 'synthetic-archive');
    const stateDir = path.join(base, 'workbench');
    const entry = '00-入口/00-开始这里.md';
    const entryText = '# 合成入口\n[待补文件](目标.md)\n代码示例 `[示例链接](example.md)`\n<!-- [注释链接](comment.md) -->\n[受限原文](../99-杂项归档/原文.md)\n';
    const store = new WorkbenchStore(stateDir);
    let product;
    const write = async (relativePath, text) => {
      const file = path.join(root, ...relativePath.split('/'));
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    };
    try {
      await write(entry, entryText);
      await write('02-项目档案/示例/00-项目入口.md', '# 样例项目');
      await write('02-项目档案/示例/02-项目当前状态.md', '# 样例状态');
      await write('02-项目档案/示例/03-已确认决定.md', '# 样例决定');
      ensureDefaultOrganization(store);
      product = await createDesktopProduct({ store, stateDir });
      await expect(Promise.resolve().then(() => product.actions.getArchiveHealthState())).rejects.toThrow('archive-health-owner-required');
      const { bindingId } = await product.invokeOwnerAction('bindArchiveLocation', [root, { movedArchive: false, switchArchive: false }]);
      const call = (method, ...args) => product.invokeOwnerAction(method, args);
      expect((await call('getArchiveHealthState')).enabled).toBe(false);
      const first = await call('runArchiveHealthCheck', bindingId);
      expect(first.issues).toEqual([expect.objectContaining({ code: 'broken-link', path: entry, handoffId: null })]);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count).toBe(0);

      await call('setArchiveHealthPolicy', { bindingId, enabled: true });
      const assigned = await call('runArchiveHealthCheck', bindingId);
      const issue = assigned.issues[0];
      expect(issue.handoffId).toEqual(expect.any(String));
      expect(store.getHandoff(issue.handoffId)).toMatchObject({ agentId: DEFAULT_ARCHIVE_AGENT_ID, execution: { status: 'pending' } });
      const again = await call('runArchiveHealthCheck', bindingId);
      expect(again.issues[0].handoffId).toBe(issue.handoffId);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count).toBe(1);
      expect(await fs.readFile(path.join(root, entry), 'utf8')).toBe(entryText);
      await write('00-入口/目标.md', '# 补齐样例目标');
      expect((await call('runArchiveHealthCheck', bindingId)).issues).toEqual([]);
    } finally {
      await product?.close();
      store.close();
      if (path.dirname(base) === os.tmpdir()) await fs.rm(base, { recursive: true, force: true });
    }
  });
});
