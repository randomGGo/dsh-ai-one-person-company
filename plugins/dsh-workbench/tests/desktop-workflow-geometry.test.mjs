import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const css = ['workbench.css', 'interface.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');
const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { Workbench } from './Workbench.jsx';
  import { createFixtureAdapter } from '../preview/fixture.mjs';
  const adapter = createFixtureAdapter();
  const create = adapter.createHandoff;
  const saveCard = adapter.saveCard;
  const saveMetric = adapter.saveMetric;
  window.cardSaveCalls = [];
  window.metricSaveCalls = [];
  window.agentEdits = [];
  const updateAgent = adapter.updateAgent;
  adapter.updateAgent = async input => {
    window.agentEdits.push(input);
    return updateAgent(input);
  };
  adapter.saveCard = async input => {
    window.cardSaveCalls.push(input);
    if (window.changeCardBeforeSave) {
      window.changeCardBeforeSave = false;
      const current = await adapter.getCard(input.id);
      await saveCard({
        id: current.id, title: current.title, projectName: current.projectName, groupName: current.groupName,
        responsibleAgentId: current.responsibleAgentId, description: '另一个窗口更新的合成说明',
      });
    }
    const saved = await saveCard(input);
    if (window.holdNextCardReply) {
      window.holdNextCardReply = false;
      await new Promise(resolve => { window.releaseCardReply = resolve; });
    }
    return saved;
  };
  adapter.saveMetric = async input => {
    window.metricSaveCalls.push(input);
    if (window.holdNextMetricWrite) {
      window.holdNextMetricWrite = false;
      await new Promise(resolve => { window.releaseMetricWrite = resolve; });
    }
    const saved = await saveMetric(input);
    window.finishedMetricWrites = (window.finishedMetricWrites ?? 0) + 1;
    return saved;
  };
  window.savedCard = id => adapter.getCard(id);
  window.savedFixtureHandoffs = [];
  window.startedFixtureHandoffs = 0;
  window.handoffRequestIds = [];
  window.handoffReadIds = [];
  const checkReceipt = adapter.getHandoffCreateReceipt;
  adapter.getHandoffCreateReceipt = (input) => {
    window.handoffReadIds.push(input.requestId);
    return checkReceipt(input);
  };
  adapter.executeHandoff = async () => { window.startedFixtureHandoffs++; throw new Error('Unexpected execution'); };
  adapter.createHandoff = async (input) => {
    window.handoffRequestIds.push(input.requestId);
    if (window.delayHandoffWrite) {
      window.delayHandoffWrite = false;
      await new Promise(resolve => { window.releaseHandoffWrite = resolve; });
    }
    const result = await create(input);
    window.savedFixtureHandoffs.push({ cardId: input.cardId, goal: input.goal });
    if (window.loseHandoffReceipt) {
      window.loseHandoffReceipt = false;
      throw new Error('合成保存回执丢失');
    }
    return result;
  };
  const read = adapter.getWorkspace;
  window.countSavedGoal = async (goal) => (await read()).handoffs.filter(handoff => handoff.goal === goal).length;
  adapter.getWorkspace = async () => {
    const w = await read();
    const source = w.handoffs.find(h => h.execution?.status === 'failed') ?? w.handoffs[0];
    const tasks = Array.from({length: window.fixtureCount}, (_, i) => ({
      ...source, id: 'fake-task-' + i, requestId: 'fake-request-' + i,
      execution: {...source.execution, status: i === 68 ? 'starting' : i === 69 ? 'running' : 'failed', diagnostic: { code: 'RATE_LIMIT' }},
      goal: i === 12 ? '合成任务 12：放大文字时仍可读取故障任务的完整标题和下一步' :
        '合成任务 ' + i + '：' + ('长标题：记录及界面换行测试。'.repeat(24)),
    }));
    return {...w, handoffs: tasks, reviewRequests: window.fixtureCount === 70 ? [{
      id: 'fake-owner-review', handoffId: tasks[0].id, status: 'pending_user', risk: 'important',
      resultSummary: '合成负责人确认', escalationReason: '合成证据待核对', createdAt: tasks[0].createdAt,
    }] : []};
  };
  createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
`;

function rect(locator) {
  return locator.evaluate(el => {
    const box = el.getBoundingClientRect();
    let top = 0, bottom = window.innerHeight, left = 0, right = window.innerWidth;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), b = parent.getBoundingClientRect();
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) {
        top = Math.max(top, b.top);
        bottom = Math.min(bottom, b.bottom);
      }
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowX)) {
        left = Math.max(left, b.left);
        right = Math.min(right, b.right);
      }
    }
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { x: box.x, y: box.y, width: box.width, height: box.height, visible: box.width > 0 && box.height > 0 &&
      box.top >= top - 1 && box.bottom <= bottom + 1 && box.left >= left - 1 && box.right <= right + 1 && el.contains(hit) };
  });
}

function contrast(first, second) {
  function luminance(color) {
    const [red, green, blue] = color.match(/\d+/g).slice(0, 3).map(channel => {
      const value = Number(channel) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }
  const [lighter, darker] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

it('bounds one, two and many Todo cards; a short window exposes decisions and returns from long detail by keyboard', async () => {
  const bundle = (await build({
    stdin: { contents: fixture, resolveDir: fileURLToPath(client), loader: 'jsx' },
    bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  const faults = [];
  try {
    for (const count of [1, 2, 70]) {
      const page = await browser.newPage({ viewport: { width: 2048, height: 768 }, serviceWorkers: 'block' });
      try {
        page.setDefaultTimeout(4500);
        page.on('pageerror', e => faults.push(e.message));
        await page.route('**/*', route => { faults.push(route.request().url()); return route.abort(); });
        await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
        await page.evaluate(n => { window.fixtureCount = n; }, count);
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: bundle });
        const nav = page.getByRole('navigation', { name: '工作台主导航' });
        const todo = nav.getByRole('button', { name: /^任务/ });
        const overview = nav.getByRole('button', { name: '关系画布', exact: true });
        const row = page.locator('#todo-task-results .workspace-task-row').first();
        const primary = page.getByRole('button', { name: '新建交办', exact: true });
        await expect.poll(() => todo.isEnabled()).toBe(true);
        await page.getByRole('heading', { name: '业务总览', exact: true }).waitFor();
        expect(await page.getByRole('region', { name: '新建交办' }).count()).toBe(0);
        expect(await page.getByRole('button', { name: '新建业务卡片', exact: true }).count()).toBe(1);
        await todo.press('Enter');
        expect(await page.getByRole('button', { name: '新建业务卡片', exact: true }).count()).toBe(0);
        expect(await todo.getAttribute('aria-current')).toBe('page');
        await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /^失败/ }).click();
        await row.waitFor();
        expect(await page.locator('.todo-task-deck > .detail-panel, .todo-task-deck > .todo-task-empty-pane').count()).toBe(0);
        for (const width of [2048, 2560, 3840]) {
          await page.setViewportSize({ width, height: 768 });
          const filters = page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button');
          expect(await filters.count()).toBe(5);
          for (const filter of await filters.all()) expect((await rect(filter)).width).toBeLessThan(170);
          const tasks = page.locator('#todo-task-results .workspace-task-row');
          const [r, act, group] = await Promise.all([
            rect(row), rect(row.getByRole('button').first()), rect(row.locator('xpath=ancestor::*[contains(@class, "todo-group")][1]')),
          ]);
          expect((await rect(page.locator('.todo-page'))).width).toBeLessThanOrEqual(1216);
          expect(r.x).toBeCloseTo(group.x, 0);
          expect(r.width).toBeCloseTo(group.width, 0);
          const actionInset = r.x + r.width - act.x - act.width;
          expect(actionInset).toBeGreaterThanOrEqual(0);
          expect(actionInset).toBeLessThanOrEqual(16);
          expect(Math.abs(act.y - r.y)).toBeLessThanOrEqual(14);
          if (count > 1) {
            const second = await rect(tasks.nth(1));
            expect(second.x).toBeCloseTo(r.x, 0);
            expect(second.width).toBeCloseTo(r.width, 0);
            expect(second.y).toBeGreaterThanOrEqual(r.y + r.height);
          }
        }
        if (count !== 70) continue;
        const active = page.getByRole('button', { name: '正在执行，2 条任务', exact: true });
        await active.press('Enter');
        expect(await active.getAttribute('aria-pressed')).toBe('true');
        expect(await active.evaluate(el => document.activeElement === el)).toBe(true);
        const results = page.getByRole('region', { name: '任务筛选结果' });
        expect(await results.getByRole('article').count()).toBe(2);
        expect(await results.locator('.workspace-task-status').allTextContents()).toEqual(
          expect.arrayContaining(['正在启动', '正在执行']),
        );
        const decision = page.getByRole('button', { name: /^查看任务并决定：/ });
        for (const [width, height, zoom] of [[900, 500, 1], [1100, 550, 1.25]]) {
          await page.setViewportSize({ width, height });
          await page.evaluate(z => { document.documentElement.style.zoom = z; }, zoom);
          expect((await rect(decision)).visible).toBe(true);
          expect((await rect(primary)).visible).toBe(true);
        }
        await primary.press('Enter');
        const goal = page.getByRole('textbox', { name: '交办目标' });
        await expect.poll(() => goal.evaluate(e => document.activeElement === e)).toBe(true);
        await goal.fill('合成目标，返回后仍在');
        await page.getByText(/收起表单会保留草稿/).waitFor();
        const createOwnerCard = page.getByRole('button', { name: '新建归属卡片', exact: true });
        await createOwnerCard.press('Enter');
        const title = page.getByRole('textbox', { name: '卡片标题' });
        await expect.poll(() => title.evaluate(e => document.activeElement === e)).toBe(true);
        await page.getByRole('button', { name: '取消编辑', exact: true }).press('Enter');
        await expect.poll(() => createOwnerCard.evaluate(e => document.activeElement === e)).toBe(true);
        expect(await goal.inputValue()).toBe('合成目标，返回后仍在');
        await goal.fill('');
        await overview.press('Enter');
        await todo.press('Enter');
        expect(await goal.isVisible()).toBe(false);
        await page.setViewportSize({ width: 1366, height: 768 });
        await page.evaluate(() => { document.documentElement.style.zoom = 1; });
        const filter = page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /^失败/ });
        await filter.press('Enter');
        const origin = page.locator('#todo-task-results .workspace-task-row').last().getByRole('button').first();
        await origin.focus();
        const accessibility = await page.context().newCDPSession(page);
        try {
          const focus = await accessibility.send('Runtime.evaluate', { expression: 'document.activeElement' });
          const tree = await accessibility.send('Accessibility.getPartialAXTree', { objectId: focus.result.objectId, fetchRelatives: false });
          expect(tree.nodes[0].role.value).toBe('button');
          expect(tree.nodes[0].description.value).toContain('执行失败');
          expect(tree.nodes[0].description.value).toContain('模型请求（触发频率限制）');
          expect(tree.nodes[0].description.value).toContain('接下来由 你 处理');
        } finally {
          await accessibility.detach();
        }
        const start = await rect(origin);
        await origin.press('Enter');
        await page.getByRole('region', { name: '当前任务进展' }).waitFor();
        const back = page.getByRole('button', { name: '返回待办', exact: true });
        await expect.poll(async () => (await rect(back)).visible).toBe(true);
        const queue = page.locator('.todo-task-deck > .todo-page');
        const detail = page.locator('.todo-task-deck > .detail-panel');
        expect(await back.count()).toBe(1);
        await expect.poll(() => detail.evaluate(el => el.scrollTop === 0 && document.activeElement === el.querySelector('.todo-task-heading'))).toBe(true);
        await detail.getByRole('button', { name: '查看故障记录', exact: true }).press('Enter');
        await detail.getByRole('region', { name: '执行问题摘要' }).and(page.locator(':focus')).waitFor();
        const deepScroll = await detail.evaluate(el => {
          el.scrollTop = el.scrollHeight;
          return { position: el.scrollTop, max: el.scrollHeight - el.clientHeight };
        });
        expect(deepScroll.position).toBeGreaterThan(0);
        expect(Math.abs(deepScroll.position - deepScroll.max)).toBeLessThanOrEqual(1);
        expect((await rect(back)).visible).toBe(true);
        const panes = await page.locator('.todo-task-deck').evaluate(el => {
          const queue = el.querySelector('.todo-page');
          const detail = el.querySelector('.detail-panel');
          return { left: queue.getBoundingClientRect().right, right: detail.getBoundingClientRect().left,
            queueScroll: getComputedStyle(queue).overflowY, detailScroll: getComputedStyle(detail).overflowY,
            separate: queue.scrollHeight > queue.clientHeight && detail.scrollHeight > detail.clientHeight };
        });
        expect(panes.left).toBeLessThan(panes.right);
        expect(panes.queueScroll).toBe('auto');
        expect(panes.detailScroll).toBe('auto');
        expect(await detail.locator('.todo-task-heading').textContent()).toMatch(/长标题/);
        expect(panes.separate).toBe(true);
        expect(await origin.locator('..').getAttribute('aria-current')).toBe('true');
        const selectedRow = origin.locator('..');
        for (const [control, surface] of [[todo, '.workbench'], [filter, '.todo-page'], [selectedRow, '.todo-page']]) {
          const paint = await control.evaluate((element, selector) => {
            const css = getComputedStyle(element);
            return { border: css.borderBottomColor, fill: css.backgroundColor, outside: getComputedStyle(element.closest(selector)).backgroundColor };
          }, surface);
          expect(contrast(paint.border, paint.fill)).toBeGreaterThanOrEqual(3);
          expect(contrast(paint.border, paint.outside)).toBeGreaterThanOrEqual(3);
        }
        const rowText = await selectedRow.evaluate(element => {
          const background = getComputedStyle(element).backgroundColor;
          return [...element.querySelectorAll('.workspace-task-status, .workspace-task-copy > small, .workspace-task-meta > small')].map(item => {
            const style = getComputedStyle(item);
            const fill = style.backgroundColor;
            return [style.color, fill === 'rgba(0, 0, 0, 0)' ? background : fill];
          });
        });
        expect(rowText.length).toBeGreaterThan(3);
        for (const [foreground, background] of rowText) expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);

        await page.emulateMedia({ forcedColors: 'active', colorScheme: 'dark' });
        expect(await todo.evaluate(el => getComputedStyle(el).borderBlockEndWidth)).toBe('3px');
        expect(await overview.evaluate(el => getComputedStyle(el).borderBlockEndWidth)).toBe('1px');
        expect(await filter.evaluate(el => getComputedStyle(el).borderBlockEndWidth)).toBe('3px');
        expect(await selectedRow.evaluate(el => getComputedStyle(el).borderInlineStartWidth)).toBe('3px');
        await filter.focus();
        expect(await filter.evaluate(el => getComputedStyle(el).outlineWidth)).toBe('2px');
        await page.emulateMedia({ forcedColors: 'none', colorScheme: 'no-preference' });
        await detail.locator('.todo-task-heading').focus();
        const previous = page.locator('#todo-task-results .workspace-task-row').nth(-2).getByRole('button').first();
        await previous.focus();
        const scrollBefore = await queue.evaluate(el => el.scrollTop);
        await previous.press('Enter');
        await expect.poll(() => previous.locator('..').getAttribute('aria-current')).toBe('true');
        expect(await filter.getAttribute('aria-pressed')).toBe('true');
        expect(await queue.evaluate(el => el.scrollTop)).toBe(scrollBefore);
        await origin.press('Enter');
        await expect.poll(() => origin.locator('..').getAttribute('aria-current')).toBe('true');
        await back.press('Enter');
        await expect.poll(() => queue.isVisible()).toBe(true);
        await expect.poll(() => origin.evaluate(e => document.activeElement === e)).toBe(true);
        expect(await filter.getAttribute('aria-pressed')).toBe('true');
        const end = await rect(origin);
        expect(end.visible).toBe(true);
        expect(Math.abs(end.y - start.y)).toBeLessThan(24);
        await page.setViewportSize({ width: 900, height: 530 });
        await origin.focus();
        await origin.press('Enter');
        expect(await queue.isVisible()).toBe(false);
        expect(await detail.isVisible()).toBe(true);
        await detail.evaluate(el => { el.scrollTop = el.scrollHeight; });
        expect((await rect(back)).visible).toBe(true);
        await back.press('Enter');
        await expect.poll(() => queue.isVisible()).toBe(true);
        await expect.poll(() => origin.evaluate(e => document.activeElement === e)).toBe(true);
        await expect.poll(async () => (await rect(origin)).visible).toBe(true);
        await page.setViewportSize({ width: 1366, height: 768 });
        const query = page.getByRole('searchbox', { name: '搜索任务' });
        await query.fill('长标题');
        // Explicit main-page navigation dismisses the previous read-only task, not the new page's focus.
        await origin.press('Enter');
        await page.getByRole('region', { name: '当前任务进展' }).waitFor();
        const agents = nav.getByRole('button', { name: 'Agent 设置' });
        await agents.press('Enter');
        expect(await agents.evaluate(el => document.activeElement === el)).toBe(true);
        expect(await page.getByRole('complementary', { name: '业务卡片详情' }).count()).toBe(0);
        await todo.press('Enter');
        expect(await page.getByRole('complementary', { name: '业务卡片详情' }).count()).toBe(0);
        expect(await filter.getAttribute('aria-pressed')).toBe('true');
        expect(await query.inputValue()).toBe('长标题');
        await origin.press('Enter');
        await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
        await query.fill('无匹配的筛选');
        await primary.press('Enter');
        const cardSelect = page.getByRole('combobox', { name: '关联业务卡片' });
        expect(await cardSelect.inputValue()).toBe('');
        await goal.fill('合成测试：保存到明确选择的卡片');
        await cardSelect.selectOption('fixture-card-3');
        await page.getByRole('button', { name: '回到交办表单' }).press('Enter');
        expect(await cardSelect.inputValue()).toBe('fixture-card-3');
        await page.evaluate(() => {
          let next = 0;
          if (!crypto.randomUUID) Object.defineProperty(crypto, 'randomUUID', {
            value: () => `12345678-1234-4123-8123-${String(++next).padStart(12, '0')}`,
          });
        });
        await page.getByRole('button', { name: '保存交办', exact: true }).press('Enter');
        await page.getByRole('heading', { name: '合成测试：保存到明确选择的卡片' }).waitFor();
        expect(await goal.isVisible()).toBe(false);
        expect(await page.evaluate(() => window.savedFixtureHandoffs)).toEqual([
          { cardId: 'fixture-card-3', goal: '合成测试：保存到明确选择的卡片' },
        ]);
        await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
        expect(await query.inputValue()).toBe('无匹配的筛选');

        await primary.press('Enter');
        await goal.fill('用新卡片继续这条合成交办');
        await page.getByRole('button', { name: '收起交办表单', exact: true }).press('Enter');
        const resume = page.getByRole('button', { name: '继续交办草稿', exact: true });
        await expect.poll(() => resume.evaluate(e => document.activeElement === e)).toBe(true);
        expect(await goal.isVisible()).toBe(false);
        await resume.press('Enter');
        expect(await goal.inputValue()).toBe('用新卡片继续这条合成交办');
        await createOwnerCard.press('Enter');
        expect(await page.getByRole('button', { name: '收起交办表单', exact: true }).isDisabled()).toBe(true);
        await title.fill('新建的合成归属卡片');
        const editor = page.getByRole('region', { name: '卡片编辑', exact: true });
        await editor.locator('summary').filter({ hasText: /^指标编辑与记录/ }).click();
        const metricName = editor.getByRole('textbox', { name: '指标名称', exact: true });
        await metricName.fill('保留到卡片保存后');
        await page.clock.install();
        await page.evaluate(() => { window.holdNextCardReply = true; });
        await editor.getByRole('button', { name: '保存卡片', exact: true }).press('Enter');
        await expect.poll(() => page.evaluate(() => typeof window.releaseCardReply)).toBe('function');
        await page.clock.fastForward(15_100);
        const checkCard = editor.getByRole('button', { name: '核对卡片保存结果', exact: true });
        await expect.poll(() => checkCard.evaluate(e => document.activeElement === e)).toBe(true);
        expect(await title.inputValue()).toBe('新建的合成归属卡片');
        expect(await title.isDisabled()).toBe(true);
        await checkCard.press('Enter');
        await expect.poll(() => metricName.evaluate(e => document.activeElement === e)).toBe(true);
        expect(await metricName.inputValue()).toBe('保留到卡片保存后');
        const cardId = await page.evaluate(() => window.cardSaveCalls.at(-1).id);
        expect(await page.evaluate(id => window.savedCard(id).then(card => card.title), cardId)).toBe('新建的合成归属卡片');
        expect(await page.evaluate(() => window.cardSaveCalls.at(-1).createOnly)).toBe(true);
        await page.evaluate(() => window.releaseCardReply());
        const continueHandoff = editor.getByRole('button', { name: '继续交办', exact: true });
        expect(await continueHandoff.isDisabled()).toBe(true);
        await editor.getByRole('textbox', { name: '观测值' }).fill('0');
        await page.evaluate(() => { window.holdNextMetricWrite = true; });
        await editor.getByRole('button', { name: '保存指标', exact: true }).press('Enter');
        await expect.poll(() => page.evaluate(() => typeof window.releaseMetricWrite)).toBe('function');
        await page.clock.fastForward(15_100);
        const checkMetric = editor.getByRole('button', { name: '核对指标保存结果', exact: true });
        await expect.poll(() => checkMetric.evaluate(e => document.activeElement === e)).toBe(true);
        expect(await editor.getByRole('textbox', { name: '观测值' }).inputValue()).toBe('0');
        await checkMetric.press('Enter');
        await editor.getByRole('alert').filter({ hasText: '本次核对未找到已保存的指标内容' }).waitFor();
        await editor.getByRole('button', { name: '重试原保存', exact: true }).press('Enter');
        await expect.poll(() => metricName.inputValue()).toBe('');
        await page.evaluate(() => window.releaseMetricWrite());
        await expect.poll(() => page.evaluate(() => window.finishedMetricWrites)).toBe(2);
        const attempt = await page.evaluate(id => Promise.all([window.metricSaveCalls, window.savedCard(id)]), cardId);
        expect(attempt[0][0].id).toBe(attempt[0][1].id);
        expect(attempt[1].metrics.map(metric => [metric.name, metric.value])).toEqual([['保留到卡片保存后', 0]]);
        await continueHandoff.press('Enter');
        await expect.poll(() => goal.evaluate(e => document.activeElement === e)).toBe(true);
        expect(await goal.inputValue()).toBe('用新卡片继续这条合成交办');
        expect(await cardSelect.locator('option:checked').textContent()).toBe('新建的合成归属卡片');
        expect(await page.getByRole('complementary', { name: '业务卡片详情' }).count()).toBe(0);
        const save = page.getByRole('button', { name: '保存交办', exact: true });
        expect(await save.isDisabled()).toBe(true);
        await page.getByRole('button', { name: '设置卡片负责人' }).press('Enter');
        const owner = page.getByRole('combobox', { name: '负责 Agent' });
        const firstAgent = await owner.locator('option').nth(1).getAttribute('value');
        await owner.selectOption(firstAgent);
        await page.evaluate(() => { window.changeCardBeforeSave = true; });
        await page.getByRole('button', { name: '保存负责人并返回交办' }).press('Enter');
        const adopt = editor.getByRole('button', { name: '以当前卡片为基线继续编辑' });
        await expect.poll(() => adopt.evaluate(e => document.activeElement === e)).toBe(true);
        await editor.getByText('查看当前卡片记录', { exact: true }).press('Enter');
        await editor.getByText('另一个窗口更新的合成说明', { exact: true }).waitFor();
        expect(await owner.inputValue()).toBe(firstAgent);
        const saveOwner = editor.getByRole('button', { name: '保存负责人并返回交办' });
        await page.evaluate(() => {
          const schedule = window.requestAnimationFrame;
          const queued = [];
          window.requestAnimationFrame = callback => {
            queued.push(callback);
            return schedule(() => {});
          };
          window.flushAdoptFrames = () => {
            window.requestAnimationFrame = schedule;
            for (const callback of queued.splice(0)) callback(performance.now());
          };
        });
        try {
          await adopt.press('Enter');
          await expect.poll(() => saveOwner.isEnabled()).toBe(true);
          const ownerReceivedFocus = await owner.evaluate(element => document.activeElement === element);
          await saveOwner.focus();
          await page.evaluate(() => window.flushAdoptFrames());
          expect(await saveOwner.evaluate(element => document.activeElement === element)).toBe(true);
          expect(ownerReceivedFocus).toBe(true);
        } finally {
          await page.evaluate(() => window.flushAdoptFrames());
        }
        await saveOwner.press('Enter');
        await expect.poll(() => goal.evaluate(e => document.activeElement === e)).toBe(true);
        expect(await goal.inputValue()).toBe('用新卡片继续这条合成交办');
        expect(await page.evaluate(id => window.savedCard(id).then(card => card.description), cardId)).toBe('另一个窗口更新的合成说明');
        expect(await save.isEnabled()).toBe(true);
        await page.getByRole('button', { name: '取消交办草稿' }).press('Enter');
        const keepDraft = page.getByRole('button', { name: '继续编辑', exact: true });
        await expect.poll(() => keepDraft.evaluate(e => document.activeElement === e)).toBe(true);
        await keepDraft.press('Enter');
        expect(await goal.inputValue()).toBe('用新卡片继续这条合成交办');
        await page.getByRole('button', { name: '取消交办草稿' }).press('Enter');
        await page.getByRole('button', { name: '放弃交办草稿' }).press('Enter');
        expect(await goal.inputValue()).toBe('');
        await expect.poll(() => goal.evaluate(e => document.activeElement === e)).toBe(true);
        await goal.fill('新卡片已配置，保存合成交办');
        const newCardId = await cardSelect.inputValue();
        const writesAtStart = await page.evaluate(() => window.handoffRequestIds.length);
        await page.evaluate(() => { window.loseHandoffReceipt = true; });
        await save.press('Enter');
        const composer = page.getByRole('region', { name: '新建交办' });
        await composer.getByRole('alert').filter({ hasText: '尚未确认交办是否保存' }).waitFor();
        expect(await goal.inputValue()).toBe('新卡片已配置，保存合成交办');
        expect(await cardSelect.inputValue()).toBe(newCardId);
        expect(await goal.getAttribute('readonly')).not.toBeNull();
        expect(await cardSelect.isDisabled()).toBe(true);
        const checkReceipt = composer.getByRole('button', { name: '核对保存结果', exact: true });
        await expect.poll(() => checkReceipt.evaluate(el => document.activeElement === el)).toBe(true);
        await page.getByRole('button', { name: '收起交办表单', exact: true }).press('Enter');
        await page.getByRole('button', { name: '继续交办草稿', exact: true }).press('Enter');
        await expect.poll(() => checkReceipt.evaluate(el => document.activeElement === el)).toBe(true);
        await checkReceipt.press('Enter');
        await page.getByRole('heading', { name: '新卡片已配置，保存合成交办' }).waitFor();
        expect(await page.evaluate(() => window.countSavedGoal('新卡片已配置，保存合成交办'))).toBe(1);
        expect(await page.evaluate(() => window.handoffReadIds)).toEqual(await page.evaluate(n => window.handoffRequestIds.slice(n), writesAtStart));

        await back.press('Enter');
        await primary.press('Enter');
        const delayedGoal = '宿主迟到时重试同一次合成交办';
        await goal.fill(delayedGoal);
        await cardSelect.selectOption(newCardId);
        await page.evaluate(() => { window.delayHandoffWrite = true; });
        await save.press('Enter');
        await composer.getByRole('status').filter({ hasText: '正在保存交办' }).waitFor();
        await expect.poll(() => page.evaluate(() => typeof window.releaseHandoffWrite)).toBe('function');
        await page.clock.fastForward(15_100);
        await checkReceipt.press('Enter');
        await composer.getByRole('alert').filter({ hasText: '目前未查到原交办' }).waitFor();
        expect(await page.evaluate(text => window.countSavedGoal(text), delayedGoal)).toBe(0);
        await composer.getByRole('button', { name: '重试原保存', exact: true }).press('Enter');
        await page.getByRole('heading', { name: delayedGoal, exact: true }).waitFor();
        const [firstRequest, retryRequest] = await page.evaluate(() => window.handoffRequestIds.slice(-2));
        expect(retryRequest).toBe(firstRequest);
        expect(await page.evaluate(() => window.handoffReadIds.at(-1))).toBe(firstRequest);
        const completedCalls = await page.evaluate(() => window.savedFixtureHandoffs.length);
        await page.evaluate(() => window.releaseHandoffWrite());
        await expect.poll(() => page.evaluate(() => window.savedFixtureHandoffs.length)).toBe(completedCalls + 1);
        expect(await page.evaluate(text => window.countSavedGoal(text), delayedGoal)).toBe(1);
        expect(await composer.isVisible()).toBe(false);
        expect(await page.evaluate(() => window.startedFixtureHandoffs)).toBe(0);

        await back.press('Enter');
        await query.fill('放大文字');
        await page.setViewportSize({ width: 720, height: 680 });
        const largeTextStyles = await page.addStyleTag({ content: `
          .todo-page .todo-toolbar :is(input,select), .todo-task-route .detail-head .button { font-size: 28px !important; }
          .todo-task-route .detail-head { font-size: 28px !important; }
          .todo-task-route .detail-head h2 { font-size: 44px !important; }
        ` });
        try {
          const statusSelect = page.getByRole('combobox', { name: '其他状态' });
          const controlHeight = el => {
            const style = getComputedStyle(el);
            return el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
          };
          expect(await statusSelect.evaluate(controlHeight)).toBeGreaterThanOrEqual(28);
          expect(await query.evaluate(controlHeight)).toBeGreaterThanOrEqual(28);
          const largeTextResult = results.getByRole('button', { name: /查看任务：合成任务 12：放大文字/ });
          await largeTextResult.press('Enter');
          const title = detail.getByRole('heading', { name: /放大文字时仍可读取故障任务的完整标题/ });
          await expect.poll(() => title.evaluate(el => document.activeElement === el)).toBe(true);
          expect(await title.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
          const [headingBox, backBox] = await Promise.all([title.boundingBox(), back.boundingBox()]);
          expect(backBox.y).toBeGreaterThanOrEqual(headingBox.y + headingBox.height);
          const recovery = detail.getByRole('button', { name: '查看故障记录', exact: true });
          await recovery.press('Enter');
          const focusedFailure = detail.getByRole('region', { name: '执行问题摘要' });
          await expect.poll(() => focusedFailure.evaluate(el => document.activeElement === el)).toBe(true);
          await back.press('Enter');
          await expect.poll(() => largeTextResult.evaluate(el => document.activeElement === el)).toBe(true);
          expect(await query.inputValue()).toBe('放大文字');
          expect(await filter.getAttribute('aria-pressed')).toBe('true');
        } finally {
          await largeTextStyles.evaluate(el => el.remove());
        }

        await overview.press('Enter');
        await page.getByRole('button', { name: '卡片列表', exact: true }).click();
        await page.getByRole('button', { name: '资料归档核对', exact: true }).press('Enter');
        await page.getByRole('button', { name: '编辑卡片资料', exact: true }).press('Enter');
        await editor.locator('summary').filter({ hasText: /^Agent 配置/ }).press('Enter');
        const editAgent = editor.getByRole('button', { name: '编辑当前负责 Agent：资料整理员', exact: true });
        const agentEditor = editor.getByRole('group', { name: '编辑 资料整理员 的名称与职责', exact: true });
        const duty = agentEditor.getByRole('textbox', { name: '职责说明', exact: true });
        const cancelAgent = agentEditor.getByRole('button', { name: '取消', exact: true });
        const confirmation = agentEditor.getByRole('group', { name: '放弃 资料整理员 的草稿', exact: true });
        const focused = locator => expect.poll(() => locator.evaluate(el => document.activeElement === el)).toBe(true);
        await editAgent.press('Enter');
        await focused(agentEditor.getByRole('textbox', { name: '名称', exact: true }));
        await cancelAgent.press('Enter');
        expect(await confirmation.count()).toBe(0);
        await focused(editAgent);
        await editAgent.press('Enter');
        const originalDuty = await duty.inputValue();
        const draftDuty = '合成：核对卡片负责人的职责草稿。'.repeat(12);
        await duty.fill(draftDuty);
        await duty.press('Escape');
        const continueEditing = confirmation.getByRole('button', { name: '继续编辑', exact: true });
        await focused(continueEditing);
        expect((await rect(continueEditing)).visible).toBe(true);
        expect(await agentEditor.getByRole('button', { name: '保存 Agent 信息' }).isDisabled()).toBe(true);
        await continueEditing.press('Escape');
        await focused(duty);
        expect(await duty.inputValue()).toBe(draftDuty);
        await cancelAgent.press('Enter');
        await confirmation.getByRole('button', { name: '放弃未保存修改', exact: true }).press('Enter');
        await focused(editAgent);
        await editAgent.press('Enter');
        expect(await duty.inputValue()).toBe(originalDuty);
        expect(await page.evaluate(() => window.agentEdits)).toEqual([]);
      } finally {
        await page.close();
      }
    }
    expect(faults).toEqual([]);
  } finally {
    await browser.close();
  }
}, 40000);
