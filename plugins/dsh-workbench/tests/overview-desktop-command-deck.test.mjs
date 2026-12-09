import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { overviewDesktopLayout } from '../src/client/overview-desktop-layout.mjs';

const client = new URL('../src/client/', import.meta.url);
const css = ['workbench.css', 'interface.css', 'release-center.css', 'desktop-settings.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');

async function centered(page, selector, limit = 1216) {
  const panel = page.locator(selector);
  await panel.waitFor();
  const area = await panel.evaluate(el => {
    const box = el.getBoundingClientRect();
    const parent = el.closest('.workbench-grid').getBoundingClientRect();
    return { left: box.left - parent.left, right: parent.right - box.right, width: box.width };
  });
  expect(Math.abs(area.left - area.right), selector).toBeLessThanOrEqual(2);
  expect(area.left, selector).toBeGreaterThanOrEqual(0);
  expect(area.width, selector).toBeLessThanOrEqual(limit);
}

it('keeps quick filters readable in a narrow to-do split pane', async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 2560, height: 1440 } });
    await page.setContent(`<div class="workbench command-workbench" style="width:2280px;height:1400px"><section class="todo-page wb-ui-surface" style="width:515px;padding:16px"><div class="todo-control-strip"><div class="todo-status-summary"><nav class="todo-quick-filters">${['全部任务','待确认','执行中','待验收','异常'].map(label => `<button class="todo-quick-filter">${label}<span>12</span></button>`).join('')}</nav></div><div class="todo-toolbar"><label class="todo-filter">其他状态<select><option>选择其他状态</option></select></label><input aria-label="搜索任务"></div></div></section></div>`);
    await page.addStyleTag({ content: `${css}\n${overviewDesktopLayout}` });
    const layout = await page.locator('.todo-control-strip').evaluate(el => {
      const rect = selector => { const r = el.querySelector(selector).getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height }; };
      const filters = rect('.todo-status-summary');
      const toolbar = rect('.todo-toolbar');
      const buttons = [...el.querySelectorAll('.todo-quick-filter')].map(button => button.getBoundingClientRect());
      return { columns: getComputedStyle(el).gridTemplateColumns, filters, toolbar,
        buttonHeights: buttons.map(button => button.height), filterLineCount: new Set(buttons.map(button => button.y)).size };
    });
    expect(layout.filters.width).toBeGreaterThan(200);
    expect(layout.toolbar.width).toBeGreaterThan(200);
    expect(Math.abs((layout.filters.y + layout.filters.height) - (layout.toolbar.y + layout.toolbar.height))).toBeLessThanOrEqual(1);
    expect(layout.filters.x + layout.filters.width).toBeLessThan(layout.toolbar.x);
    expect(Math.max(...layout.buttonHeights)).toBeLessThanOrEqual(40);
    expect(layout.filterLineCount).toBeGreaterThan(1);

    await page.locator('.workbench').evaluate(el => el.insertAdjacentHTML('beforeend', `
      <div class="workbench-grid has-detail" style="width:2280px;height:700px;grid-template-columns:minmax(0,1fr) 400px">
        <div class="overview-content overview-command-deck" data-overview-view="graph">
          <header class="overview-command-header">总览</header><div class="overview-view">关系画布</div>
          <section class="overview-command-support">CEO 工作区</section>
        </div><aside class="detail-panel wb-ui-surface">选中卡片详情</aside>
      </div>`));
    const support = page.locator('.overview-command-support');
    for (const view of ['graph', 'list', 'projects']) {
      await page.locator('.overview-command-deck').evaluate((el, value) => { el.dataset.overviewView = value; }, view);
      const placement = await page.locator('.overview-command-deck').evaluate((deck, supportNode) => {
        const lane = deck.getBoundingClientRect();
        const dock = supportNode.getBoundingClientRect();
        return { laneLeft: lane.left, laneWidth: lane.width, dockLeft: dock.left, dockWidth: dock.width };
      }, await support.elementHandle());
      expect(Math.abs((placement.dockLeft + placement.dockWidth / 2) - (placement.laneLeft + placement.laneWidth / 2)), view).toBeLessThanOrEqual(1);
    }
  } finally {
    await browser.close();
  }
}, 10_000);

it('scrolls the full card-list surface when archives are expanded and a detail is open', async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.setContent(`<div class="workbench command-workbench" style="width:1280px;height:720px"><div class="workbench-grid has-detail" style="height:660px;min-height:0">
      <div class="overview-content overview-command-deck" style="height:100%" data-overview-view="list"><header class="overview-command-header">业务总览</header><div class="overview-view wb-ui-surface">
        <section class="graph-overview overview-card-list"><header class="graph-heading overview-card-heading"><h2>全部业务卡 27 张</h2></header>
          <details class="overview-card-archives card-detail-fold" open><summary>已归档卡片</summary>${'<p class="overview-archived-card">合成归档记录</p>'.repeat(32)}</details>
          <div class="business-card-grid">${Array.from({length:27}, (_, index) => `<button class="workspace-business-card">合成业务卡片 ${index + 1}</button>`).join('')}</div>
        </section></div><section class="overview-command-support">CEO 工作区</section>
      </div><aside class="detail-panel wb-ui-surface" role="complementary" aria-label="业务卡片详情">选中卡片详情${'<p>详情记录</p>'.repeat(30)}</aside>
    </div></div>`);
    await page.addStyleTag({ content: `${css}\n${overviewDesktopLayout}` });
    const list = page.locator('.overview-card-list');
    const archives = list.locator('.overview-card-archives');
    const lastCard = list.locator('.business-card-grid button').last();
    for (const viewport of [{ width: 900, height: 720 }, { width: 2560, height: 1392 }]) {
      await page.setViewportSize(viewport);
      await expect.poll(() => list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
      await expect.poll(() => page.locator('.detail-panel').evaluate(el => el.isConnected && el.getBoundingClientRect().height > 0)).toBe(true);
      const before = await list.evaluate(el => el.scrollTop);
      const archiveBounds = await archives.boundingBox();
      await page.mouse.move(archiveBounds.x + archiveBounds.width / 2, archiveBounds.y + 20);
      await page.mouse.wheel(0, 500);
      await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(before);
      await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect.poll(() => lastCard.evaluate(el => {
        const item = el.getBoundingClientRect();
        const scroller = el.closest('.overview-card-list').getBoundingClientRect();
        return item.bottom <= scroller.bottom + 1;
      })).toBe(true);
      await list.evaluate(el => { el.scrollTop = 0; });
    }
  } finally {
    await browser.close();
  }
}, 10_000);

it('identifies the representative task on desktop business cards in both list views', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const adapter = createFixtureAdapter();
    const read = adapter.getWorkspace;
    adapter.getWorkspace = async () => {
      const workspace = await read();
      const cards = ['执行优先卡', '中断优先卡', '旧记录卡', ...Array.from({ length: 24 }, (_, index) => '合成滚动卡片 ' + index)].map((title, index) => ({
        ...workspace.cards[0], id: 'audit-card-' + index, title, projectName: '合成交办项目',
        description: '合成详情说明。'.repeat(80), metrics: [],
      }));
      const task = (id, index, day, status, goal) => ({
        ...workspace.handoffs[0], id, cardId: cards[index].id, goal,
        createdAt: '2026-11-' + day + 'T00:00:00Z',
        execution: { status, error: status === 'failed' ? 'opaque-synthetic-runtime-error' : null },
      });
      return { ...workspace, cards, handoffs: [
        task('latest-active', 0, '23', 'completed', '较新但已结束的任务'),
        task('active', 0, '22', 'running', '正在执行的唯一交办目标'.repeat(10)),
        task('latest-interrupted', 1, '23', 'failed', '较新但已失败的任务'),
        task('interrupted', 1, '22', 'interrupted', '待核对会话的交办'),
        task('legacy', 2, '22', 'failed', ''),
      ] };
    };
    createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
  `, resolveDir: fileURLToPath(client), loader: 'jsx' }, bundle: true, platform: 'browser', format: 'iife',
  loader: { '.css': 'empty' }, write: false, define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 640 }, serviceWorkers: 'block' });
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    const nav = page.getByRole('navigation', { name: '工作台主导航', exact: true });
    for (const name of ['卡片列表', '项目总览']) {
      if (name === '卡片列表') {
        await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
        await page.getByRole('button', { name, exact: true }).press('Enter');
      } else {
        await nav.getByRole('button', { name, exact: true }).press('Enter');
      }
      const search = page.getByRole('searchbox', { name: name === '卡片列表' ? '查找卡片' : '查找项目', exact: true });
      await search.fill('合成交办项目');
      const card = (title) => page.locator('.workspace-business-card')
        .filter({ has: page.getByRole('button', { name: title, exact: true }) });
      const active = card('执行优先卡');
      await active.waitFor();
      expect(await active.getByText('当前交办 · 执行中', { exact: true }).count()).toBe(1);
      const goal = active.locator('.workspace-card-task-goal');
      expect(await goal.innerText()).toMatch(/^正在执行的唯一交办目标.*…$/);
      const meta = active.locator('.workspace-card-task-meta');
      expect((await goal.boundingBox()).y).toBeLessThan((await meta.boundingBox()).y);
      expect(await meta.locator('time').getAttribute('datetime')).toBe('2026-11-22T00:00:00Z');
      expect(await meta.locator('time').innerText()).toMatch(/^创建于 /u);
      expect(await goal.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect(await active.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const interrupted = card('中断优先卡');
      expect(await interrupted.getByText(/待核对交办 · 中断/).count()).toBe(1);
      expect(await interrupted.getByText('待核对会话的交办', { exact: true }).count()).toBe(1);
      const legacy = card('旧记录卡');
      expect(await legacy.getByText('最近交办 · 失败', { exact: true }).count()).toBe(1);
      expect(await legacy.getByText('未记录任务目标', { exact: true }).count()).toBe(1);
      expect(await legacy.innerText()).not.toContain('opaque-synthetic-runtime-error');
      const open = active.getByRole('button', { name: /^查看交办：正在执行的唯一交办目标/ });
      expect(await open.getAttribute('aria-describedby')).toBe(await meta.getAttribute('id'));
      await active.getByRole('button', { name: '执行优先卡', exact: true }).focus();
      await page.keyboard.press('Tab');
      await open.and(page.locator(':focus')).waitFor();
      await page.keyboard.press('Enter');
      await page.locator('h2.todo-task-heading').filter({ hasText: /^正在执行的唯一交办目标/ }).waitFor();
      await page.getByRole('button', { name: '返回业务卡', exact: true }).press('Enter');
      await open.and(page.locator(':focus')).waitFor();
      expect(await search.inputValue()).toBe('合成交办项目');
    }
    await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
    await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
    const scrollList = page.locator('.overview-card-list');
    const scrollGrid = scrollList.locator('.business-card-grid').first();
    for (const viewport of [{ width: 900, height: 640 }, { width: 2560, height: 900 }]) {
      await page.setViewportSize(viewport);
      await expect.poll(() => scrollList.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
      const beforeListWheel = await scrollList.evaluate(el => el.scrollTop);
      const listBounds = await scrollList.locator('.overview-card-heading').boundingBox();
      await page.mouse.move(listBounds.x + listBounds.width / 2, listBounds.y + listBounds.height / 2);
      await page.mouse.wheel(0, 500);
      await expect.poll(() => scrollList.evaluate(el => el.scrollTop)).toBeGreaterThan(beforeListWheel);
      await scrollList.evaluate(el => { el.scrollTop = 0; });
    }
    await scrollGrid.locator('button').first().focus();
    await page.keyboard.press('PageDown');
    await expect.poll(() => scrollList.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await scrollList.evaluate(el => { el.scrollTop = 0; });
    await scrollList.getByRole('button', { name: '合成滚动卡片 0', exact: true }).press('Enter');
    const scrolledDetail = page.getByRole('complementary', { name: '业务卡片详情' });
    await scrollList.evaluate(el => { el.scrollTop = 0; });
    const beforeOpenDetailWheel = await scrollList.evaluate(el => el.scrollTop);
    const openListBounds = await scrollList.boundingBox();
    await page.mouse.move(openListBounds.x + openListBounds.width / 2, openListBounds.y + openListBounds.height / 2);
    await page.mouse.wheel(0, 500);
    await expect.poll(() => scrollList.evaluate(el => el.scrollTop)).toBeGreaterThan(beforeOpenDetailWheel);
    const detailBounds = await scrolledDetail.boundingBox();
    expect(detailBounds.y).toBeGreaterThanOrEqual(0);
    expect(detailBounds.y + detailBounds.height).toBeLessThanOrEqual(900);
  } finally {
    await browser.close();
  }
}, 15_000);

it('keeps the dense overview wide, preserves keyboard focus across views and retains five dedicated camera actions', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const adapter = createFixtureAdapter();
    const read = adapter.getWorkspace;
    window.projectProgressWrites = [];
    const saveProjectProgress = adapter.saveProjectProgress;
    adapter.saveProjectProgress = async input => {
      window.projectProgressWrites.push(input);
      return saveProjectProgress(input);
    };
    adapter.getWorkspace = async () => {
      const workspace = await read();
      const extra = [0, 1, 12].map(n => ({ ...workspace.agents[0], id: 'related-' + n, name: '合成关系 ' + n, managerId: n === 1 ? 'missing-manager' : workspace.agents[0].id }));
      const related = extra.flatMap((agent, j) => Array.from({length: [0, 1, 12][j]}, (_, i) => ({
        ...workspace.cards[0], id: agent.id + '-card-' + i, title: agent.name + ' 卡片 ' + i, responsibleAgentId: agent.id,
        description: '合成资料说明无需放入按钮名称。'.repeat(90),
      })));
      return { ...workspace, agents: [...workspace.agents, ...extra], cards: [...workspace.cards, ...related, ...Array.from({length: 36}, (_, i) => ({
        ...workspace.cards[0], id: 'dense-card-' + i, title: '合成卡片 ' + i, projectName: '内存项目 ' + (i % 5),
      }))] };
    };
    createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
  `, resolveDir: fileURLToPath(client), loader: 'jsx' }, bundle: true, platform: 'browser', format: 'iife',
    loader: { '.css': 'empty' }, write: false, define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    const nav = page.getByRole('navigation', { name: '工作台主导航', exact: true });
    const camera = page.getByRole('group', { name: '视图与布局', exact: true });
    await camera.waitFor();
    expect(await camera.getByRole('button').count()).toBe(5);
    const list = page.getByRole('button', { name: '卡片列表', exact: true });
    expect(await nav.getByRole('button', { name: '关系画布', exact: true }).getAttribute('aria-current')).toBe('page');
    await page.emulateMedia({ forcedColors: 'active' });
    await list.press('Enter');
    expect(await list.getAttribute('aria-pressed')).toBe('true');
    await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
    expect(await nav.getByRole('button', { name: '关系画布', exact: true }).getAttribute('aria-current')).toBe('page');
    await page.emulateMedia({ forcedColors: 'none' });
    for (const width of [900, 1366, 2560]) {
      await page.setViewportSize({ width, height: 768 });
      const stage = await page.locator('.graph-stage').boundingBox();
      expect(stage.width).toBeGreaterThan(width * 0.88);
      expect(stage.height).toBeGreaterThan(280);
      const nameFont = await page.locator('.graph-agent-copy strong').first().evaluate(el => ({
        css: parseFloat(getComputedStyle(el).fontSize),
        zoom: Number(el.closest('.graph-world').style.getPropertyValue('--graph-scale')),
      }));
      expect(nameFont.css).toBeGreaterThanOrEqual(20);
      expect(nameFont.zoom).toBeGreaterThan(0);
      await camera.getByRole('button', { name: '全图定位' }).press('Enter');
      await expect.poll(() => page.locator('.graph-stage').evaluate(el => {
        const stage = el.getBoundingClientRect();
        return [...el.querySelectorAll('article[data-graph-node-type]')].filter(node => {
          const r = node.getBoundingClientRect();
          return r.left < stage.left - 1 || r.top < stage.top - 1 || r.right > stage.right + 1 || r.bottom > stage.bottom + 1;
        }).map(node => ({id:node.dataset.graphNodeId,stage:stage.toJSON(),node:node.getBoundingClientRect().toJSON(),
          client: [el.clientWidth,el.clientHeight],scroll:[el.scrollLeft,el.scrollTop],zoom:el.querySelector('.graph-world').style.transform}));
      })).toEqual([]);
      await list.press('Enter');
      for (const selector of ['.overview-command-header', '.overview-view:not([hidden])', '.overview-command-support']) {
        await centered(page, selector);
      }
      const arrowDeltas = await page.locator('.workspace-card-main').evaluateAll(nodes => nodes.map(el =>
        Math.abs(el.querySelector('.workspace-card-open-label').getBoundingClientRect().top - el.getBoundingClientRect().top)));
      expect(arrowDeltas.length).toBeGreaterThan(0);
      expect(Math.max(...arrowDeltas)).toBeLessThanOrEqual(2);
      await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
      const graphSpacing = await page.locator('.overview-command-deck').evaluate(el => {
        const box = selector => el.querySelector(selector).getBoundingClientRect();
        return [box('.overview-view:not([hidden])').top - box('.overview-command-header').bottom,
          box('.overview-command-support').top - box('.overview-view:not([hidden])').bottom];
      });
      expect(graphSpacing[0]).toBeGreaterThanOrEqual(8);
      expect(graphSpacing[1]).toBeGreaterThanOrEqual(8);
      const projectTab = nav.getByRole('button', { name: '项目总览', exact: true });
      await projectTab.press('Enter');
      for (const selector of ['.overview-command-header', '.overview-view:not([hidden])', '.overview-command-support']) {
        await centered(page, selector, 88 * 16);
      }
      const aligned = await page.locator('.overview-project-list').evaluate(el => {
        const x = el.getBoundingClientRect().left;
        return ['.overview-card-heading', '.overview-project-scroll'].map(sel => el.querySelector(sel).getBoundingClientRect().left - x);
      });
      expect(aligned[0]).toBeGreaterThanOrEqual(16);
      expect(aligned[0]).toBe(aligned[1]);
      await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    }
    const world = page.locator('.graph-world');
    for (const count of [0, 1, 12]) {
      const before = await world.evaluate(el => el.style.transform);
      const toggle = page.getByRole('button', { name: '高亮 合成关系 ' + count + ' 的关系' });
      await toggle.focus();
      if (count === 0) expect(await world.locator('.is-relation-selected').count()).toBe(0);
      await toggle.press('Enter');
      expect(await toggle.getAttribute('aria-pressed')).toBe('true');
      expect(await world.locator('.graph-node.is-relation-selected').count()).toBe(1);
      expect(await world.locator('.graph-business-node.is-relation-linked').count()).toBe(count);
      expect(await world.locator('.graph-edge-group.is-relation-linked').count()).toBe(count === 1 ? 2 : count ? count + 2 : 1);
      if (count === 1) expect(await world.locator('.graph-root-node.is-relation-linked').count()).toBe(0);
      expect(await world.locator('.graph-node.is-relation-muted').count()).toBeGreaterThan(0);
      expect(await world.evaluate(el => el.style.transform)).toBe(before);
    }
    await page.keyboard.press('Escape');
    expect(await world.locator('.is-relation-selected').count()).toBe(0);
    await camera.getByRole('button', { name: '恢复 100% 缩放' }).press('Enter');
    const currentZoom = () => camera.locator('.graph-zoom-value').textContent();
    expect(await currentZoom()).toBe('100%');
    await camera.getByRole('button', { name: '放大画布' }).press('Enter');
    expect(await currentZoom()).not.toBe('100%');
    for (const label of ['卡片列表', '项目总览', '关系画布']) {
      const target = label === '卡片列表' ? list : nav.getByRole('button', { name: label, exact: true });
      if (label === '卡片列表') {
        await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
      }
      await target.press('Enter');
      expect(await target.getAttribute(label === '卡片列表' ? 'aria-pressed' : 'aria-current'))
        .toBe(label === '卡片列表' ? 'true' : 'page');
      expect(await target.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await camera.isVisible()).toBe(label === '关系画布');
    }

    const cardTitle = '合成关系 1 卡片 0';
    const locate = page.getByRole('complementary', { name: '关系与卡片速览' })
      .getByRole('button', { name: `定位卡片：${cardTitle}`, exact: true });
    const graphCard = page.getByRole('button', { name: cardTitle, exact: true });
    await locate.press('Enter');
    await expect.poll(() => graphCard.evaluate(el => document.activeElement === el)).toBe(true);
    const cardPreview = page.getByRole('dialog', { name: `${cardTitle}详情`, exact: true });
    expect(await cardPreview.count()).toBe(0);
    await page.keyboard.press('Enter');
    const detail = page.getByRole('complementary', { name: '业务卡片详情' });
    const detailTitle = detail.getByRole('heading', { name: cardTitle, exact: true });
    await expect.poll(() => detailTitle.evaluate(el => document.activeElement === el)).toBe(true);
    await detail.getByText('资料说明', { exact: true }).press('Enter');
    expect(await detail.locator('.detail-description').textContent()).toBe('合成资料说明无需放入按钮名称。'.repeat(90));
    await detail.getByRole('button', { name: '关闭详情', exact: true }).press('Enter');
    await expect.poll(() => graphCard.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await cardPreview.count()).toBe(0);
    await graphCard.hover();
    await cardPreview.waitFor();
    await page.keyboard.press('Escape');
    await cardPreview.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
    const listCard = page.locator('.overview-card-list').getByRole('button', { name: cardTitle, exact: true });
    await listCard.waitFor();
    expect(await listCard.evaluate(el => {
      const text = el.getAttribute('aria-describedby').split(' ').map(id => document.getElementById(id).textContent).join(' ');
      return text.includes('合成关系 1') && !text.includes('合成资料说明');
    })).toBe(true);
    const cardList = page.locator('.overview-card-list');
    const cardSearch = cardList.getByRole('searchbox', { name: '查找卡片' });
    const cardCount = await cardList.getByRole('status').elementHandle();
    const clearCardSearch = cardList.getByRole('button', { name: '清除搜索', exact: true });
    await page.setViewportSize({ width: 720, height: 690 });
    await cardSearch.fill(cardTitle);
    expect(await cardCount.textContent()).toMatch(/^匹配 1 张，共 \d+ 张$/);
    const inputBounds = await cardSearch.boundingBox();
    const clearBounds = await clearCardSearch.boundingBox();
    expect(inputBounds.x + inputBounds.width).toBeLessThan(clearBounds.x);
    expect(Math.abs(inputBounds.y + inputBounds.height - clearBounds.y - clearBounds.height)).toBeLessThan(2);
    await clearCardSearch.press('Enter');
    expect(await cardSearch.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await cardCount.textContent()).toMatch(/^\d+ 张$/);
    await cardSearch.fill('合成不存在的卡片');
    expect(await cardCount.textContent()).toMatch(/^匹配 0 张/);
    await cardList.getByText('没有匹配的卡片', { exact: true }).waitFor();
    await clearCardSearch.press('Enter');
    expect(await cardSearch.inputValue()).toBe('');
    await cardSearch.fill('合成卡片');
    await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
    for (const count of [0, 1, 12]) {
      await page.setViewportSize({ width: count === 1 ? 900 : 2560, height: 768 });
      const zoomAfterSwitch = await currentZoom();
      const agent = page.getByRole('button', { name: '查看 合成关系 ' + count + ' 概况', exact: true });
      await page.keyboard.press('Tab');
      await agent.focus();
      const popup = page.getByRole('dialog', { name: '合成关系 ' + count + '详情', exact: true });
      await popup.waitFor();
      const action = popup.getByRole('button', { name: '查看负责卡片' });
      if (count === 0) {
        expect(await action.count()).toBe(0);
        await page.keyboard.press('Escape');
        continue;
      }
      expect(await action.count()).toBe(1);
      await agent.press('ArrowRight');
      expect(await action.evaluate(el => document.activeElement === el)).toBe(true);
      await page.keyboard.press('Escape');
      expect(await agent.evaluate(el => document.activeElement === el)).toBe(true);
      // After Escape the original refocus preserves tab position; refocus from another element to reopen.
      await nav.getByRole('button', { name: '关系画布', exact: true }).focus();
      await agent.focus();
      await popup.waitFor();
      await agent.press('ArrowRight');
      await action.press('Enter');
      const heading = page.getByRole('heading', { name: '合成关系 ' + count + '负责的业务卡' });
      await heading.waitFor();
      expect(await heading.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await page.locator('.overview-card-list').getByRole('status').textContent()).toBe(count + ' 张');
      expect(await page.locator('.overview-card-list .workspace-business-card').count()).toBe(count);
      const card = page.locator('.overview-card-list .workspace-business-card button').first();
      await card.press('Enter');
      const closeCard = page.getByRole('button', { name: '关闭详情', exact: true });
      if (count === 1) {
        await closeCard.press('Enter');
        await expect.poll(() => card.evaluate(el => document.activeElement === el)).toBe(true);
      } else {
        await closeCard.waitFor();
      }
      await page.getByRole('button', { name: '清除负责人筛选' }).press('Enter');
      expect(await page.getByRole('searchbox', { name: '查找卡片' }).inputValue()).toBe('合成卡片');
      // Clearing the filter must not erase the actual Inspector origin.
      const goBack = page.getByRole('button', { name: '返回关系画布', exact: true });
      expect(await goBack.isVisible()).toBe(true);
      const inset = await page.locator('.overview-card-list').evaluate(el =>
        el.querySelector('.overview-card-origin').getBoundingClientRect().x - el.getBoundingClientRect().x);
      expect(inset).toBeGreaterThanOrEqual(16);
      await goBack.press('Enter');
      await popup.waitFor();
      expect(await closeCard.count()).toBe(0);
      expect(await agent.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await currentZoom()).toBe(zoomAfterSwitch);
    }
    expect(await page.locator('.overview-command-support details.daily-report').getAttribute('open')).toBeNull();
    await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
    const projects = page.locator('.overview-project-list');
    const projectSearch = projects.getByRole('searchbox', { name: '查找项目' });
    const projectCount = await projects.getByRole('status').elementHandle();
    const clearProjectSearch = projects.getByRole('button', { name: '清除搜索', exact: true });
    await projectSearch.fill('内存项目 0');
    expect(await projectCount.textContent()).toBe('匹配 1 个项目 · 8 张卡片');
    await clearProjectSearch.press('Enter');
    expect(await projectSearch.evaluate(el => document.activeElement === el)).toBe(true);
    await page.getByRole('button', { name: /^编辑项目记录/ }).first().press('Enter');
    await projectSearch.fill('合成不存在的项目');
    expect(await projectCount.textContent()).toBe('匹配 0 个项目 · 0 张卡片');
    await projects.getByText('没有匹配的项目或卡片', { exact: true }).waitFor();
    await projects.getByRole('button', { name: '取消编辑', exact: true }).press('Enter');
    await expect.poll(() => projectSearch.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await page.evaluate(() => window.projectProgressWrites)).toEqual([]);
    await clearProjectSearch.press('Enter');
    await page.getByRole('button', { name: /^编辑项目记录/ }).first().press('Enter');
    const editor = page.getByRole('region', { name: '编辑项目进展' });
    const state = editor.getByLabel('当前业务状态');
    const checkDate = editor.getByLabel('检查日');
    const progressDate = editor.getByLabel('最近业务进展日期');
    const progressNote = editor.getByLabel('进展说明（可选）');
    await checkDate.fill('2026-11-23');
    await progressDate.fill('2026-11-22');
    await progressNote.fill('仅用于取消回归的进展说明');
    await state.selectOption('waiting_input');
    const statusReason = editor.getByLabel('状态原因（可选）');
    await statusReason.fill('仅用于取消回归的等待原因');
    const toList = page.getByRole('button', { name: '卡片列表', exact: true });
    await expect.poll(() => toList.getAttribute('aria-disabled')).toBe('true');
    await toList.press('Enter');
    expect(await editor.isVisible()).toBe(true);
    expect(await state.inputValue()).toBe('waiting_input');
    const primaryNav = page.getByRole('navigation', { name: '工作台主导航' });
    const agentSettingsNav = primaryNav.getByRole('button', { name: 'Agent 设置', exact: true });
    await agentSettingsNav.press('Enter');
    expect(await agentSettingsNav.getAttribute('aria-current')).toBeNull();
    expect(await editor.isVisible()).toBe(true);

    const cancelProject = editor.getByRole('button', { name: '取消编辑', exact: true });
    await cancelProject.press('Enter');
    const discardProject = page.getByRole('group', { name: '放弃未保存的项目进展' });
    const keepProject = discardProject.getByRole('button', { name: '继续编辑', exact: true });
    await keepProject.waitFor();
    await expect.poll(() => keepProject.evaluate(el => document.activeElement === el)).toBe(true);
    await keepProject.press('Enter');
    await expect.poll(() => checkDate.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await checkDate.inputValue()).toBe('2026-11-23');
    expect(await progressDate.inputValue()).toBe('2026-11-22');
    expect(await progressNote.inputValue()).toBe('仅用于取消回归的进展说明');
    expect(await state.inputValue()).toBe('waiting_input');
    expect(await statusReason.inputValue()).toBe('仅用于取消回归的等待原因');

    await statusReason.press('Escape');
    await expect.poll(() => keepProject.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await editor.getByRole('button', { name: '保存记录', exact: true }).isDisabled()).toBe(true);
    await keepProject.press('Escape');
    await expect.poll(() => checkDate.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await checkDate.inputValue()).toBe('2026-11-23');
    expect(await progressDate.inputValue()).toBe('2026-11-22');
    expect(await progressNote.inputValue()).toBe('仅用于取消回归的进展说明');
    expect(await state.inputValue()).toBe('waiting_input');
    expect(await statusReason.inputValue()).toBe('仅用于取消回归的等待原因');

    const projectEdit = page.getByRole('button', { name: /^编辑项目记录/ }).first();
    await cancelProject.press('Enter');
    await discardProject.getByRole('button', { name: '放弃未保存进展', exact: true }).press('Enter');
    await expect.poll(() => projectEdit.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await page.evaluate(() => window.projectProgressWrites)).toEqual([]);
    await toList.press('Enter');
    expect(await toList.getAttribute('aria-pressed')).toBe('true');

    await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
    await page.getByRole('button', { name: /^编辑项目记录/ }).first().press('Enter');
    const filteredEditor = page.getByRole('region', { name: '编辑项目进展' });
    await filteredEditor.getByLabel('检查日').fill('2026-11-21');
    await projectSearch.fill('取消后原项目按钮已移走');
    await filteredEditor.getByRole('button', { name: '取消编辑', exact: true }).press('Enter');
    const filteredDiscard = page.getByRole('group', { name: '放弃未保存的项目进展' });
    await filteredDiscard.getByRole('button', { name: '放弃未保存进展', exact: true }).press('Enter');
    await expect.poll(() => projectSearch.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await projectSearch.inputValue()).toBe('取消后原项目按钮已移走');
    expect(await page.evaluate(() => window.projectProgressWrites)).toEqual([]);
    await clearProjectSearch.press('Enter');
    expect(await projectSearch.evaluate(el => document.activeElement === el)).toBe(true);
    await page.setViewportSize({ width: 900, height: 600 });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: 'Agent 设置' }).press('Enter');
    const memberFilters = page.getByRole('group', { name: '成员筛选' });
    const memberSearch = memberFilters.getByRole('searchbox', { name: '查找成员' });
    await memberSearch.fill('不存在的合成成员');
    await expect.poll(() => memberFilters.getByRole('status').textContent()).toBe('匹配 0 位成员');
    await page.getByText('没有匹配的成员。可调整关键词或清除筛选。', { exact: true }).waitFor();
    await memberFilters.getByRole('button', { name: '清除筛选' }).press('Enter');
    await expect.poll(() => memberSearch.evaluate(el => document.activeElement === el)).toBe(true);
    await memberSearch.fill('资料整理员');
    const editAgent = page.getByRole('button', { name: '继续配置成员：资料整理员' });
    await editAgent.press('Enter');
    const formActions = page.locator('.agent-desktop-draft-actions');
    const editorPage = page.locator('.agent-settings-page');
    await formActions.waitFor();
    await editorPage.evaluate(el => { el.scrollTop = 0; });
    const top = await formActions.evaluate(el => el.getBoundingClientRect().top);
    const offset = await editorPage.evaluate(el => { el.scrollTop = 300; return el.scrollTop; });
    expect(offset).toBeGreaterThan(0);
    expect(await formActions.evaluate(el => getComputedStyle(el).position)).toBe('static');
    expect(Math.abs(top - await formActions.evaluate(el => el.getBoundingClientRect().top) - offset)).toBeLessThan(2);
    await formActions.getByRole('button', { name: '取消', exact: true }).press('Enter');
    await expect.poll(() => editAgent.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await memberSearch.inputValue()).toBe('资料整理员');
    await editAgent.press('Enter');
    const name = page.getByRole('textbox', { name: '名称', exact: true });
    await name.fill('仅用于合成测试的成员草稿');
    await name.press('Escape');
    const discard = page.getByRole('group', { name: '放弃成员草稿' });
    const keepEditing = discard.getByRole('button', { name: '继续编辑' });
    await expect.poll(() => keepEditing.evaluate(el => document.activeElement === el)).toBe(true);
    await keepEditing.press('Enter');
    expect(await name.inputValue()).toBe('仅用于合成测试的成员草稿');
    await formActions.getByRole('button', { name: '取消', exact: true }).press('Enter');
    await discard.getByRole('button', { name: '放弃未保存修改' }).press('Enter');
    await expect.poll(() => editAgent.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await page.getByRole('button', { name: '返回关系画布', exact: true }).count()).toBe(0);
    await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
    for (const width of [900, 1366, 2560]) {
      await page.setViewportSize({ width, height: 600 });
      await camera.getByRole('button', { name: '全图定位' }).press('Enter');
      const node = page.getByRole('button', { name: '查看 项目管理 Agent 概况', exact: true });
      const world = page.locator('.graph-world');
      const selected = page.getByRole('button', { name: '高亮 项目管理 Agent 的关系' });
      await selected.press('Enter');
      const transform = await world.evaluate(el => el.style.transform);
      await node.press('Enter');
      const inspector = page.getByRole('dialog', { name: '项目管理 Agent详情', exact: true });
      await inspector.waitFor();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '项目管理 Agent详情');
      expect(await world.isVisible()).toBe(true);
      expect(await world.evaluate(el => el.style.transform)).toBe(transform);
      await page.keyboard.press('Escape');
      expect(await inspector.count()).toBe(0);
      expect(await node.evaluate(el => document.activeElement === el)).toBe(true);
      // Reapply the explicitly selected relation; Escape intentionally clears it.
      await selected.press('Enter');
      await node.press('Enter');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '项目管理 Agent详情');
      const edit = inspector.getByRole('button', { name: '编辑 项目管理 Agent', exact: true });
      await edit.press('Enter');
      const form = page.locator('.agent-management-editor');
      const back = form.getByRole('button', { name: '返回关系画布', exact: true });
      await back.waitFor();
      expect(await world.isVisible()).toBe(false);
      const visible = await back.evaluate(e => {
        const r = e.getBoundingClientRect(), pane = e.closest('.agent-settings-page').getBoundingClientRect();
        return r.top >= Math.max(0, pane.top) && r.bottom <= Math.min(innerHeight, pane.bottom);
      });
      expect(visible).toBe(true);
      expect(await back.evaluate(el => getComputedStyle(el.closest('.agent-canvas-return')).position)).toBe('static');
      if (width === 900) {
        const name = form.getByRole('textbox', { name: '名称' });
        await name.fill('合成未保存名');
        await expect.poll(() => back.getAttribute('aria-disabled')).toBe('true');
        await back.press('Enter');
        expect(await name.inputValue()).toBe('合成未保存名');
        await form.getByRole('button', { name: '取消', exact: true }).press('Enter');
        await form.getByRole('button', { name: '放弃未保存修改', exact: true }).press('Enter');
        await page.getByRole('button', { name: '返回关系画布', exact: true }).press('Enter');
      } else if (width === 1366) {
        await back.click();
      } else {
        await back.press('Enter');
      }
      await expect.poll(() => node.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await world.evaluate(el => el.style.transform)).toBe(transform);
      expect(await selected.getAttribute('aria-pressed')).toBe('true');
      await selected.press('Escape');
    }
  } finally { await browser.close(); }
}, 30000);

it('keeps card deletion in a secondary menu, preserves pending focus and keeps cancellation non-mutating', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const adapter = createFixtureAdapter();
    window.deleteWrites = [];
    adapter.getUpdateState = async () => ({ operationStatus: 'idle', channel: 'stable', currentVersion: '0.1.1' });
    if (window.allowFixtureDelete) adapter.deleteCard = async id => {
      window.deleteWrites.push(id);
      return new Promise((_, reject) => {
        window.rejectFixtureDelete = () => reject(new Error('Synthetic delete response lost'));
      });
    };
    else delete adapter.deleteCard;
    createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
  `, resolveDir: fileURLToPath(client), loader: 'jsx' }, bundle: true, platform: 'browser', format: 'iife',
    loader: { '.css': 'empty' }, write: false, define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    for (const { width, allowed } of [{ width: 900, allowed: true }, { width: 1366, allowed: true },
      { width: 2560, allowed: true }, { width: 2560, allowed: false }]) {
      const page = await browser.newPage({ viewport: { width, height: 620 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(4500);
      await page.route('**/*', route => route.abort());
      await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
      await page.evaluate(allowed => { window.allowFixtureDelete = allowed; }, allowed);
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: bundle });
      await page.getByRole('button', { name: '卡片列表', exact: true }).click();
      await page.locator('.workspace-card-main').first().click();
      const detail = page.getByRole('complementary', { name: '业务卡片详情' });
      const deleteButton = detail.getByRole('button', { name: '删除卡片', exact: true });
      await detail.waitFor();
      if (allowed) {
        expect(await deleteButton.count()).toBe(0);
        await detail.getByText('更多操作', { exact: true }).press('Enter');
        await deleteButton.waitFor();
        expect(await deleteButton.evaluate(el => Boolean(el.closest('details.card-danger-fold')))).toBe(true);
        await deleteButton.press('Enter');
        const prompt = page.getByRole('dialog', { name: '删除业务卡片？' });
        const cancel = prompt.getByRole('button', { name: '取消', exact: true });
        expect(await cancel.evaluate(el => el === document.activeElement)).toBe(true);
        expect(await prompt.textContent()).toContain('已保存的任务和快照可在待办查看');
        await cancel.press('Enter');
        expect(await prompt.count()).toBe(0);
        expect(await deleteButton.evaluate(el => el === document.activeElement)).toBe(true);
        await deleteButton.press('Enter');
        await page.keyboard.press('Escape');
        expect(await prompt.count()).toBe(0);
        expect(await detail.isVisible()).toBe(true);
      } else {
        expect(await deleteButton.count()).toBe(0);
        expect(await detail.getByText('更多操作', { exact: true }).count()).toBe(0);
      }
      expect(await page.evaluate(() => window.deleteWrites)).toEqual([]);
      if (allowed && width === 900) {
        await deleteButton.press('Enter');
        const prompt = page.getByRole('dialog', { name: '删除业务卡片？' });
        const confirm = prompt.getByRole('button', { name: '确认删除卡片', exact: true });
        const cancel = prompt.getByRole('button', { name: '取消', exact: true });
        await confirm.press('Enter');
        await prompt.getByRole('status').filter({ hasText: '正在删除卡片' }).waitFor();
        expect(await cancel.evaluate(button => button === document.activeElement)).toBe(true);
        expect(await cancel.getAttribute('aria-disabled')).toBe('true');
        expect(await confirm.isDisabled()).toBe(true);
        await page.keyboard.press('Enter');
        await page.keyboard.press('Escape');
        expect(await prompt.isVisible()).toBe(true);
        expect(await page.evaluate(() => window.deleteWrites.length)).toBe(1);
        await page.evaluate(() => window.rejectFixtureDelete());
        await prompt.getByRole('alert').filter({ hasText: '未确认卡片已删除' }).waitFor();
        expect(await cancel.isEnabled()).toBe(true);
        expect(await cancel.evaluate(button => button === document.activeElement)).toBe(true);
        await page.keyboard.press('Enter');
        expect(await prompt.count()).toBe(0);
        expect(await deleteButton.evaluate(button => button === document.activeElement)).toBe(true);
        expect(await detail.isVisible()).toBe(true);
      }
      await detail.getByRole('button', { name: '关闭详情', exact: true }).click();
      const nav = page.getByRole('navigation', { name: '工作台主导航' });
      for (const [label, selector] of [[/任务/, '.todo-page'], [/Agent 设置/, '.agent-settings-page'], [/工作台设置/, '.desktop-settings']]) {
        await nav.getByRole('button', { name: label }).click();
        await centered(page, selector);
      }
      const settingsNav = page.getByRole('navigation', { name: '工作台设置页面' });
      for (const label of [/协作档案/, /版本与更新/, /任务调度/, /任务快照/]) {
        const tab = settingsNav.getByRole('button', { name: label });
        await tab.click();
        const axis = await page.locator('.desktop-settings-panel:not([hidden])').evaluate(el => {
          const r = el.getBoundingClientRect(), n = el.closest('.desktop-settings').querySelector('.ai-workspace-sections');
          return [r.x - n.getBoundingClientRect().x, r.width - n.clientWidth, el.scrollWidth - el.clientWidth];
        });
        expect(axis).toEqual([0, 0, 0]);
      }
      await settingsNav.getByRole('button', { name: /版本与更新/ }).click();
      const releaseAxes = await page.locator('.release-center').evaluate(el => {
        const model = sel => el.querySelector(sel)?.getBoundingClientRect();
        const advanced = el.querySelector('.release-options');
        const check = model('.release-check-primary .button'), notice = model('.release-notice');
        const version = model('.release-version'), badge = model('.release-read-state');
        const openNotes = model('.release-notice-top > .button');
        return { advancedClosed: advanced.open === false,
          advancedBeforeNotes: advanced.getBoundingClientRect().bottom < notice.top,
          ordered: check && check.bottom < notice.top,
          checkWidth: check?.width,
          checkGap: check.x - version.right,
          notesGap: openNotes.x - badge.right };
      });
      expect(releaseAxes.advancedClosed && releaseAxes.advancedBeforeNotes).toBe(true);
      expect(releaseAxes.ordered).toBe(true);
      expect(releaseAxes.checkWidth).toBeLessThan(220);
      for (const gap of [releaseAxes.notesGap, releaseAxes.checkGap]) {
        expect(gap).toBeGreaterThanOrEqual(8);
        expect(gap).toBeLessThanOrEqual(20);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 30_000);
