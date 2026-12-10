import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

import { createArchiveWorkspace, nonWindowsDocumentsDir } from '../src/host/archive-workspace.mjs';
import { ArchiveMarkdownPreview } from '../src/client/ArchiveMarkdownPreview.jsx';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';

const temporary = [];
const databases = [];

afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fixture({ directoryPicker = null } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-workspace-overview-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  const servedRoot = path.join(base, 'served');
  const archiveRoot = path.join(base, 'AI协作档案');
  await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(archiveRoot)]);
  for (const dir of ['00-入口', '01-个人档案', '02-项目档案/项目甲/深层目录', '03-通用方法', '04-推广', '90-历史归档', '99-杂项归档', '.git']) {
    await fs.mkdir(path.join(archiveRoot, dir), { recursive: true });
  }
  await fs.writeFile(path.join(archiveRoot, '00-入口', 'README.md'), '# 合成入口\n正文仅供预览测试 body-only-token');
  await fs.writeFile(path.join(archiveRoot, '00-入口', '00-开始这里.md'), '# 合成档案导航');
  await fs.writeFile(path.join(archiveRoot, '01-个人档案', '个人说明.txt'), '合成个人说明\n纯文本');
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', '深层目录', '跨层目标.txt'), '名称搜索命中');
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'report.md'), '# 合成项目正文');
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'preview.txt'), Buffer.alloc(256 * 1024 + 10, 0x61));
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'truncated-utf8.txt'), Buffer.concat([Buffer.alloc(256 * 1024 - 1, 0x61), Buffer.from([0xe2, 0x82, 0xac])]));
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'invalid-utf8.txt'), Buffer.from([0x61, 0xc3]));
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'image.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'payload.bin'), Buffer.from([0, 1, 2, 3]));
  await fs.writeFile(path.join(archiveRoot, '04-推广', '只登记.md'), '# 不读取 body-only-token');
  await fs.writeFile(path.join(archiveRoot, '90-历史归档', '旧资料.md'), '# 不读取 body-only-token');
  await fs.writeFile(path.join(archiveRoot, '99-杂项归档', '禁止.md'), '# 不列出 body-only-token');
  await fs.writeFile(path.join(archiveRoot, '.git', 'config'), 'hidden');
  await fs.writeFile(path.join(archiveRoot, '.hidden.md'), '# hidden body-only-token');

  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE workbench_cards(id TEXT PRIMARY KEY, title TEXT, project_name TEXT, responsible_agent_id TEXT, description TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT)');
  db.prepare('INSERT INTO workbench_cards(id,title,project_name,responsible_agent_id,description,created_at,updated_at,deleted_at) VALUES(?,?,?,?,?,?,?,NULL)')
    .run('card-synthetic', '合成卡片', null, null, '', new Date().toISOString(), new Date().toISOString());
  const store = { db };
  const adapter = createArchiveWorkspace({ store, stateDir, servedRoot, documentsDir: path.join(base, 'Documents'), discoveryRoots: [archiveRoot], directoryPicker });
  return { adapter, archiveRoot };
}

describe('archive workspace overview and safe preview', () => {
  it('verifies binary recovery evidence by the current archive binding and rejects indirect or restricted paths', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const { bindingId } = await adapter.getArchiveLocation();
    const relative = '02-项目档案/项目甲/payload.bin';
    const digest = createHash('sha256').update(Buffer.from([0, 1, 2, 3])).digest('hex');
    await expect(adapter.verifyArchiveRecoveryFileDigest(relative, bindingId)).resolves.toBe(digest);
    await expect(adapter.verifyArchiveRecoveryFileDigest(relative, 'different-binding')).rejects.toThrow('archive-recovery-binding-changed');
    await expect(adapter.verifyArchiveRecoveryFileDigest('04-推广/只登记.md', bindingId)).rejects.toThrow('仅登记');
    await expect(adapter.verifyArchiveRecoveryFileDigest('../payload.bin', bindingId)).rejects.toThrow();
    const linked = '02-项目档案/项目甲/linked.bin';
    await fs.link(path.join(archiveRoot, relative), path.join(archiveRoot, linked));
    await expect(adapter.verifyArchiveRecoveryFileDigest(linked, bindingId)).rejects.toThrow('archive-hardlink-blocked');
  });

  it('previews archive connection, cancels without syncing, and refreshes a stale plan', async () => {
    const { outputFiles } = await build({
      stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ArchiveWorkspace } from './ArchiveWorkspace.jsx';
        const names = ['getArchiveLocation','getArchiveOverview','listArchiveEntries','listCardArchiveLinks','previewArchiveEntry',
          'searchArchiveEntries','bindArchiveLocation','syncArchiveCards','previewArchiveConnection','checkArchiveStructure'];
        const adapter = Object.fromEntries(names.map(method => [method, (...args) => window.archiveFixture(method, args)]));
        createRoot(document.getElementById('root')).render(<ArchiveWorkspace adapter={adapter} />);
      ` },
      bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"test"' },
    });
    const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    const calls = [];
    try {
      const page = await browser.newPage({ viewport: { width: 720, height: 690 } });
      page.setDefaultTimeout(4000);
      await page.route('**/*', route => route.abort());
      let syncAttempts = 0;
      await page.exposeFunction('archiveFixture', async (method, args) => {
        calls.push({ method, args });
        if (method === 'getArchiveLocation') return { root: 'C:/synthetic/archive', bindingId: 'synthetic-binding', identityValid: true };
        if (method === 'getArchiveOverview') return { sections: [], suggestedLocation: null, directoryPickerAvailable: false };
        if (method === 'listArchiveEntries') return [];
        if (method === 'listCardArchiveLinks') return [];
        if (method === 'previewArchiveConnection') return {
          digest: 'synthetic-plan-digest', archiveCard: { title: '协作档案', description: '共用说明', descriptionSource: '系统默认说明', sources: [] },
          sections: [{ label: '项目档案', relativePath: '02-项目档案', description: '项目档案分类说明。', descriptionSource: '系统根据档案分类生成' }],
          projects: [{ name: '合成项目', description: '索引项目说明。', descriptionSource: '02-项目档案/README.md', relativePaths: ['02-项目档案/合成项目'], sources: [
            { relativePath: '02-项目档案/合成项目/00-项目入口.md', label: '项目入口' },
            { relativePath: '02-项目档案/合成项目/02-当前状态.md', label: '当前状态' },
          ], blocked: false }],
          issues: [{ path: '02-项目档案/合成项目', message: '入口文件有两份', code: 'duplicate-role' }],
        };
        if (method === 'syncArchiveCards') {
          syncAttempts += 1;
          if (syncAttempts === 1) throw new Error('archive-connection-plan-changed');
          return { created: 1, matched: 0, skipped: 0 };
        }
        if (method === 'checkArchiveStructure') return { issues: [], incomplete: false };
        throw new Error('unexpected fixture operation');
      });
      await page.setContent('<html lang="zh"><main id="root"></main></html>');
      await page.addScriptTag({ content: outputFiles[0].text });
      const preview = page.getByRole('button', { name: '预览接入', exact: true });
      await preview.waitFor();
      await preview.click();
      const plan = page.getByRole('region', { name: '档案接入预览' });
      await plan.getByText('接入预览', { exact: true }).waitFor();
      expect(await plan.getByText('共用说明').count()).toBe(1);
      expect(await plan.getByText('说明来源：02-项目档案/README.md').count()).toBe(1);
      expect(await plan.getByText('入口文件有两份').count()).toBe(1);
      await plan.getByRole('button', { name: '取消', exact: true }).click();
      expect(await page.getByRole('region', { name: '档案接入预览' }).count()).toBe(0);
      expect(calls.filter(({ method }) => method === 'syncArchiveCards')).toHaveLength(0);

      await preview.click();
      await page.getByRole('region', { name: '档案接入预览' }).getByRole('button', { name: '确认接入' }).click();
      await page.getByRole('alert').filter({ hasText: '档案结构或来源已变化，请重新预览后再确认接入。' }).waitFor();
      expect(await page.getByRole('region', { name: '档案接入预览' }).count()).toBe(0);
      expect(calls.filter(({ method }) => method === 'previewArchiveConnection')).toHaveLength(2);

      await preview.click();
      await page.getByRole('region', { name: '档案接入预览' }).getByRole('button', { name: '确认接入' }).click();
      await page.getByRole('status').filter({ hasText: '已同步到总览。新增 1 张卡片，关联 0 张。' }).waitFor();
      expect(calls.filter(({ method }) => method === 'syncArchiveCards').map(({ args }) => args))
        .toEqual([['synthetic-binding', 'synthetic-plan-digest'], ['synthetic-binding', 'synthetic-plan-digest']]);
    } finally { await browser.close(); }
  });

  it('uses the OS home directory when a non-Windows USERPROFILE is absent', () => {
    const syntheticHome = path.join(os.tmpdir(), 'synthetic-home');
    const documents = nonWindowsDocumentsDir('', syntheticHome);
    expect(documents).toBe(path.join(syntheticHome, 'Documents'));
    expect(path.isAbsolute(documents)).toBe(true);
  });

  it('suggests an existing recognizable archive without binding or writing', async () => {
    const { adapter, archiveRoot } = await fixture();
    const overview = await adapter.getArchiveOverview();
    expect(overview).toEqual({ suggestedLocation: archiveRoot, sections: [], directoryPickerAvailable: false });
    expect((await adapter.getArchiveLocation()).root).toBeNull();
    await expect(fs.stat(path.join(archiveRoot, '00-入口'))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(path.dirname(archiveRoot), 'Documents'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the bound archive and accessible shortcuts when the system denies one directory', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const binding = await adapter.getArchiveLocation();
    const section = path.join(archiveRoot, '00-入口');
    const readdir = fs.readdir;
    const denied = Object.assign(new Error('synthetic directory access denied'), { code: 'EACCES' });
    const read = vi.spyOn(fs, 'readdir').mockImplementation((dir, options) =>
      dir === section ? Promise.reject(denied) : readdir(dir, options));
    try {
      const overview = await adapter.getArchiveOverview();
      expect(overview.unavailableSections).toEqual(['入口']);
      expect(overview.sections.map(item => item.id)).toEqual(['personal', 'projects', 'rules']);
      await expect(adapter.listArchiveEntries()).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({ relativePath: '03-通用方法' }),
      ]));
      await expect(adapter.listArchiveEntries('00-入口')).rejects.toMatchObject({ code: 'EACCES' });
      expect(await adapter.getArchiveLocation()).toEqual(binding);
    } finally { read.mockRestore(); }
    expect((await adapter.getArchiveOverview()).unavailableSections).toBeUndefined();
    await expect(adapter.listArchiveEntries('00-入口')).resolves.toContainEqual(expect.objectContaining({ relativePath: '00-入口/README.md' }));
    const lstat = fs.lstat;
    const inspect = vi.spyOn(fs, 'lstat').mockImplementation((file, options) =>
      file === archiveRoot ? Promise.reject(denied) : lstat(file, options));
    try {
      await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: archiveRoot, bindingId: binding.bindingId,
        identityValid: false, accessDenied: true });
    } finally { inspect.mockRestore(); }
    expect(await adapter.getArchiveLocation()).toEqual(binding);
  });

  it('recovers a temporarily unavailable archive and keeps card links when it moves', async () => {
    const { adapter, archiveRoot } = await fixture();
    const base = await fs.realpath(path.dirname(archiveRoot));
    const original = path.join(base, path.basename(archiveRoot));
    const moved = path.join(base, '合成档案新位置');
    const incomplete = path.join(base, '缺少关联文件的合成档案');
    await fs.mkdir(incomplete);
    const move = async (from, to) => {
      expect(path.dirname(await fs.realpath(from))).toBe(base);
      expect(path.dirname(to)).toBe(base);
      await fs.rename(from, to);
    };
    await adapter.bindArchiveLocation(original);
    await adapter.saveCardArchiveLink('card-synthetic', '00-入口/README.md');
    const originalBinding = await adapter.getArchiveLocation();
    const originalLinks = await adapter.listCardArchiveLinks('card-synthetic');
    expect(originalLinks).toHaveLength(1);
    const { outputFiles } = await build({
      stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ArchiveWorkspace } from './ArchiveWorkspace.jsx';
        const adapter = Object.fromEntries(['getArchiveLocation', 'getArchiveOverview', 'listArchiveEntries', 'listCardArchiveLinks',
          'previewArchiveEntry', 'searchArchiveEntries', 'bindArchiveLocation', 'syncArchiveCards', 'checkArchiveStructure'].map(method => [method, (...args) => window.archiveFixture(method, args)]));
        createRoot(document.getElementById('root')).render(<ArchiveWorkspace adapter={adapter}
          cards={[{ id: 'card-synthetic', title: '合成卡片' }]} />);
      ` },
      bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"test"' },
    });
    const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    let syncs = 0;
    try {
      const page = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(4000);
      await page.route('**/*', route => route.abort());
      let holdRead = 'getArchiveLocation';
      let releaseRead;
      const searchCalls = [];
      const previewCalls = [];
      const structureChecks = [];
      await page.exposeFunction('archiveFixture', (method, args) => {
        if (method === 'searchArchiveEntries') searchCalls.push(args);
        if (method === 'previewArchiveEntry') previewCalls.push(args);
        if (method === 'checkArchiveStructure') structureChecks.push(args);
        if (method === holdRead) {
          holdRead = null;
          return new Promise((resolve) => { releaseRead = resolve; });
        }
        if (method === 'syncArchiveCards') { syncs++; return { created: 2, matched: 1, skipped: 1, ambiguousProjectNames: ['合成同名项目'] }; }
        if (method === 'checkArchiveStructure') return { issues: [], incomplete: false };
        if (!['getArchiveLocation', 'getArchiveOverview', 'listArchiveEntries', 'listCardArchiveLinks',
          'previewArchiveEntry', 'searchArchiveEntries', 'bindArchiveLocation'].includes(method)) throw Error('Unexpected fixture operation');
        return adapter[method](...args);
      });
      await page.setContent('<html lang="zh"><main id="root"></main></html>');
      await page.clock.install({ time: new Date('2026-11-24T02:00:00Z') });
      await page.addScriptTag({ content: outputFiles[0].text });
      const entries = page.getByRole('region', { name: '档案条目' });
      const entryFolder = entries.getByRole('button', { name: /00-入口/ });
      const recheck = page.getByRole('button', { name: '重新检查档案位置' });
      const retry = page.getByRole('button', { name: '重新读取档案' });
      const refresh = page.getByRole('button', { name: '刷新档案', exact: true });
      const sync = page.getByRole('button', { name: '同步到总览', exact: true });
      const loading = page.locator('.archive-loading');
      const alert = page.getByRole('alert');
      const heading = page.getByRole('heading', { name: '协作档案', exact: true });
      await loading.getByText('正在检查档案位置…', { exact: true }).waitFor();
      await page.clock.runFor(5000);
      await loading.getByText('本机读取耗时较长', { exact: false }).waitFor();
      await page.clock.runFor(10_000);
      await alert.getByText('读取档案位置超时。可在此处重试。').waitFor();
      expect(await page.getByRole('button', { name: '绑定此档案位置' }).count()).toBe(0);
      await retry.press('Enter');
      await entryFolder.waitFor();
      expect(await page.locator('.archive-explorer').evaluate((explorer) => explorer.compareDocumentPosition(explorer.parentElement.querySelector('.archive-settings')) & Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy();
      expect(await page.locator('.archive-settings').evaluate((settings) => settings.open)).toBe(false);
      expect(await heading.and(page.locator(':focus')).count()).toBe(1);
      releaseRead({ root: null, bindingId: null, sections: [] });
      await page.clock.runFor(100);
      expect(await entryFolder.count()).toBe(1);

      const structure = page.getByLabel('档案结构检查', { exact: true });
      await structure.locator('summary').press('Enter');
      expect(structureChecks).toEqual([]);
      holdRead = 'checkArchiveStructure';
      await structure.getByRole('button', { name: '检查结构', exact: true }).press('Enter');
      await structure.getByRole('status').getByText('正在检查档案入口和项目目录…').waitFor();
      await page.clock.runFor(15_000);
      await structure.getByRole('alert').getByText('检查超时，请重试。').waitFor();
      await structure.getByRole('button', { name: '重新检查结构' }).press('Enter');
      await structure.getByRole('status').getByText('档案入口和项目结构检查通过。').waitFor();
      releaseRead({ issues: [{ path: '旧结果', message: '不得覆盖重试结果' }], incomplete: true });
      await page.clock.runFor(100);
      expect(await structure.getByText('旧结果').count()).toBe(0);
      expect(structureChecks).toEqual([[originalBinding.bindingId], [originalBinding.bindingId]]);
      await structure.locator('summary').press('Enter');

      holdRead = 'listArchiveEntries';
      await entryFolder.press('Enter');
      await loading.getByText('正在读取目录…', { exact: true }).waitFor();
      await page.clock.runFor(15_000);
      await alert.getByText('读取档案目录超时。可在此处重试。').waitFor();
      await page.getByText('档案读取失败', { exact: true }).waitFor();
      expect(await entries.getByText('此处没有可显示的条目。').count()).toBe(0);
      await retry.press('Enter');
      await entries.getByRole('button', { name: /README\.md/ }).waitFor();
      releaseRead([]);
      await page.clock.runFor(100);
      expect(await entries.getByRole('button', { name: /README\.md/ }).count()).toBe(1);

      const documentEntry = entries.getByRole('button', { name: /README\.md/ });
      const noMatches = entries.getByText('没有匹配项。可修改关键词，或返回目录。', { exact: true });
      await entries.getByRole('checkbox', { name: '搜索 Markdown/纯文本正文', exact: true }).check();
      const searchBox = entries.getByRole('searchbox', { name: '搜索正文', exact: true });
      await searchBox.fill('body-only-token');
      holdRead = 'searchArchiveEntries';
      await searchBox.press('Enter');
      await entries.getByRole('status').getByText('正在搜索档案…').waitFor();
      expect(await noMatches.count()).toBe(0);
      await page.clock.runFor(15_000);
      await entries.getByRole('alert').getByText('档案搜索超时。可重试，或缩小搜索范围。').waitFor();
      expect(await noMatches.count()).toBe(0);
      await entries.getByRole('button', { name: '重试搜索' }).press('Enter');
      await documentEntry.waitFor();
      expect(await searchBox.inputValue()).toBe('body-only-token');
      expect(await searchBox.and(page.locator(':focus')).count()).toBe(1);
      const searchArgs = ['body-only-token', { searchContent: true, relativePath: '00-入口' }];
      expect(searchCalls).toEqual([searchArgs, searchArgs]);
      releaseRead({ entries: [], truncated: false });
      await page.clock.runFor(100);
      expect(await documentEntry.count()).toBe(1);

      const inspector = page.getByRole('complementary', { name: '档案预览与卡片关联' });
      holdRead = 'previewArchiveEntry';
      await documentEntry.press('Enter');
      await inspector.getByRole('status').getByText('正在读取内容…').waitFor();
      await page.clock.runFor(15_000);
      await inspector.getByRole('alert').getByText('读取预览超时。').waitFor();
      expect(await documentEntry.getAttribute('aria-current')).toBe('true');
      await inspector.getByRole('button', { name: '重新读取预览' }).press('Enter');
      const markdown = page.getByLabel('Markdown 原文');
      await markdown.filter({ hasText: '正文仅供预览测试 body-only-token' }).waitFor();
      expect(await inspector.getByRole('heading', { name: 'README.md', exact: true }).and(page.locator(':focus')).count()).toBe(1);
      const previewArgs = ['00-入口/README.md', originalBinding.bindingId];
      expect(previewCalls).toEqual([previewArgs, previewArgs]);
      releaseRead({ relativePath: '00-入口/README.md', type: 'markdown', text: '迟到的旧版本' });
      await page.clock.runFor(100);
      expect(await markdown.filter({ hasText: '迟到的旧版本' }).count()).toBe(0);

      await searchBox.fill('SYN-absent-search-document');
      await searchBox.press('Enter');
      await noMatches.waitFor();
      await entries.getByRole('button', { name: '返回目录', exact: true }).press('Enter');
      await documentEntry.waitFor();

      await page.getByRole('button', { name: '档案根目录', exact: true }).press('Enter');
      await entryFolder.waitFor();
      holdRead = 'listArchiveEntries';
      await entryFolder.press('Enter');
      await loading.getByText('正在读取目录…', { exact: true }).waitFor();
      await page.getByRole('navigation', { name: '档案快捷视图和目录' }).getByRole('button', { name: '入口', exact: true }).press('Enter');
      await loading.waitFor({ state: 'hidden' });
      await documentEntry.waitFor();
      releaseRead([]);
      await page.clock.runFor(100);
      expect(await entries.getByRole('button', { name: /README\.md/ }).count()).toBe(1);

      const shortcut = page.getByRole('navigation', { name: '档案快捷视图和目录' }).getByRole('button', { name: '入口', exact: true });
      await refresh.press('Enter');
      await page.getByText('当前目录已刷新。', { exact: true }).waitFor();
      await documentEntry.waitFor();
      expect(await refresh.and(page.locator(':focus')).count()).toBe(1);
      expect(await shortcut.getAttribute('class')).toBe('is-active');
      expect(syncs).toBe(0);
      await sync.press('Enter');
      await page.getByRole('status').filter({ hasText: '已同步到总览。新增 2 张卡片，关联 1 张。' }).waitFor();
      await page.getByRole('status').filter({ hasText: '请核对同名项目「合成同名项目」。' }).waitFor();
      await entryFolder.waitFor();
      expect(syncs).toBe(1);
      await move(original, moved);
      await entryFolder.click();
      await retry.click();
      await page.getByText('档案暂不可用', { exact: true }).waitFor();
      expect(await page.getByRole('alert').count()).toBe(1);
      expect(await sync.count()).toBe(0);
      expect(await entries.count()).toBe(0);
      expect(await adapter.getArchiveLocation()).toMatchObject({
        root: original, bindingId: originalBinding.bindingId, identityValid: false, unavailableReason: 'missing', linkedPathCount: 1,
      });
      expect(await page.getByRole('alert').innerText()).toContain('重新连接原磁盘或挂载位置');
      await expect(adapter.listArchiveEntries()).rejects.toThrow('archive-root-location-missing');
      await fs.mkdir(original);
      await recheck.press('Enter');
      await page.getByRole('alert').filter({ hasText: '这个位置现在指向不同的文件夹' }).waitFor();
      expect(await entries.count()).toBe(0);
      expect(await adapter.getArchiveLocation()).toMatchObject({
        root: original, bindingId: originalBinding.bindingId, identityValid: false, unavailableReason: 'identity-changed', linkedPathCount: 1,
      });
      await expect(adapter.listArchiveEntries()).rejects.toThrow('archive-root-identity-changed');
      await fs.rmdir(original);
      await move(moved, original);
      await recheck.press('Enter');
      await entryFolder.waitFor();
      await page.getByText('档案已恢复读取。', { exact: true }).waitFor();
      expect(syncs).toBe(1);
      expect(await adapter.getArchiveLocation()).toMatchObject({ bindingId: originalBinding.bindingId, identityValid: true });
      await entryFolder.click();
      await entries.getByRole('button', { name: /README\.md/ }).click();
      await page.getByLabel('Markdown 原文').filter({ hasText: '正文仅供预览测试 body-only-token' }).waitFor();

      await move(original, moved);
      await refresh.click();
      await recheck.waitFor();
      expect(syncs).toBe(1);
      expect(await page.getByRole('status').filter({ hasText: '已同步到总览' }).count()).toBe(0);
      const directory = page.getByRole('textbox', { name: '档案目录', exact: true });
      const consent = page.getByRole('checkbox', { name: /确认这是同一档案移动后的新位置/ });
      const bind = page.getByRole('button', { name: '绑定此档案位置' });
      await directory.fill(incomplete);
      expect(await bind.isDisabled()).toBe(true);
      await consent.check();
      await bind.click();
      await page.getByRole('alert').filter({ hasText: '新位置缺少现有卡片引用' }).waitFor();
      expect(await directory.inputValue()).toBe(incomplete);
      expect(await adapter.getArchiveLocation()).toMatchObject({ root: original, bindingId: originalBinding.bindingId });

      await directory.fill(moved);
      await consent.check();
      await bind.click();
      await entryFolder.waitFor();
      const relocated = await adapter.getArchiveLocation();
      expect(relocated).toMatchObject({ root: moved, identityValid: true, linkedPathCount: 1 });
      expect(relocated.bindingId).not.toBe(originalBinding.bindingId);
      expect(await adapter.listCardArchiveLinks('card-synthetic')).toEqual(originalLinks);
      expect(syncs).toBe(2);
    } finally { await browser.close(); }
  }, 25_000);

  it('lists all supported entry kinds and recognizes the bound archive sections', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const overview = await adapter.getArchiveOverview();
    expect(overview.suggestedLocation).toBeNull();
    expect(overview.sections.map(({ id, relativePath }) => [id, relativePath])).toEqual([
      ['entry', '00-入口'], ['personal', '01-个人档案'], ['projects', '02-项目档案'], ['rules', '03-通用方法'],
    ]);
    const entries = await adapter.listArchiveEntries('02-项目档案/项目甲');
    expect(entries.map(({ name, type, readAllowed, linkAllowed, restricted }) => ({ name, type, readAllowed, linkAllowed, restricted }))).toEqual(expect.arrayContaining([
      { name: '深层目录', type: 'directory', readAllowed: false, linkAllowed: false, restricted: false },
      { name: 'report.md', type: 'markdown', readAllowed: true, linkAllowed: true, restricted: false },
      { name: 'preview.txt', type: 'text', readAllowed: true, linkAllowed: false, restricted: false },
      { name: 'image.png', type: 'image', readAllowed: true, linkAllowed: true, restricted: false },
      { name: 'payload.bin', type: 'file', readAllowed: false, linkAllowed: false, restricted: false },
    ]));
    const promotion = await adapter.listArchiveEntries('04-推广');
    expect(promotion.find((item) => item.name === '只登记.md')).toMatchObject({ readAllowed: false, linkAllowed: false, restricted: true });
    await expect(adapter.listArchiveEntries('.git')).rejects.toThrow();
    await expect(adapter.listArchiveEntries('99-杂项归档')).rejects.toThrow();
    await expect(adapter.listArchiveEntries('../00-入口')).rejects.toThrow();
    await fs.mkdir(path.join(archiveRoot, '合成空目录'));
    await expect(adapter.listArchiveEntries('合成空目录')).resolves.toEqual([]);
    await expect(adapter.listArchiveEntries('合成失联目录')).rejects.toThrow('archive-folder-unavailable');
  });

  it('searches names across nested paths without searching file bodies', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    await expect(adapter.searchArchiveEntries('跨层目标')).resolves.toMatchObject({
      truncated: false,
      entries: [expect.objectContaining({ relativePath: '02-项目档案/项目甲/深层目录/跨层目标.txt', type: 'text' })],
    });
    await expect(adapter.searchArchiveEntries('body-only-token')).resolves.toMatchObject({ entries: [], truncated: false });
    await expect(adapter.searchArchiveEntries('../')).resolves.toMatchObject({ entries: [], truncated: false });
  });

  it('searches Markdown and plain-text bodies only on explicit request and skips hidden, restricted, linked, oversized and invalid text', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    await fs.link(
      path.join(archiveRoot, '01-个人档案', '个人说明.txt'),
      path.join(archiveRoot, '02-项目档案', '项目甲', 'hardlink.md'),
    );

    const result = await adapter.searchArchiveEntries('body-only-token', { searchContent: true });
    expect(result).toMatchObject({ truncated: false, skippedOversize: true, skippedUnreadable: true });
    expect(result.entries).toEqual([
      expect.objectContaining({
        name: 'README.md', relativePath: '00-入口/README.md', type: 'markdown',
        matchLine: 2, snippet: '正文仅供预览测试 body-only-token', readAllowed: true,
      }),
    ]);
  });

  it('limits body search to the selected subtree and preserves a matching long-line snippet', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'long-line.md'), `${'前缀'.repeat(160)}命中关键词\n第二行也包含命中关键词`);

    const scoped = await adapter.searchArchiveEntries('命中关键词', { searchContent: true, relativePath: '02-项目档案' });
    const longLineHits = scoped.entries.filter((entry) => entry.relativePath === '02-项目档案/项目甲/long-line.md');
    expect(longLineHits).toHaveLength(1);
    expect(longLineHits[0]).toMatchObject({ matchLine: 1, readAllowed: true });
    expect(longLineHits[0].snippet).toContain('命中关键词');
    expect(scoped.entries.every((entry) => entry.relativePath.startsWith('02-项目档案/'))).toBe(true);
    await expect(adapter.searchArchiveEntries('命中关键词', { searchContent: true, relativePath: '04-推广' }))
      .rejects.toThrow('archive-content-search-restricted');
    await expect(adapter.searchArchiveEntries('命中关键词', { searchContent: true, relativePath: '99-杂项归档' }))
      .rejects.toMatchObject({ code: 'blocked-segment' });
  });

  it('stops body search at the aggregate byte and result limits', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const bytesDir = path.join(archiveRoot, '03-通用方法', '合成字节上限');
    await fs.mkdir(bytesDir);
    await Promise.all(Array.from({ length: 17 }, (_, index) => fs.writeFile(path.join(bytesDir, `body-${index}.md`), Buffer.alloc(256 * 1024, 0x61))));
    await expect(adapter.searchArchiveEntries('no-match', { searchContent: true, relativePath: '03-通用方法/合成字节上限' }))
      .resolves.toMatchObject({ entries: [], truncated: true });

    const resultsDir = path.join(archiveRoot, '03-通用方法', '合成结果上限');
    await fs.mkdir(resultsDir);
    await Promise.all(Array.from({ length: 201 }, (_, index) => fs.writeFile(path.join(resultsDir, `match-${index}.md`), 'result-cap-hit')));
    const result = await adapter.searchArchiveEntries('result-cap-hit', { searchContent: true, relativePath: '03-通用方法/合成结果上限' });
    expect(result.entries).toHaveLength(200);
    expect(new Set(result.entries.map(({ relativePath }) => relativePath)).size).toBe(200);
    expect(result.truncated).toBe(true);
  });

  it('rejects an expected binding mismatch before invoking the document reader', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const reader = vi.fn(async () => ({ text: 'must not be read' }));
    await expect(adapter.readArchiveDocument('02-项目档案/项目甲/report.md', reader, 'stale-binding'))
      .rejects.toThrow('archive-binding-changed-before-read');
    expect(reader).not.toHaveBeenCalled();
  });

  it('uses only the native DSH picker, handles cancellation, and never binds the selected path', async () => {
    const pick = vi.fn(async () => null);
    const { adapter, archiveRoot } = await fixture();
    const service = { capability: () => ({ kind: 'native', pick }) };
    adapter.setDirectoryPicker(service);
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ directoryPickerAvailable: true });
    await expect(adapter.chooseArchiveDirectory()).resolves.toBeNull();
    expect(pick).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect((await adapter.getArchiveLocation()).root).toBeNull();

    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: vi.fn(async () => archiveRoot) }) });
    await expect(adapter.chooseArchiveDirectory()).resolves.toBe(archiveRoot);
    expect((await adapter.getArchiveLocation()).root).toBeNull();
  });

  it('hides browse and unknown picker capabilities and aborts a pending native chooser when removed', async () => {
    const { adapter, archiveRoot } = await fixture();
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'browse', list: vi.fn(), createDirectory: vi.fn() }) });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ directoryPickerAvailable: false });
    await expect(adapter.chooseArchiveDirectory()).rejects.toThrow('archive-folder-picker-unavailable');
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'future' }) });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ directoryPickerAvailable: false });

    let finishPick;
    let signal;
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: (currentSignal) => {
      signal = currentSignal;
      return new Promise((resolve) => { finishPick = resolve; });
    } }) });
    const pending = adapter.chooseArchiveDirectory();
    await vi.waitFor(() => expect(finishPick).toBeTypeOf('function'));
    adapter.setDirectoryPicker(null);
    await expect(pending).rejects.toThrow('archive-folder-picker-unavailable');
    expect(signal.aborted).toBe(true);
    finishPick(archiveRoot);
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: null });
  });

  it('does not invoke a picker removed in the same tick and uses its replacement on the next request', async () => {
    const { adapter, archiveRoot } = await fixture();
    const oldPick = vi.fn(async () => archiveRoot);
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: oldPick }) });
    const withdrawn = adapter.chooseArchiveDirectory();
    const replacementPick = vi.fn(async () => archiveRoot);
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: replacementPick }) });

    await expect(withdrawn).rejects.toThrow('archive-folder-picker-unavailable');
    expect(oldPick).not.toHaveBeenCalled();
    expect(replacementPick).not.toHaveBeenCalled();
    await expect(adapter.chooseArchiveDirectory()).resolves.toBe(archiveRoot);
    expect(replacementPick).toHaveBeenCalledTimes(1);
  });

  it('allows one chooser at a time, propagates picker failure, and keeps unsafe selections unbound', async () => {
    const { adapter, archiveRoot } = await fixture();
    let finishPick;
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: () => new Promise((resolve) => { finishPick = resolve; }) }) });
    const pending = adapter.chooseArchiveDirectory();
    await vi.waitFor(() => expect(finishPick).toBeTypeOf('function'));
    await expect(adapter.chooseArchiveDirectory()).rejects.toThrow('archive-folder-picker-already-open');
    finishPick(archiveRoot);
    await expect(pending).resolves.toBe(archiveRoot);

    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: async () => { throw new Error('native-picker-failed'); } }) });
    await expect(adapter.chooseArchiveDirectory()).rejects.toThrow('native-picker-failed');
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: async () => path.join(archiveRoot, '00-入口', 'README.md') }) });
    await expect(adapter.chooseArchiveDirectory()).rejects.toThrow('archive-location-not-directory');
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: null });
  });

  it('bounds wide name searches and reports truncation', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const folder = path.join(archiveRoot, '03-通用方法', '批量目录');
    await fs.mkdir(folder);
    await Promise.all(Array.from({ length: 501 }, (_, index) => fs.writeFile(path.join(folder, `受限搜索项-${index}.txt`), '')));
    const result = await adapter.searchArchiveEntries('受限搜索项');
    expect(result.entries).toHaveLength(500);
    expect(result.truncated).toBe(true);
  });

  it('previews only bounded trusted Markdown, plain text and fixed-MIME images', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    await expect(adapter.previewArchiveEntry('00-入口/README.md')).resolves.toMatchObject({ type: 'markdown', text: '# 合成入口\n正文仅供预览测试 body-only-token', truncated: false });
    await expect(adapter.previewArchiveEntry('01-个人档案/个人说明.txt')).resolves.toMatchObject({ type: 'text', text: '合成个人说明\n纯文本', truncated: false });
    const csv = '月份,金额\r\n2026-12,42\r\n';
    const csvBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv)]);
    await fs.writeFile(path.join(archiveRoot, '02-项目档案/项目甲/经营月报.csv'), csvBytes);
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/经营月报.csv')).resolves.toMatchObject({
      type: 'text', text: csv, truncated: false, contentSha256: createHash('sha256').update(csvBytes).digest('hex'),
    });
    const truncated = await adapter.previewArchiveEntry('02-项目档案/项目甲/preview.txt');
    expect(truncated).toMatchObject({ type: 'text', truncated: true });
    expect(truncated.contentSha256).toBeUndefined();
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/truncated-utf8.txt')).resolves.toMatchObject({ type: 'text', truncated: true });
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/invalid-utf8.txt')).rejects.toThrow('archive-text-not-valid-encoding');
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/image.png')).resolves.toMatchObject({ type: 'image', mimeType: 'image/png', base64: expect.any(String) });
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/payload.bin')).resolves.toMatchObject({ type: 'file', previewAllowed: false });
    await expect(adapter.previewArchiveEntry('04-推广/只登记.md')).rejects.toThrow();
    await expect(adapter.previewArchiveEntry('../00-入口/README.md')).rejects.toThrow();
    await fs.link(path.join(archiveRoot, '02-项目档案', '项目甲', 'report.md'), path.join(archiveRoot, '02-项目档案', '项目甲', 'hardlink.md'));
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/hardlink.md')).rejects.toThrow();
    await expect(adapter.listArchiveEntries('02-项目档案/项目甲')).resolves.not.toContainEqual(expect.objectContaining({ name: 'hardlink.md' }));
  });

  it('keeps file reference changes on the archive binding selected by the caller', async () => {
    const { adapter, archiveRoot } = await fixture();
    const cardId = 'card-synthetic';
    const existing = '00-入口/README.md';
    const newLink = '00-入口/second.md';
    const replacement = path.join(path.dirname(archiveRoot), 'separate-archive');
    await fs.mkdir(path.join(replacement, '00-入口'), { recursive: true });
    await fs.writeFile(path.join(archiveRoot, newLink), '原档案另一份合成文档');
    await fs.writeFile(path.join(replacement, existing), '另一份合成档案的同路径文件');
    await fs.writeFile(path.join(replacement, newLink), '替代档案另一份合成文档');
    await adapter.bindArchiveLocation(archiveRoot);
    const originalBinding = (await adapter.getArchiveLocation()).bindingId;
    const links = await adapter.saveCardArchiveLink(cardId, existing, originalBinding);
    await adapter.bindArchiveLocation(replacement, { movedArchive: true });
    const currentBinding = (await adapter.getArchiveLocation()).bindingId;
    expect(currentBinding).not.toBe(originalBinding);
    await expect(adapter.listArchiveEntries('00-入口', originalBinding)).rejects.toThrow('archive-binding-changed-before-read');
    await expect(adapter.listArchiveEntries('00-入口', currentBinding)).resolves.toContainEqual(expect.objectContaining({ relativePath: newLink }));
    await expect(adapter.saveCardArchiveLink(cardId, newLink, originalBinding)).rejects.toThrow('archive-reference-binding-changed');
    await expect(adapter.removeCardArchiveLink(cardId, existing, originalBinding)).rejects.toThrow('archive-reference-binding-changed');
    expect(await adapter.listCardArchiveLinks(cardId)).toEqual(links);
    await expect(adapter.saveCardArchiveLink(cardId, newLink, currentBinding)).resolves.toContainEqual(expect.objectContaining({ relativePath: newLink }));
    await expect(adapter.removeCardArchiveLink(cardId, newLink, currentBinding)).resolves.toEqual(links);
  });

  it('routes overview, search and preview through the isolated preview API', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-workspace-api-'));
    temporary.push(base);
    const stateDir = path.join(base, 'state');
    const servedRoot = path.join(base, 'served');
    const archiveRoot = path.join(base, 'AI协作档案');
    await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(path.join(archiveRoot, '00-入口'), { recursive: true}), fs.mkdir(path.join(archiveRoot, '02-项目档案'), { recursive: true})]);
    await fs.writeFile(path.join(archiveRoot, '00-入口', '00-开始这里.md'), '# 合成导航');
    await fs.writeFile(path.join(archiveRoot, '02-项目档案', 'API命中.txt'), 'API合成文本');
    const relativePath = '02-项目档案/可引用.md';
    const absolute = path.join(archiveRoot, relativePath);
    await fs.writeFile(absolute, '# 章节\r\n\r\n合成段落第一行\r\n合成段落第二行\r\n');
    const api = await createPreviewApi({
      WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir, port: 0, modelAdapter: null,
      archiveWorkspaceFactory: ({ store, stateDir: currentState }) => createArchiveWorkspace({ store, stateDir: currentState, servedRoot, documentsDir: path.join(base, 'Documents'), discoveryRoots: [archiveRoot] }),
    });
    try {
      await expect(api.call('getArchiveOverview', [])).resolves.toMatchObject({ suggestedLocation: archiveRoot, sections: [] });
      await api.call('bindArchiveLocation', [archiveRoot]);
      await expect(api.call('searchArchiveEntries', ['API命中'])).resolves.toMatchObject({ entries: [expect.objectContaining({ relativePath: '02-项目档案/API命中.txt' })], truncated: false });
      await expect(api.call('searchArchiveEntries', ['API合成文本', { searchContent: true, relativePath: '02-项目档案' }]))
        .resolves.toMatchObject({ entries: [expect.objectContaining({ relativePath: '02-项目档案/API命中.txt', matchLine: 1, snippet: 'API合成文本' })], truncated: false });
      await expect(api.call('previewArchiveEntry', ['02-项目档案/API命中.txt'])).resolves.toMatchObject({ type: 'text', text: 'API合成文本', truncated: false });
      const { bindingId } = await api.call('getArchiveLocation', []);
      const original = await api.call('previewArchiveEntry', [relativePath, bindingId]);
      const card = await api.call('saveCard', [{ title: '出处卡', projectName: '合成项目' }]);
      const request = { operation: 'save', relativePath, bindingId, contentSha256: original.contentSha256, startLine: 3, endLine: 4 };
      const passages = await api.call('cardArchivePassages', [card.id, request]);
      expect(passages).toEqual([expect.objectContaining({ bindingId, relativePath, startLine: 3, endLine: 4, contentSha256: original.contentSha256 })]);
      await expect(api.call('cardArchivePassages', [card.id, request])).resolves.toEqual(passages);
      await expect(api.call('listCardArchiveLinks', [card.id])).resolves.toEqual([]);
      await expect(api.call('cardArchivePassages', [card.id, { ...request, startLine: 2, endLine: 2 }])).rejects.toThrow('archive-passage-lines-invalid');
      await expect(api.call('cardArchivePassages', [card.id, { ...request, endLine: 5 }])).rejects.toThrow('archive-passage-lines-invalid');
      await expect(api.call('cardArchivePassages', [card.id, { ...request, relativePath: '04-推广/未公开.md' }])).rejects.toThrow('archive-document-read-denied');
      await expect(api.call('previewArchiveEntry', [relativePath, 'other-archive-binding'])).rejects.toThrow('archive-binding-changed-before-read');
      const passage = passages[0];
      const render = (source) => renderToStaticMarkup(React.createElement(ArchiveMarkdownPreview, {
        adapter: {}, preview: { ...source, passage }, bindingId, cardId: card.id, busy: false,
      }));
      expect(render(original)).toContain('<mark>3 │ 合成段落第一行');
      await fs.writeFile(absolute, '# 章节\n当前不同版本\n');
      await expect(api.call('cardArchivePassages', [card.id, request])).rejects.toThrow('archive-passage-version-changed');
      const changed = await api.call('previewArchiveEntry', [relativePath, bindingId]);
      expect(render(changed)).toContain('原文版本已变化');
      expect(render(changed)).not.toContain('<mark>');
      await expect(api.call('cardArchivePassages', [card.id, { operation: 'list' }])).resolves.toEqual(passages);
      await expect(api.call('cardArchivePassages', [card.id, { operation: 'remove', id: passage.id }])).resolves.toEqual([]);
    } finally { api.close(); }
  });
});
