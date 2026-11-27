import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('keeps cancellation tied to the visible semantic search until it settles', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = (await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { OfflineSemanticSearchPanel } from './OfflineSemanticSearchPanel.jsx';

      window.searches = [];
      window.cancellations = [];
      const adapter = {
        getSemanticSearchStatus: async () => ({ modelDirectory: 'C:/synthetic', model: { id: 'fixture' }, documents: [] }),
        searchSemanticDocuments: ({ operationId }) => new Promise((resolve, reject) => {
          window.searches.push({ operationId, finish: () => resolve({ hits: [] }), cancel: () => reject(Error('semantic-operation-cancelled')) });
        }),
        cancelSemanticOperation: (operationId) => new Promise((resolve) => {
          window.cancellations.push({ operationId, resolve });
        }),
      };
      createRoot(document.getElementById('root')).render(React.createElement(OfflineSemanticSearchPanel, { adapter }));
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"test"' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const origin = 'https://archive-fixture.test/';
    await page.route('**/*', (route) => route.request().url() === origin
      ? route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' })
      : route.abort());
    await page.goto(origin);
    await page.addScriptTag({ content: bundle });
    await page.locator('.semantic-search-panel > summary').click();
    await page.getByText(/已索引 0 份文件/).waitFor();
    await page.locator('textarea').fill('fixture.md');
    await page.getByLabel('按意思提问').fill('合成查询');
    const search = page.getByRole('button', { name: '检索所列文件' });
    const cancel = page.getByRole('button', { name: '取消当前操作' });
    const waiting = page.getByText('正在取消，等待本机操作结束…');

    await search.click();
    await cancel.click();
    await waiting.waitFor();
    expect(await cancel.isDisabled()).toBe(true);
    expect(await search.isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.cancellations.map(({ operationId }) => operationId)))
      .toEqual(await page.evaluate(() => window.searches.map(({ operationId }) => operationId)));
    await page.evaluate(() => window.searches[0].finish());
    await search.click();
    await page.evaluate(() => window.cancellations[0].resolve({ cancelled: false }));
    await page.getByText('正在本机处理…').waitFor();
    expect(await page.getByRole('alert').count()).toBe(0);

    await cancel.click();
    const ids = await page.evaluate(() => ({
      searches: window.searches.map(({ operationId }) => operationId),
      cancellations: window.cancellations.map(({ operationId }) => operationId),
    }));
    expect(new Set(ids.searches).size).toBe(2);
    expect(ids.cancellations).toEqual(ids.searches);
    await page.evaluate(() => window.cancellations[1].resolve({ cancelled: true }));
    await waiting.waitFor();
    expect(await search.isDisabled()).toBe(true);
    await page.evaluate(() => window.searches[1].cancel());
    await page.getByRole('alert').getByText(/已取消本次语义操作/).waitFor();
    expect(await search.isEnabled()).toBe(true);
  } finally {
    await context.close();
    await browser.close();
  }
}, 15000);
