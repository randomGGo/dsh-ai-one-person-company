import path from 'node:path';
import { readFile } from 'node:fs/promises';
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
      const repeatedGoal = '独立复核合成交付。' + '核对登记内容和原版说明。'.repeat(15);
      const tasks = [
        ['newest', repeatedGoal + '保留本次原文末尾', 'completed', '2026-11-23T12:00:00'],
        ['failed', '此卡失败', 'failed', '2026-11-22T12:00:00'],
        ['older', repeatedGoal + '其他轮次原文末尾', 'completed', '2026-11-21T12:00:00'],
        ['extra', '此卡第四条', 'completed', '2026-11-20T12:00:00'],
        ['fifth', '此卡第五条', 'completed', '2026-11-19T12:00:00'],
        ['sixth', '此卡第六条', 'completed', '2026-11-18T12:00:00'],
        ['final-page', '此卡尾页', 'completed', '2026-11-17T12:00:00'],
        ['unrelated', '另一张卡片', 'completed', '2026-11-24T12:00:00'],
      ].map(([id, goal, status, createdAt]) => ({ id, goal, createdAt, cardId: id === 'unrelated' ? 'other' : 'card', execution: { status },
        snapshot: id === 'newest' ? { agent: { name: '合成复核 Agent' } } : id === 'older' ? { agent: { name: '前一轮复核 Agent' } } : undefined,
      }));
      window.detailsOpened = [];
      createRoot(document.getElementById('root')).render(<CardRunHistory cardId="card" handoffs={tasks}
        describeExecution={status => status === 'completed' ? '已完成' : '失败'} onOpen={task => window.detailsOpened.push([task.id, task.goal])} />);
    ` },
    bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/*', route => route.abort());
    await page.setContent('<main class="workbench" style="width: min(100%, 42rem); margin: auto"><div id="root"></div></main>');
    await page.addStyleTag({ content: await readFile(path.join(client, 'card-run-history.css'), 'utf8') });
    await page.addScriptTag({ content: bundle });
    const history = page.getByRole('region', { name: '此卡片的运行历史' });
    await history.getByText('已读回 7 条').waitFor();
    expect(await history.getByRole('listitem').count()).toBe(3);
    expect(await history.getByText('另一张卡片').count()).toBe(0);
    const repeated = history.getByRole('button', { name: /^独立复核合成交付/ });
    expect(await repeated.count()).toBe(2);
    const titles = await repeated.locator('strong').allTextContents();
    expect(titles[0]).toBe(titles[1]);
    expect(titles[0].length).toBeLessThanOrEqual(65);
    const description = (button) => button.evaluate(element =>
      document.getElementById(element.getAttribute('aria-describedby'))?.textContent);
    expect(await description(repeated.first())).toContain('合成复核 Agent');
    expect(await description(repeated.last())).toContain('前一轮复核 Agent');
    expect(await repeated.first().locator('time').getAttribute('datetime')).toBe('2026-11-23T12:00:00');
    await repeated.first().press('Enter');
    const [id, goal] = await page.evaluate(() => window.detailsOpened.pop());
    expect(id).toBe('newest');
    expect(goal).toContain('保留本次原文末尾');
    await page.setViewportSize({ width: 720, height: 800 });
    await page.addStyleTag({ content: 'html { font-size: 200%; } .workbench { max-width: 324px; font-size: 1rem; }' });
    expect(await history.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await repeated.first().locator('strong').evaluate(el =>
      el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) * 2 + 1)).toBe(true);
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
    expect(await page.evaluate(() => window.detailsOpened)).toEqual([['failed', '此卡失败']]);
    const activeFilters = history.locator('details summary');
    await activeFilters.press('Enter');
    expect(await activeFilters.textContent()).toContain('失败 · 2026-11-22');
    await history.getByRole('button', { name: '清除筛选' }).press('Enter');
    expect(await history.getByRole('listitem').count()).toBe(3);
    expect(await activeFilters.evaluate(element => element === document.activeElement)).toBe(true);
    await activeFilters.press('Enter');
    await history.getByLabel('执行状态').selectOption('失败');
    await history.getByRole('button', { name: '清除筛选' }).press('Enter');
    expect(await history.getByRole('listitem').count()).toBe(3);
    expect(await history.getByLabel('执行状态').evaluate(element => element === document.activeElement)).toBe(true);
  } finally { await browser.close(); }
}, 20_000);
