import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { buildPersonalArchiveFiles } from '../src/shared/personal-archive.mjs';

const temporary = [];
const databases = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-structure-check-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  const servedRoot = path.join(base, 'served');
  const root = path.join(base, 'archive');
  await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(root)]);
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`CREATE TABLE workbench_cards(id TEXT PRIMARY KEY, title TEXT, project_name TEXT, responsible_agent_id TEXT, description TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE archive_workspace_card_sources(card_id TEXT, relative_path TEXT, label TEXT, binding_id TEXT, stable_key TEXT, created_at TEXT, PRIMARY KEY(card_id,relative_path,binding_id));`);
  const adapter = createArchiveWorkspace({ store: { db }, stateDir, servedRoot });
  const { bindingId } = await adapter.bindArchiveLocation(root);
  return { adapter, db, root, base, bindingId };
}

async function write(root, relativePath) {
  const target = path.join(root, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, 'synthetic body');
}

describe('archive structure check', () => {
  it('recognizes complete legacy and current project layouts without reading files or restricted areas', async () => {
    const { adapter, root, bindingId } = await fixture();
    for (const relative of [
      '00-入口/00-开始这里.md',
      '02-项目档案/README.md',
      '02-项目档案/旧项目/README.md',
      '02-项目档案/旧项目/02-计划与当前状态/当前状态.md',
      '02-项目档案/旧项目/03-决策台账/决策台账.md',
      '04-项目档案/00-跨项目现状.md',
      '04-项目档案/项目-01-新项目/00-项目入口.md',
      '04-项目档案/项目-01-新项目/02-项目当前状态.md',
      '04-项目档案/项目-01-新项目/03-项目决定记录.md',
      '04-推广/素材.md',
      '90-历史归档/旧资料.md',
    ]) await write(root, relative);
    const readFile = vi.spyOn(fs, 'readFile');
    const readdir = vi.spyOn(fs, 'readdir');
    const writeFile = vi.spyOn(fs, 'writeFile');
    const mkdir = vi.spyOn(fs, 'mkdir');
    const rename = vi.spyOn(fs, 'rename');

    await expect(adapter.checkArchiveStructure(bindingId)).resolves.toEqual({ issues: [], incomplete: false });
    expect(readFile).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(readdir.mock.calls.map(([target]) => path.resolve(String(target))))
      .not.toContain(path.join(root, '04-推广'));
    expect(readdir.mock.calls.map(([target]) => path.resolve(String(target))))
      .not.toContain(path.join(root, '90-历史归档'));
  });

  it('reports missing known files with safe archive relative paths', async () => {
    const { adapter, root, bindingId } = await fixture();
    await write(root, '00-入口/00-开始这里.md');
    await fs.mkdir(path.join(root, '02-项目档案', '缺项项目'), { recursive: true });
    await fs.mkdir(path.join(root, '04-项目档案', '缺项新版'), { recursive: true });

    const result = await adapter.checkArchiveStructure(bindingId);
    expect(result.incomplete).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      { path: '02-项目档案/缺项项目/00-项目入口.md', message: '缺少项目入口文件。' },
      { path: '02-项目档案/缺项项目/02-计划与当前状态/当前状态.md', message: '缺少当前状态文件。' },
      { path: '02-项目档案/缺项项目/03-决策台账/决策台账.md', message: '缺少决定记录文件。' },
      { path: '04-项目档案/缺项新版/00-项目入口.md', message: '缺少项目入口文件。' },
      { path: '04-项目档案/缺项新版/02-项目当前状态.md', message: '缺少当前状态文件。' },
      { path: '04-项目档案/缺项新版/03-项目决定记录.md', message: '缺少决定记录文件。' },
    ]));
    expect(result.issues.every(({ path: value }) => !path.isAbsolute(value) && !value.split('/').includes('..'))).toBe(true);
  });

  it('accepts the generated personal archive when the first task is stored under the old project folder', async () => {
    const { adapter, root, bindingId } = await fixture();
    const files = buildPersonalArchiveFiles({ background: '', preference: '', bounds: '', goal: '样例任务', project: '', status: '' });
    for (const relative of Object.keys(files)) await write(root, relative);
    await expect(adapter.checkArchiveStructure(bindingId)).resolves.toEqual({ issues: [], incomplete: false });
  });

  it('runs through the desktop owner action and rejects an unscoped invocation', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-structure-owner-'));
    temporary.push(base);
    const root = path.join(base, 'archive');
    const stateDir = path.join(base, 'state');
    await write(root, '00-入口/00-开始这里.md');
    await fs.mkdir(path.join(root, '04-项目档案'));
    const store = new WorkbenchStore(stateDir);
    let product;
    try {
      ensureDefaultOrganization(store);
      product = await createDesktopProduct({ store, stateDir });
      const { bindingId } = await product.invokeOwnerAction('bindArchiveLocation', [root, { movedArchive: false, switchArchive: false }]);
      await expect(Promise.resolve().then(() => product.actions.checkArchiveStructure(bindingId))).rejects.toThrow('archive-structure-owner-required');
      await expect(product.invokeOwnerAction('checkArchiveStructure', [bindingId])).resolves.toEqual({ issues: [], incomplete: false });
      await expect(Promise.resolve().then(() => product.actions.previewArchiveConnection(bindingId))).rejects.toThrow('archive-connection-owner-required');
      await expect(Promise.resolve().then(() => product.invokeOwnerAction('syncArchiveCards', [bindingId]))).rejects.toThrow('archive-connection-preview-required');
      const { digest } = await product.invokeOwnerAction('previewArchiveConnection', [bindingId]);
      await expect(Promise.resolve().then(() => product.actions.syncArchiveCards(bindingId, digest))).rejects.toThrow('archive-connection-owner-required');
      await expect(product.invokeOwnerAction('syncArchiveCards', [bindingId, digest])).resolves.toMatchObject({ skipped: 0 });
    } finally {
      try { await product?.close(); } finally { store.close(); }
    }
  });

  it('rejects an old binding and detects a root replacement during the check', async () => {
    const { adapter, db, root, bindingId, base } = await fixture();
    await write(root, '00-入口/00-开始这里.md');
    await expect(adapter.checkArchiveStructure('old-binding')).rejects.toThrow('archive-binding-changed-before-read');

    const originalList = adapter.listArchiveEntries.bind(adapter);
    let replaced = false;
    adapter.listArchiveEntries = async (...args) => {
      const entries = await originalList(...args);
      if (!replaced) {
        replaced = true;
        await fs.rename(root, path.join(base, 'archive-replaced'));
        await fs.mkdir(root);
      }
      return entries;
    };
    await expect(adapter.checkArchiveStructure(bindingId)).rejects.toThrow('archive-root-identity-changed');
    expect(db.prepare('SELECT binding_id FROM archive_workspace_location WHERE id=1').get().binding_id).toBe(bindingId);
  });
});
