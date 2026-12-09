import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const styles = ['workbench.css', 'interface.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');

it('keeps tabbed task and archived task controls visible below the desktop header at double text size', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(client), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { createFixtureAdapter } from '../preview/fixture.mjs';
      const adapter = createFixtureAdapter();
      const read = adapter.getWorkspace;
      adapter.getWorkspace = async () => {
        const data = await read();
        const sample = data.handoffs.find(task => task.execution?.status === 'failed');
        const archived = { ...sample, id: 'synthetic-archived-focus', cardId: 'synthetic-deleted-card',
          goal: '历史合成任务\\n' + '键盘可访问性验收。'.repeat(20) };
        const second = { ...sample, id: 'synthetic-current-second', goal: '焦点核对 当前失败任务' };
        const firstArchived = { ...archived, id: 'synthetic-archived-first', goal: '焦点核对 第一条历史任务' };
        const secondArchived = { ...archived, id: 'synthetic-archived-second', goal: '焦点核对 第二条历史任务' };
        return { ...data, handoffs: [...data.handoffs, archived, second, firstArchived, secondArchived] };
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: bundle });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/ }).press('Enter');
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /^失败/ }).press('Enter');
    const results = page.getByRole('region', { name: '任务筛选结果' });
    const origin = results.getByRole('button', { name: /^查看任务：检查播放量变化/ });
    await origin.press('Enter');
    const detail = page.getByRole('complementary', { name: '业务卡片详情' });
    const showEvidence = detail.getByRole('button', { name: '任务资料与记录', exact: true });
    const showHistory = detail.getByRole('button', { name: /^查看同卡交办记录/ });

    const doubleText = () => page.evaluate(() => {
      const nodes = [...document.querySelectorAll('.workbench, .workbench *')].filter(node => node instanceof HTMLElement);
      for (const node of nodes) if (node.dataset.scaledForTest) node.style.removeProperty('font-size');
      const sizes = nodes.map(node => parseFloat(getComputedStyle(node).fontSize));
      nodes.forEach((node, index) => {
        node.dataset.scaledForTest = 'true';
        node.style.setProperty('font-size', `${sizes[index] * 2}px`, 'important');
      });
    });
    const checkTab = async (before, expected, key) => {
      await before.focus();
      expect(await expected.evaluate(item => {
        const panel = item.closest('.detail-panel, .archived-handoff-detail');
        const header = panel.querySelector(':scope > .todo-sticky-detail-head');
        panel.scrollBy({ top: item.getBoundingClientRect().top - header.getBoundingClientRect().bottom + 32, behavior: 'instant' });
        const box = item.getBoundingClientRect();
        return header.getBoundingClientRect().bottom > box.top && !item.contains(document.elementFromPoint(box.left + box.width / 2, box.top + 8));
      })).toBe(true);
      await page.keyboard.press(key);
      await expected.and(page.locator(':focus')).waitFor();
      await expect.poll(() => expected.evaluate(item => {
        const box = item.getBoundingClientRect();
        const header = item.closest('.detail-panel, .archived-handoff-detail').querySelector(':scope > .todo-sticky-detail-head');
        return box.top >= header.getBoundingClientRect().bottom + 4 &&
          item.contains(document.elementFromPoint(box.left + box.width / 2, box.top + 8));
      })).toBe(true);
    };

    await showHistory.press('Enter');
    await detail.getByRole('button', { name: /^收起同卡交办记录/ }).and(page.locator(':focus')).waitFor();
    await doubleText();
    for (const size of [{ width: 1366, height: 768 }, { width: 940, height: 620 }]) {
      await page.setViewportSize(size);
      await checkTab(showEvidence, showHistory, 'Tab');
      await checkTab(showHistory, showEvidence, 'Shift+Tab');
    }
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.evaluate(() => { document.getElementById('root').style.width = '820px'; });
    expect(await detail.locator('.todo-sticky-detail-head').evaluate(el => getComputedStyle(el).position)).toBe('static');
    await detail.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await origin.and(page.locator(':focus')).waitFor();
    await results.getByRole('button', { name: /查看任务：历史合成任务/ }).press('Enter');
    const history = page.getByRole('region', { name: '已删除卡片的历史交办详情' });
    const fullGoal = history.getByText('完整任务目标', { exact: true });
    await fullGoal.waitFor();
    expect(await history.locator('.todo-sticky-detail-head').evaluate(el => getComputedStyle(el).position)).toBe('static');
    await page.evaluate(() => { document.getElementById('root').style.width = ''; });
    await doubleText();
    await checkTab(history.getByRole('button', { name: '返回任务列表', exact: true }), fullGoal, 'Tab');
    await history.getByRole('button', { name: '返回任务列表', exact: true }).press('Enter');

    await origin.press('Enter');
    await detail.getByRole('heading', { name: '检查播放量变化', exact: true }).waitFor();
    const newest = results.getByRole('button', { name: '查看任务：焦点核对 当前失败任务', exact: true });
    await newest.press('Enter');
    await detail.getByRole('heading', { name: '焦点核对 当前失败任务', exact: true }).waitFor();
    await detail.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await expect.poll(() => newest.evaluate(el => el === document.activeElement)).toBe(true);

    const search = page.getByRole('searchbox', { name: '搜索任务' });
    await search.fill('焦点核对');
    const first = results.getByRole('button', { name: '查看任务：焦点核对 第一条历史任务', exact: true });
    const last = results.getByRole('button', { name: '查看任务：焦点核对 第二条历史任务', exact: true });
    await first.press('Enter');
    await history.getByRole('heading', { name: '焦点核对 第一条历史任务', exact: true }).waitFor();
    await last.press('Enter');
    await history.getByRole('heading', { name: '焦点核对 第二条历史任务', exact: true }).waitFor();
    await history.getByRole('button', { name: '返回任务列表', exact: true }).press('Enter');
    await expect.poll(() => last.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await search.inputValue()).toBe('焦点核对');
    expect(await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /^失败/ }).getAttribute('aria-pressed')).toBe('true');
  } finally { await browser.close(); }
}, 24000);
