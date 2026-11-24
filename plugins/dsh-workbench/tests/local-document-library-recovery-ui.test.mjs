import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('recovers library reads and preserves a confirmed save when its list refresh fails', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = (await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { LocalDocumentLibraryPanel } from './LocalDocumentLibraryPanel.jsx';

      const first = { id: 'first', name: '合成资料.txt', size: 18, sha256: 'a'.repeat(64),
        sourceModifiedAt: '2026-11-24T00:00:00Z', extraction: 'plain-text' };
      const saved = { ...first, id: 'saved', name: '新合成资料.txt' };
      window.calls = { settings: 0, list: 0, searches: [], confirms: 0 };
      window.flags = { rejectSettings: true };
      const adapter = {
        getImportedDocumentLibrary: async () => {
          window.calls.settings++;
          if (window.flags.rejectSettings) throw new Error('SYNTHETIC_PRIVATE_ERROR');
          return { ocrLanguage: 'eng' };
        },
        listImportedDocuments: async () => {
          window.calls.list++;
          if (window.flags.holdList) {
            window.flags.holdList = false;
            return new Promise(resolve => { window.finishOldList = () => resolve([]); });
          }
          if (window.flags.rejectList) {
            window.flags.rejectList = false;
            throw new Error('SYNTHETIC_PRIVATE_ERROR');
          }
          return window.calls.confirms ? [first, saved] : [first];
        },
        searchImportedDocuments: async (query) => {
          window.calls.searches.push(query);
          if (window.flags.rejectSearch) {
            window.flags.rejectSearch = false;
            throw new Error('SYNTHETIC_PRIVATE_ERROR');
          }
          return [];
        },
        previewImportedDocument: async () => ({ ...saved, token: 'synthetic-token', text: '合成资料。' }),
        confirmImportedDocument: async () => { window.calls.confirms++; return saved; },
      };
      createRoot(document.getElementById('root')).render(React.createElement(LocalDocumentLibraryPanel, {
        adapter, onDraftDirtyChange: () => {},
      }));
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"test"' },
  })).outputFiles[0].text;

  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1040, height: 660 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4000);
    await page.route('**/*', (route) => route.request().url() === 'https://local-library-fixture.test/'
      ? route.fulfill({ contentType: 'text/html', body: '<html lang="zh"><body><main id="root"></main></body></html>' })
      : route.abort());
    await page.goto('https://local-library-fixture.test/');
    await page.addScriptTag({ content: bundle });

    const alert = page.getByRole('alert');
    await alert.filter({ hasText: '本机资料库读取失败' }).waitFor();
    expect(await page.getByText('SYNTHETIC_PRIVATE_ERROR').count()).toBe(0);
    expect(await page.getByText(/资料库为空|暂无资料/).count()).toBe(0);
    const retry = page.getByRole('button', { name: '重新读取本机资料库', exact: true });
    const search = page.getByRole('searchbox', { name: '检索本机资料' });
    await page.evaluate(() => { window.flags.rejectSettings = false; window.flags.holdList = true; });
    await retry.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在读取本机资料库' }).waitFor();
    await page.waitForFunction(() => typeof window.finishOldList === 'function');
    await alert.filter({ hasText: '本机资料库读取超时' }).waitFor({ timeout: 17000 });
    await retry.press('Enter');
    const first = page.getByRole('button', { name: /^合成资料\.txt/ });
    await first.waitFor();
    await search.and(page.locator(':focus')).waitFor();
    await page.evaluate(() => window.finishOldList());
    expect(await first.isVisible()).toBe(true);

    await search.fill('未找到的合成文本');
    await page.evaluate(() => { window.flags.rejectSearch = true; });
    await search.press('Enter');
    await alert.filter({ hasText: '本机资料检索失败' }).waitFor();
    expect(await first.isVisible()).toBe(true);
    await search.press('Enter');
    await page.getByText('没有匹配的本机资料。', { exact: true }).waitFor();

    await page.locator('input[type=file]').setInputFiles({
      name: '新合成资料.txt', mimeType: 'text/plain', buffer: Buffer.from('合成资料。'),
    });
    await page.evaluate(() => { window.flags.rejectList = true; });
    await page.getByRole('button', { name: '确认保存到本机资料库', exact: true }).press('Enter');
    await page.getByRole('status').filter({ hasText: '已保存 新合成资料.txt' }).waitFor();
    await alert.filter({ hasText: '清单刷新失败' }).waitFor();
    expect(await page.getByText(/保存失败|待确认|暂无资料|没有匹配的本机资料/).count()).toBe(0);
    await page.getByRole('button', { name: '显示全部', exact: true }).press('Enter');
    await page.getByRole('button', { name: /^新合成资料\.txt/ }).waitFor();
    expect(await page.evaluate(() => window.calls)).toEqual({
      settings: 3, list: 5, searches: ['未找到的合成文本', '未找到的合成文本'], confirms: 1,
    });
  } finally {
    await browser.close();
  }
}, 32_000);
