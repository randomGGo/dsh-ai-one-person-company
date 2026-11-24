import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('keeps card run history separate and filters only the available readback', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = (await build({
    stdin: { resolveDir: path.resolve(client), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { CardRunHistory } from './CardRunHistory.jsx';
      const tasks = [
        ['newest', '此卡最新', 'completed', '2026-11-23T12:00:00'],
        ['failed', '此卡失败', 'failed', '2026-11-22T12:00:00'],
        ['older', '此卡较早', 'completed', '2026-11-21T12:00:00'],
        ['extra', '此卡第四条', 'completed', '2026-11-20T12:00:00'],
        ['fifth', '此卡第五条', 'completed', '2026-11-19T12:00:00'],
        ['sixth', '此卡第六条', 'completed', '2026-11-18T12:00:00'],
        ['final-page', '此卡尾页', 'completed', '2026-11-17T12:00:00'],
        ['unrelated', '另一张卡片', 'completed', '2026-11-24T12:00:00'],
      ].map(([id, goal, status, createdAt]) => ({ id, goal, createdAt, cardId: id === 'unrelated' ? 'other' : 'card', execution: { status } }));
      window.detailsOpened = [];
      createRoot(document.getElementById('root')).render(<CardRunHistory cardId="card" handoffs={tasks}
        describeExecution={status => status === 'completed' ? '已完成' : '失败'} onOpen={task => window.detailsOpened.push(task.id)} />);
    ` },
    bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/*', route => route.abort());
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle });
    const history = page.getByRole('region', { name: '此卡片的运行历史' });
    await history.getByText('已读回 7 条').waitFor();
    expect(await history.getByRole('listitem').count()).toBe(3);
    expect(await history.getByText('另一张卡片').count()).toBe(0);
    const more = history.getByRole('button', { name: '显示更多运行记录' });
    await more.press('Enter');
    expect(await history.getByRole('listitem').count()).toBe(6);
    expect(await history.locator('button:focus').textContent()).toContain('此卡第四条');
    await more.press('Enter');
    expect(await history.getByRole('listitem').count()).toBe(7);
    expect(await history.locator('button:focus').textContent()).toContain('此卡尾页');
    await history.getByText('筛选运行记录', { exact: true }).click();
    await history.getByLabel('执行状态').selectOption('失败');
    await history.getByText('符合条件 1 条').waitFor();
    await history.getByLabel('创建日期').fill('2026-11-23');
    await history.getByText('当前已读回记录中没有符合条件的交办。').waitFor();
    await history.getByLabel('创建日期').fill('2026-11-22');
    await history.getByRole('button', { name: /此卡失败/ }).press('Enter');
    expect(await page.evaluate(() => window.detailsOpened)).toEqual(['failed']);
    await history.getByRole('button', { name: '清除筛选' }).press('Enter');
    expect(await history.getByRole('listitem').count()).toBe(3);
    expect(await history.getByLabel('执行状态').evaluate(element => element === document.activeElement)).toBe(true);
  } finally { await browser.close(); }
}, 20_000);
