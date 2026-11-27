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
        ['older', repeatedGoal + '\\n其他轮次原文末尾', 'completed', '2026-11-23T09:30:00'],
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
    page.setDefaultTimeout(3000);
    await page.route('**/*', route => route.abort());
    await page.setContent('<main class="workbench" style="width: min(100%, 42rem); margin: auto"><div id="root"></div></main>');
    await page.addStyleTag({ content: await readFile(path.join(client, 'card-run-history.css'), 'utf8') });
    await page.addScriptTag({ content: bundle });
    const history = page.getByRole('region', { name: '此卡片的运行历史' });
    await history.getByText('已读回 7 条 · 已显示 3 条', { exact: true }).waitFor();
    expect(await history.getByRole('listitem').count()).toBe(3);
    expect(await history.getByText('另一张卡片').count()).toBe(0);
    const repeated = history.getByRole('button', { name: /^独立复核合成交付/ });
    expect(await repeated.count()).toBe(2);
    const titles = await repeated.locator('strong').allTextContents();
    expect(titles[0]).toBe(titles[1]);
    expect(titles[0].length).toBeLessThanOrEqual(65);
    const description = (button) => button.evaluate(element => element.getAttribute('aria-describedby').split(' ')
      .map(id => document.getElementById(id)?.textContent).join(' '));
    expect(await description(repeated.first())).toContain('合成复核 Agent');
    expect(await description(repeated.last())).toContain('前一轮复核 Agent');
    expect(await repeated.first().locator('time').getAttribute('datetime')).toBe('2026-11-23T12:00:00');
    expect(await repeated.last().locator('time').getAttribute('datetime')).toBe('2026-11-23T09:30:00');
    expect(await repeated.first().locator('time').innerText()).toMatch(/^创建于/);
    for (const [row, taskId] of [[repeated.first(), 'newest'], [repeated.last(), 'older']]) {
      expect(await row.getByText(`编号 ${taskId}`, { exact: true }).count()).toBe(1);
      expect(await history.getByRole('button', { name: new RegExp(`编号 ${taskId}$`, 'u') }).count()).toBe(1);
    }
    expect(await history.getByRole('button', { name: /此卡失败/u }).getByText(/^编号/u).count()).toBe(0);
    await repeated.first().press('Enter');
    const [id, goal] = await page.evaluate(() => window.detailsOpened.pop());
    expect(id).toBe('newest');
    expect(goal).toContain('保留本次原文末尾');
    await page.setViewportSize({ width: 720, height: 800 });
    await page.addStyleTag({ content: 'html { font-size: 200%; } .workbench { max-width: 324px; font-size: 1rem; }' });
    expect(await history.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await repeated.first().locator('strong').evaluate(el =>
      el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) * 2 + 1)).toBe(true);
    const more = history.getByRole('button', { name: /^显示更多运行记录/u });
    expect(await more.innerText()).toContain('剩余 4 条');
    await more.press('Enter');
    expect(await history.getByRole('listitem').count()).toBe(6);
    expect(await more.innerText()).toContain('剩余 1 条');
    expect(await history.locator('button:focus').textContent()).toContain('此卡第四条');
    await more.press('Enter');
    expect(await history.getByRole('listitem').count()).toBe(7);
    expect(await history.locator('button:focus').textContent()).toContain('此卡尾页');
    const search = history.getByRole('searchbox', { name: '查找本卡交办', exact: true });
    await search.fill('其他轮次原文末尾');
    expect(await history.getByRole('listitem').count()).toBe(1);
    const matchingRow = history.getByRole('button', { name: /编号 older$/u });
    expect(await matchingRow.getByText(/匹配内容 · .*其他轮次原文末尾/u).count()).toBe(1);
    expect(await description(matchingRow)).toContain('其他轮次原文末尾');
    expect(await history.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await matchingRow.press('Enter');
    expect(await page.evaluate(() => window.detailsOpened.pop()?.[0])).toBe('older');
    await search.fill('extr');
    expect(await history.getByRole('button', { name: /此卡第四条.*编号 extra$/u }).count()).toBe(1);
    expect(await history.getByText(/^匹配内容/u).count()).toBe(0);
    await search.fill('任务编号：extra');
    expect(await history.getByRole('button', { name: /此卡第四条/u }).count()).toBe(1);
    await search.fill('任务编号：unrelated');
    await history.getByText('当前已读回记录中没有符合条件的交办。').waitFor();
    await search.fill('任务编号：无效');
    await history.getByText('任务编号格式无效，请粘贴从任务详情复制的编号。').waitFor();
    await history.getByRole('button', { name: '清除筛选' }).press('Enter');
    expect(await search.evaluate(element => element === document.activeElement)).toBe(true);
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
    await search.fill('任务编号：extra');
    await history.getByRole('status').filter({ hasText: '按编号查找 · 本卡全部状态和日期 · 匹配 1 条' }).waitFor();
    await history.getByRole('button', { name: /此卡第四条/u }).press('Enter');
    expect(await page.evaluate(() => window.detailsOpened.pop()?.[0])).toBe('extra');
    await search.fill('编号末尾 XTRA');
    await history.getByRole('status').filter({ hasText: '按编号末尾查找 · 本卡全部状态和日期 · 匹配 1 条' }).waitFor();
    await history.getByRole('button', { name: /此卡第四条.*编号 extra$/u }).waitFor();
    await search.fill('任务编号末尾：RELATED');
    await history.getByText('当前已读回记录中没有符合条件的交办。').waitFor();
    await search.fill('此卡第四条');
    await history.getByRole('status').filter({ hasText: '筛选外还有 1 条' }).waitFor();
    expect(await history.getByRole('listitem').count()).toBe(0);
    await history.getByRole('button', { name: '查看全部 1 条匹配', exact: true }).press('Enter');
    expect(await search.inputValue()).toBe('此卡第四条');
    await search.and(page.locator(':focus')).waitFor();
    expect(await history.getByRole('listitem').count()).toBe(1);
    await history.getByRole('button', { name: '清除筛选' }).press('Enter');
    await activeFilters.press('Enter');
    await history.getByLabel('执行状态').selectOption('失败');
    await activeFilters.press('Enter');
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

it('returns from a task to its original run history, keeping the filters and the opened row', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = (await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { createFixtureAdapter } from '../preview/fixture.mjs';
      const adapter = createFixtureAdapter();
      const read = adapter.getWorkspace;
      adapter.getWorkspace = async () => {
        const workspace = await read();
        const sample = workspace.handoffs.find(task => task.id === 'fixture-handoff-completed');
        const runs = Array.from({ length: 7 }, (_, n) => ({ ...sample, id: 'run-' + n,
          requestId: 'run-request-' + n, goal: '合成历史目标 ' + n, createdAt: '2028-01-21T10:00:0' + n }));
        return { ...workspace, handoffs: [...runs, ...workspace.handoffs] };
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
    ` },
    bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
    for (const file of ['workbench.css', 'interface.css', 'card-run-history.css']) {
      await page.addStyleTag({ content: await readFile(path.join(client, file), 'utf8') });
    }
    await page.addScriptTag({ content: bundle });
    await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
    const card = page.getByRole('button', { name: '抖音账号内容增长', exact: true });
    await card.press('Enter');
    const history = page.getByRole('region', { name: '此卡片的运行历史' });
    const filters = history.locator('summary');
    const search = history.getByRole('searchbox', { name: '查找本卡交办', exact: true });
    const openFilters = () => filters.evaluate(el => el.parentElement.open);
    await filters.press('Enter');
    await history.getByLabel('执行状态').selectOption({ label: '已完成' });
    await history.getByLabel('创建日期').fill('2028-01-21');
    await search.fill('合成历史目标');
    await history.getByText('符合条件 7 条 · 已显示 3 条', { exact: true }).waitFor();
    await history.getByRole('button', { name: '显示更多运行记录' }).press('Enter');
    const row = history.getByRole('button', { name: /^合成历史目标 3/ });
    const detail = page.getByRole('complementary', { name: '业务卡片详情' });
    for (const viewport of [{ width: 1366, height: 768 }, { width: 720, height: 680 }]) {
      await page.setViewportSize(viewport);
      const expanded = await openFilters();
      await row.press('Enter');
      await detail.getByRole('heading', { name: '合成历史目标 3', exact: true }).waitFor();
      await detail.getByRole('button', { name: '返回卡片运行历史', exact: true }).press('Enter');
      await history.getByText('符合条件 7 条 · 已显示 6 条', { exact: true }).waitFor();
      expect(await openFilters()).toBe(expanded);
      expect(await filters.textContent()).toContain('已完成 · 2028-01-21');
      expect(await search.inputValue()).toBe('合成历史目标');
      expect(await history.getByRole('listitem').count()).toBe(6);
      await row.and(page.locator(':focus')).waitFor();
      await filters.press('Enter');
    }
    await detail.getByRole('button', { name: '关闭详情', exact: true }).press('Enter');
    await card.and(page.locator(':focus')).waitFor();
    await card.press('Enter');
    expect(await history.getByRole('listitem').count()).toBe(3);
    expect(await search.inputValue()).toBe('');
    expect(await history.getByRole('button', { name: '清除筛选', exact: true }).count()).toBe(0);

    await page.getByRole('button', { name: 'Agent 设置', exact: true }).press('Enter');
    const roster = page.locator('.agent-settings-page');
    const memberSearch = roster.getByRole('searchbox', { name: '查找成员' });
    await memberSearch.fill('内容观察员');
    const owned = roster.locator('.agent-management-cards > summary[aria-label$="：内容观察员"]');
    await owned.press('Enter');
    const ownedCard = roster.getByRole('button', { name: '抖音账号内容增长', exact: true });
    await ownedCard.press('Enter');
    await search.fill('合成历史目标 3');
    await row.press('Enter');
    await detail.getByRole('heading', { name: '合成历史目标 3', exact: true }).waitFor();
    expect(await roster.isVisible()).toBe(false);
    await detail.getByRole('button', { name: '返回卡片运行历史', exact: true }).press('Enter');
    await row.and(page.locator(':focus')).waitFor();
    expect(await search.inputValue()).toBe('合成历史目标 3');
    expect(await memberSearch.inputValue()).toBe('内容观察员');
    await detail.getByRole('button', { name: '关闭详情', exact: true }).press('Enter');
    await ownedCard.and(page.locator(':focus')).waitFor();
  } finally { await browser.close(); }
}, 24_000);
