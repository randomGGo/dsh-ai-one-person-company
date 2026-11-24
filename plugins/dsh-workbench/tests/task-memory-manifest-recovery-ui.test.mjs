import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('lets the user retry memory manifests, task readbacks and source checks after an unreturned read', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { TaskMemoryManifest } from './TaskMemoryManifest.jsx';
      const root = createRoot(document.getElementById('root'));
      const records = { handoffId: 'fixture-task', current: { sessionId: 'fixture-session', requestId: 'fixture-request',
        documents: [{ relativePath: '合成说明.md', state: 'read', receiptId: 'receipt-a' }] }, history: [] };
      const take = (kind, reply) => {
        window.calls[kind] += 1;
        return window.calls[kind] === 1 || (kind === 'list' && window.calls.list === 4)
          ? new Promise(resolve => { window.late[kind] = resolve; }) : Promise.resolve(reply);
      };
      window.calls = { list: 0, task: 0, source: 0 };
      window.late = {};
      const adapter = {
        getTaskMemoryManifest: () => take('list', window.taskRefreshed ? records : {
          ...records, current: { ...records.current, requestId: 'newer-request' },
        }),
        getHandoff: () => take('task', {id:'fixture-task', execution: records.current}),
        inspectTaskMemorySource: () => take('source', {status:'matched', excerpt:'合成档案片段'}),
      };
      root.render(<TaskMemoryManifest adapter={adapter} handoffId="fixture-task" sessionId="fixture-session"
        requestId="fixture-request" archiveBindingId="fixture-binding"
        onTaskRead={() => { window.taskRefreshed = true; }} />);
    ` },
    define: { 'process.env.NODE_ENV': '"test"' },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({
    channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 650 }, serviceWorkers: 'block' });
    await page.route('**/*', route => route.abort());
    await page.clock.install();
    await page.setContent('<main id="root"></main>');
    await page.addScriptTag({ content: bundle });
    const summary = page.getByText('本轮读取了哪些资料', { exact: true });
    await summary.press('Enter');
    await page.waitForFunction(() => Boolean(window.late.list));
    await page.clock.runFor(15_100);
    await page.getByRole('alert').filter({ hasText: '读取资料清单超过 15 秒' }).waitFor({ timeout: 1800 });
    await page.getByRole('button', { name: '重新读取资料清单', exact: true }).press('Enter');

    const readTask = page.getByRole('button', { name: '读取当前任务记录', exact: true });
    await readTask.press('Enter');
    await page.waitForFunction(() => Boolean(window.late.task));
    await readTask.press('Space');
    expect(await page.evaluate(() => window.calls.task)).toBe(1);
    await page.clock.runFor(15_100);
    await page.getByRole('alert').filter({ hasText: '读取当前任务超过 15 秒' }).waitFor({ timeout: 1800 });
    expect(await readTask.evaluate(node => document.activeElement === node)).toBe(true);
    await readTask.press('Enter');
    await page.getByText('合成说明.md', { exact: true }).waitFor();

    const readSource = page.getByRole('button', { name: '核对来源和片段', exact: true });
    await readSource.press('Enter');
    await page.waitForFunction(() => Boolean(window.late.source));
    await page.clock.runFor(15_100);
    await page.getByRole('alert').filter({ hasText: '核对来源超过 15 秒' }).waitFor({ timeout: 1800 });
    expect(await readSource.evaluate(node => document.activeElement === node)).toBe(true);
    await readSource.press('Enter');
    await page.getByLabel('核验过的读取片段').getByText('合成档案片段', { exact: true }).waitFor();
    await page.evaluate(() => {
      window.late.list({ handoffId:'wrong-task' });
      window.late.task({ id:'wrong-task' });
      window.late.source({ status:'matched', excerpt:'迟到的旧片段' });
    });
    await page.clock.runFor(50);
    expect(await page.getByLabel('核验过的读取片段').textContent()).toBe('合成档案片段');
    expect(await page.getByRole('alert').count()).toBe(0);
    expect(await page.evaluate(() => window.calls)).toEqual({ list: 3, task: 2, source: 2 });

    await page.getByRole('button', { name: '重新读取资料清单', exact: true }).press('Enter');
    await page.waitForFunction(() => window.calls.list === 4);
    await summary.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在读取资料清单' }).waitFor({ state: 'hidden' });
    await summary.press('Enter');
    await page.getByText('合成说明.md', { exact: true }).waitFor();
    await page.evaluate(() => window.late.list({ handoffId:'wrong-task' }));
    await page.clock.runFor(50);
    expect(await page.getByRole('alert').count()).toBe(0);
    expect(await page.evaluate(() => window.calls.list)).toBe(5);
  } finally {
    await browser.close();
  }
}, 12000);
