import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('reads card references independently and confirms removal from either desktop entry', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = (await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { ArchiveWorkspace } from './ArchiveWorkspace.jsx';
      import { CardReferencesPanel } from './CardReferencesPanel.jsx';
      const cards = [{ id: 'a', title: '合成卡 A' }, { id: 'b', title: '合成卡 B' }];
      const file = { relativePath: '02-项目档案/合成说明.md' };
      const passage = { id: 'paragraph', bindingId: 'synthetic', relativePath: '02-项目档案/合成报告.md', startLine: 3, endLine: 5 };
      let files = [file];
      let passages = [passage];
      window.flags = { holdPassages: true };
      window.calls = { files: [], removals: [] };
      const adapter = {
        getArchiveLocation: async () => ({ root: 'synthetic-root', bindingId: 'synthetic', identityValid: true }),
        getArchiveOverview: async () => ({ sections: [] }),
        listArchiveEntries: async () => [],
        listCardArchiveLinks: async (id) => {
          window.calls.files.push(id);
          if (window.flags.holdFiles === id) {
            window.flags.holdFiles = null;
            return new Promise(resolve => { window.finishOldFiles = () => resolve([file]); });
          }
          if (window.flags.rejectFiles === id) throw new Error('synthetic read failure');
          return id === 'a' ? files : [];
        },
        cardArchivePassages: async (id, request) => {
          if (request.operation === 'remove') {
            window.calls.removals.push([id, request.id]);
            if (window.flags.rejectRemove) throw new Error('synthetic uncertain response');
            passages = [];
          } else if (window.flags.holdPassages) {
            window.flags.holdPassages = false;
            return new Promise(resolve => { window.finishOldPassages = () => resolve([passage]); });
          }
          return passages;
        },
        removeCardArchiveLink: async (id, path, bindingId) => {
          window.calls.removals.push([id, path, bindingId]);
          files = [];
          return files;
        },
      };
      const run = async (action) => { try { await action(); return true; } catch { return false; } };
      createRoot(document.getElementById('root')).render(location.hash === '#archive'
        ? React.createElement(ArchiveWorkspace, { adapter, cards })
        : React.createElement(CardReferencesPanel, { adapter, cardId: 'a', archiveBindingId: 'synthetic',
          onAction: run, onOpenArchive() {}, onDraftDirtyChange() {} }));
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  })).outputFiles[0].text;

  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4000);
    await page.route('**/*', (route) => route.request().url() === 'https://card-reference-fixture.test/'
      ? route.fulfill({ contentType: 'text/html', body: '<html lang="zh"><body><main id="root" class="workbench"></main></body></html>' })
      : route.abort());
    await page.goto('https://card-reference-fixture.test/');
    await page.addScriptTag({ content: bundle });
    await page.getByText('资料引用', { exact: true }).press('Enter');
    const file = page.getByRole('button', { name: '02-项目档案/合成说明.md', exact: true });
    await file.waitFor();
    await page.getByRole('status').filter({ hasText: '正在读取段落引用' }).waitFor();
    await page.getByRole('alert').filter({ hasText: '段落引用读取超时' }).waitFor({ timeout: 17000 });
    expect(await file.isVisible()).toBe(true);
    const refresh = page.getByRole('button', { name: '刷新引用', exact: true });
    await refresh.press('Enter');
    const paragraph = page.getByRole('button', { name: '02-项目档案/合成报告.md · 第 3–5 行', exact: true });
    await paragraph.waitFor();
    await refresh.and(page.locator(':focus')).waitFor();
    const paragraphRemove = page.getByRole('button', { name: /移除段落引用.+合成报告/ });
    await paragraphRemove.press('Enter');
    const dialog = page.getByRole('dialog', { name: '移除资料引用？' });
    await dialog.getByRole('button', { name: '取消', exact: true }).and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Escape');
    await paragraphRemove.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => window.calls.removals)).toEqual([]);

    await page.evaluate(() => { window.flags.rejectRemove = true; });
    await paragraphRemove.press('Enter');
    const confirm = dialog.getByRole('button', { name: '确认移除', exact: true });
    await confirm.press('Enter');
    await dialog.getByRole('alert').filter({ hasText: '未确认引用已移除' }).waitFor();
    await page.keyboard.press('Escape');
    expect(await paragraph.isVisible()).toBe(true);
    await refresh.press('Enter');
    await paragraph.waitFor();

    await page.evaluate(() => { window.flags.rejectRemove = false; });
    await paragraphRemove.press('Enter');
    await confirm.press('Enter');
    await paragraph.waitFor({ state: 'hidden' });
    await refresh.and(page.locator(':focus')).waitFor();
    await page.evaluate(() => window.finishOldPassages());
    expect(await paragraph.isVisible()).toBe(false);
    expect(await file.isVisible()).toBe(true);

    await page.goto('https://card-reference-fixture.test/#archive');
    await page.reload();
    await page.addScriptTag({ content: bundle });
    const choice = page.getByLabel('选择业务卡片');
    await choice.selectOption('a');
    const listedFile = page.getByRole('list', { name: '已关联条目' }).locator('li > span').filter({ hasText: '02-项目档案/合成说明.md' });
    await listedFile.waitFor();
    await page.evaluate(() => { window.flags.rejectFiles = 'b'; });
    await choice.selectOption('b');
    await page.getByRole('alert').filter({ hasText: '文件引用读取失败' }).waitFor();
    expect(await listedFile.isVisible()).toBe(false);
    expect(await page.getByText('暂无整份文件引用。', { exact: true }).count()).toBe(0);
    await page.evaluate(() => { window.flags.rejectFiles = null; });
    await page.getByRole('button', { name: '刷新引用', exact: true }).press('Enter');
    await page.getByText('暂无整份文件引用。', { exact: true }).waitFor();
    await page.evaluate(() => { window.flags.holdFiles = 'a'; });
    await choice.selectOption('a');
    await page.waitForFunction(() => typeof window.finishOldFiles === 'function');
    await choice.selectOption('b');
    await page.getByText('暂无整份文件引用。', { exact: true }).waitFor();
    await page.evaluate(() => window.finishOldFiles());
    expect(await listedFile.isVisible()).toBe(false);
    await choice.selectOption('a');
    const archiveRemove = page.getByRole('button', { name: /移除引用.+合成说明/ });
    await archiveRemove.press('Enter');
    await dialog.getByText('只解除这张业务卡片的引用，档案文件保留。', { exact: true }).waitFor();
    await confirm.press('Enter');
    await listedFile.waitFor({ state: 'hidden' });
    await refresh.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => window.calls.removals)).toEqual([['a', '02-项目档案/合成说明.md', 'synthetic']]);
  } finally {
    await browser.close();
  }
}, 35000);
