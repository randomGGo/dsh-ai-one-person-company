import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

const css = ['workbench.css', 'interface.css', 'assignment-desk.css'].map(file =>
  readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')).join('\n');

it('distinguishes current review stages in the assignment desk and opens the matching review', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const fixture = createFixtureAdapter();
    fixture.getWorkspace().then(base => {
      const sample = base.handoffs.find(item => item.id === 'fixture-handoff-completed');
      const scenarios = [
        ['desk-independent', '等待独立复核的成果', 'pending_review'],
        ['desk-owner', '等我验收的成果', 'pending_user'],
        ['desk-accepted', '已接受的成果', 'accepted'],
        ['desk-rejected', '验收被退回的成果', 'rejected'],
        ['desk-old', '已有新成果的任务', 'pending_review', 'stale'],
        ['desk-new', '还未申请验收的成果'],
        ['desk-no-session', '缺少会话的已完成任务'],
      ];
      const longResult = '这里是合成成果，用于检查首次验收的正文。'.repeat(16) + '合成正文末尾';
      const handoffs = scenarios.map(([id, goal]) => ({ ...sample, id, goal,
        execution: id === 'desk-new' ? { ...sample.execution, result: { summary: longResult } }
          : id === 'desk-no-session' ? { ...sample.execution, sessionId: null } : sample.execution }));
      const reviewRequests = scenarios.filter(([, , status]) => status).map(([handoffId, resultSummary, status, resultBinding]) => ({
        id: handoffId + '-review', handoffId, resultSummary, status, resultBinding, sessionId: sample.execution.sessionId,
        risk: status === 'pending_user' ? 'important' : 'ordinary', reason: '合成的验收要求', createdAt: '2026-11-28T00:00:00Z',
      }));
      const workspace = { ...base, handoffs, reviewRequests, unassignedTargets: [], reviewHistoryCapability: true, taskArchiveCapability: true };
      window.writes = 0;
      createRoot(document.getElementById('root')).render(<Workbench adapter={{ ...fixture,
        getWorkspace: async () => workspace, getGenericArchiveState: async () => ({ status: 'ready', files: [] }),
        changeTaskArchive: () => { window.writes++; throw new Error('unexpected archive write'); },
        decideReviewRequest: () => { window.writes++; throw new Error('unexpected review write'); },
        createReviewRequest: () => { window.writes++; throw new Error('unexpected review creation'); },
      }} />);
    });
  `, resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx' }, bundle: true,
    platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true, timeout: 7000,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'] });
  try {
    const page = await browser.newPage({ viewport: { width: 650, height: 650 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    await page.setContent('<!doctype html><html lang="zh"><div id="root"></div></html>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    const tasks = page.getByRole('region', { name: '我的任务', exact: true });
    const ownerTask = tasks.getByRole('button', { name: /等我验收的成果.*待你验收/u });
    await ownerTask.press('Enter');
    const ownerReview = page.locator('#task-diagnostic-review-desk-owner');
    await ownerReview.and(page.locator(':focus')).waitFor();
    const openResult = ownerReview.locator('.review-bound-output > summary');
    const result = ownerReview.locator('.review-bound-output-body');
    expect(await result.isVisible()).toBe(false);
    await openResult.press('Enter');
    await result.waitFor();
    expect(await result.innerText()).toBe('等我验收的成果');
    const taskNavigation = page.locator('.detail-panel .task-detail-navigation');
    expect(await taskNavigation.getByRole('button', { name: '复制任务编号', exact: true }).count()).toBe(1);
    expect(await taskNavigation.locator('.task-archive-actions').count()).toBe(1);
    expect(await openResult.evaluate(control => control === document.activeElement)).toBe(true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await result.evaluate(element => getComputedStyle(element).animationName)).toBe('none');
    await page.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
    await ownerTask.and(page.locator(':focus')).waitFor();
    await tasks.getByRole('button', { name: /^进行中 1$/u }).press('Enter');
    const independent = tasks.getByRole('button', { name: /等待独立复核的成果.*待独立复核/u });
    await independent.waitFor();
    expect(await independent.innerText()).toContain('查看复核要求');
    expect(await independent.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await independent.press('Enter');
    await page.locator('#task-diagnostic-review-desk-independent:focus').waitFor();
    await page.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
    await independent.and(page.locator(':focus')).waitFor();
    await tasks.getByRole('button', { name: /^已完成 5$/u }).press('Enter');
    await tasks.getByRole('button', { name: /缺少会话的已完成任务.*已完成/u }).waitFor();
    for (const [id, goal] of [['desk-new', '还未申请验收的成果'], ['desk-old', '已有新成果的任务']]) {
      const row = tasks.getByRole('button', { name: new RegExp(goal + '.*成果已就绪', 'u') });
      await row.press('Enter');
      const review = page.locator(`#task-diagnostic-review-${id}`);
      await review.and(page.locator(':focus')).waitFor();
      await expect.poll(() => page.getByText(/受控 Native 任务需先签发未过期授权/u).count()).toBe(0);
      expect(await review.getByRole('button', { name: '提交独立复核', exact: true }).isDisabled()).toBe(true);
      if (id === 'desk-new') {
        const full = review.getByText(/合成正文末尾$/u);
        expect(await full.isVisible()).toBe(false);
        await review.locator('details > summary').filter({ hasText: '展开全文' }).press('Enter');
        await full.waitFor();
      } else {
        await review.getByText(/历史状态：/u).waitFor();
        expect(await review.evaluate(element => Boolean(element.querySelector('.review-request-form')
          .compareDocumentPosition(element.querySelector('.review-request-list')) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
        expect(await review.getByRole('button', { name: '记录验收通过', exact: true }).count()).toBe(0);
      }
      await page.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await row.and(page.locator(':focus')).waitFor();
    }
    await tasks.getByRole('button', { name: /验收被退回的成果.*验收未通过/u }).waitFor();
    await tasks.getByRole('button', { name: /已接受的成果.*已验收/u }).press('Enter');
    await page.locator('#task-diagnostic-review-desk-accepted:focus').waitFor();
    await page.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
    const stateFilter = page.getByRole('combobox', { name: '其他状态', exact: true });
    const listed = page.getByRole('region', { name: '任务筛选结果', exact: true });
    await stateFilter.selectOption('completed');
    await listed.getByText('已接受的成果', { exact: true }).waitFor();
    expect(await listed.getByText('等待独立复核的成果', { exact: true }).count()).toBe(0);
    expect(await listed.getByText('等我验收的成果', { exact: true }).count()).toBe(0);
    await listed.getByText('已有新成果的任务', { exact: true }).waitFor();
    await listed.getByText('还未申请验收的成果', { exact: true }).waitFor();
    await stateFilter.selectOption('awaiting-acceptance');
    const awaiting = listed.getByRole('region', { name: /^成果待验收/u });
    await awaiting.getByText('等我验收的成果', { exact: true }).waitFor();
    const review = awaiting.getByRole('button', { name: '查看复核要求：等待独立复核的成果', exact: true });
    await review.press('Enter');
    await page.locator('#task-diagnostic-review-desk-independent:focus').waitFor();
    await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await review.and(page.locator(':focus')).waitFor();
    expect(await stateFilter.inputValue()).toBe('awaiting-acceptance');
    expect(await page.evaluate(() => window.writes)).toBe(0);
  } finally {
    await browser.close();
  }
}, 15_000);

it('keeps task and review reads in their source rows and retries only the selected task', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const fixture = createFixtureAdapter();
    const decisionTask = 'fixture-handoff-completed';
    const deliveryTask = 'fixture-handoff-completed-user-review';
    const failedTask = 'fixture-handoff-failed';
    window.reads = [];
    window.writes = 0;
    fixture.getWorkspace().then(base => {
      const full = { ...base,
        handoffs: base.handoffs.filter(task => [decisionTask, deliveryTask, failedTask].includes(task.id)).map(task => {
          const at = new Date().toISOString();
          return { ...task, createdAt: at, execution: { ...task.execution, startedAt: at, completedAt: at } };
        }),
        unassignedTargets: Array.from({ length: 9 }, (_, index) => ({
          id: 'fixture-unassigned-' + index, goal: '待安排的目标 ' + index, status: 'pending_attribution', cardId: null,
        })),
        reviewRequests: [{ id: 'review-fixture', handoffId: decisionTask, status: 'pending_user', risk: 'important' }],
        pendingDeliveryAcceptances: [{ handoffId: deliveryTask, stepId: 'synthetic-delivery', stepTitle: '合成交付', attempt: 2 }],
        todoOverviewCapability: true,
      };
      const overview = { ...full, handoffs: [], overviewHandoffs: full.handoffs.map(({ snapshot, requestId, ...task }) => task) };
      const blockWrite = () => { ++window.writes; throw new Error('unexpected write'); };
      createRoot(document.getElementById('root')).render(<Workbench adapter={{ ...fixture,
        getGenericArchiveState: async () => ({ status: 'ready', files: [] }),
        getWorkspaceOverview: async () => overview, getWorkspace: async () => full,
        getHandoff: id => new Promise((resolve, reject) => window.reads.push({ id,
          fail: () => reject(new Error('synthetic disconnect')),
          complete: () => resolve(full.handoffs.find(task => task.id === id)),
        })), decideReviewRequest: blockWrite, acceptWorkflowDelivery: blockWrite,
      }} />);
    });
  `, resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx' }, bundle: true,
    platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true, timeout: 7000,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'] });
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 650 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    await page.setContent('<!doctype html><html lang="zh"><div id="root"></div></html>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    const finish = async (index, operation) => {
      await page.waitForFunction(index => window.reads.length > index, index);
      await page.evaluate(([index, operation]) => window.reads[index][operation](), [index, operation]);
    };
    const notice = page.getByRole('region', { name: '任务详情读取', exact: true });
    const close = notice.getByRole('button', { name: '关闭读取提示' });
    const retry = notice.getByRole('button', { name: '重试读取任务' });
    const nav = page.getByRole('navigation', { name: '工作台主导航' });
    await nav.getByRole('button', { name: /^任务/u }).press('Enter');
    const priority = page.getByRole('region', { name: '需要你决定' });
    const decision = priority.getByRole('button', { name: /^查看任务并决定：/ });
    const delivery = priority.getByRole('button', { name: /^查看待终验任务：/ });
    for (const [index, trigger] of [decision, delivery].entries()) {
      await trigger.press('Enter');
      const row = trigger.locator('..');
      await row.getByRole('status').filter({ hasText: '正在读取任务详情' }).waitFor();
      await finish(index, 'fail');
      await row.getByRole('alert').filter({ hasText: '无法打开任务详情' }).waitFor();
      expect(await notice.count()).toBe(1);
      await close.press('Enter');
      await trigger.and(page.locator(':focus')).waitFor();
    }

    const search = page.getByRole('searchbox', { name: '搜索任务', exact: true });
    const results = page.getByRole('region', { name: '任务筛选结果', exact: true });
    await search.fill('编号 fixture-handoff-failed');
    const taskTrigger = results.getByRole('button', { name: /^打开任务：/u });
    const taskRow = taskTrigger.locator('..');
    await taskTrigger.press('Enter');
    await taskRow.getByRole('status').filter({ hasText: '正在读取任务详情' }).waitFor();
    await finish(2, 'fail');
    await taskRow.getByRole('alert').filter({ hasText: '无法打开任务详情' }).waitFor();
    await search.fill('无匹配的合成目标');
    await results.getByRole('region', { name: '任务详情读取' }).getByRole('button', { name: '重试读取任务' }).waitFor();
    expect(await results.getByRole('article').count()).toBe(0);
    await search.fill('编号 fixture-handoff-failed');
    await taskRow.locator('.task-read-notice').waitFor();
    await taskTrigger.press('Enter');
    const stop = taskRow.getByRole('button', { name: '停止等待读取', exact: true });
    await stop.and(page.locator(':focus')).waitFor();
    await stop.press('Enter');
    await taskTrigger.and(page.locator(':focus')).waitFor();
    expect(await notice.count()).toBe(0);
    await finish(3, 'fail');

    await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
    await page.getByRole('heading', { name: '业务总览', exact: true }).waitFor();
    await page.getByRole('button', { name: '前往 CEO 工作区', exact: true }).press('Enter');
    await page.getByRole('group', { name: 'CEO 工作区导航', exact: true }).waitFor();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: '前往 CEO 日报', exact: true }).press('Enter');
    const dailyReport = page.locator('.overview-command-support .daily-report');
    await dailyReport.locator(':scope > summary').and(page.locator(':focus')).waitFor();
    const failedSummary = dailyReport.locator('summary').filter({ hasText: /^失败诊断 · 1 条$/u });
    await failedSummary.press('Enter');
    const failedRow = failedSummary.locator('..').getByRole('article');
    const failedTrigger = failedRow.getByRole('button', { name: /^查看(?:任务|结果)：检查播放量变化/u });
    await failedTrigger.press('Enter');
    await failedRow.getByRole('status').filter({ hasText: '正在读取任务详情' }).waitFor();
    await finish(4, 'fail');
    await failedRow.getByRole('alert').filter({ hasText: '无法打开任务详情' }).waitFor();
    expect(await failedRow.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await failedSummary.press('Enter');
    await dailyReport.locator('.daily-report-body > .task-read-notice').waitFor();
    await failedSummary.press('Enter');
    await failedRow.locator('.task-read-notice').waitFor();
    await close.press('Enter');
    await failedTrigger.and(page.locator(':focus')).waitFor();
    const queueSummary = dailyReport.locator('summary').filter({ hasText: /^验收队列 ·/u });
    await queueSummary.press('Enter');
    const review = page.getByRole('button', { name: /^查看复核记录：/ });
    const row = review.locator('..');
    await review.press('Enter');
    await row.getByRole('button', { name: '停止等待读取' }).waitFor();
    await finish(5, 'fail');
    await row.getByRole('alert').filter({ hasText: '无法打开任务详情' }).waitFor();
    expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await queueSummary.press('Enter');
    await dailyReport.locator('.daily-report-body > .task-read-notice').waitFor();
    await queueSummary.press('Enter');
    await row.locator('.task-read-notice').waitFor();
    await retry.press('Enter');
    await finish(6, 'complete');
    await page.locator('#task-diagnostic-review-fixture-handoff-completed:focus').waitFor();
    await page.getByRole('button', { name: '返回 CEO 日报' }).press('Enter');
    await review.and(page.locator(':focus')).waitFor();
    expect(await notice.count()).toBe(0);

    await nav.getByRole('button', { name: '交办', exact: true }).press('Enter');
    const deskTasks = page.getByRole('region', { name: '我的任务' });
    const deskReview = deskTasks.getByRole('button', { name: /核对本期播放量.*待你验收/u });
    const deskDelivery = deskTasks.getByRole('button', { name: /复核内容互动记录.*待你验收/u });
    await deskReview.waitFor();
    await deskDelivery.waitFor();
    expect(await deskTasks.getByRole('listitem').count()).toBe(8);
    expect(await deskTasks.getByRole('listitem').nth(0).innerText()).toContain('核对本期播放量');
    expect(await deskTasks.getByRole('listitem').nth(1).innerText()).toContain('复核内容互动记录');
    expect(await deskTasks.getByRole('listitem').nth(2).innerText()).toContain('待安排的目标');
    const lastGoal = deskTasks.locator('[data-desk-target-id="fixture-unassigned-8"]');
    expect(await lastGoal.count()).toBe(0);
    await deskTasks.getByRole('button', { name: '显示更多（还有 4 项）' }).press('Enter');
    const firstNewRow = deskTasks.getByRole('listitem').nth(8);
    await firstNewRow.getByRole('button').and(page.locator(':focus')).waitFor();
    await lastGoal.waitFor();
    expect(await lastGoal.innerText()).toContain('待安排的目标 8');
    await lastGoal.press('Enter');
    const arrangement = page.getByRole('region', { name: '安排当前任务' });
    await arrangement.getByText('待安排的目标 8', { exact: true }).waitFor();
    await arrangement.getByRole('button', { name: '返回交办台' }).press('Enter');
    await lastGoal.and(page.locator(':focus')).waitFor();
    await deskReview.press('Enter');
    await page.locator('#task-diagnostic-review-fixture-handoff-completed:focus').waitFor();
    await page.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
    await deskReview.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => window.reads.map(read => read.id))).toEqual([
      'fixture-handoff-completed', 'fixture-handoff-completed-user-review',
      'fixture-handoff-failed', 'fixture-handoff-failed', 'fixture-handoff-failed',
      'fixture-handoff-completed', 'fixture-handoff-completed',
    ]);
    expect(await page.evaluate(() => window.writes)).toBe(0);
  } finally {
    await browser.close();
  }
}, 20_000);

it('opens the requested evidence from Todo and returns to its original control', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const fixture = createFixtureAdapter();
    const reviewId = 'fixture-handoff-completed-user-review';
    const decisionId = 'fixture-handoff-completed';
    const permissionId = 'synthetic-pending-permission';
    const interruptedId = 'synthetic-interrupted';
    window.attemptedWrites = [];
    const blockWrite = operation => async () => { window.attemptedWrites.push(operation); throw Error('write outside test'); };
    Promise.all([
      fixture.createReviewRequest({ handoffId: reviewId, risk: 'ordinary', rationale: '合成独立复核', authorizationRef: 'Synthetic authorization' }),
      fixture.createReviewRequest({ handoffId: decisionId, risk: 'important', rationale: '合成待决定' }),
    ]).then(() => createRoot(document.getElementById('root')).render(<Workbench adapter={{ ...fixture,
      getWorkspace: async () => {
        const state = await fixture.getWorkspace();
        const source = state.handoffs.find(task => task.id === reviewId);
        const task = (id, goal, execution) => ({ ...source, id, requestId: id + '-request', goal,
          snapshot: { ...source.snapshot, goal }, execution });
        const interrupted = task(interruptedId, '合成原会话核对', { status: 'interrupted', sessionId: 'synthetic-session', requestId: 'synthetic-request' });
        const question = task('synthetic-interrupted-question', '合成问答原会话', interrupted.execution);
        const handoffs = state.handoffs.map(item => item.id === 'fixture-handoff-failed' ? { ...item, execution: {
          status: 'failed', error: '合成模型权限错误',
          diagnostic: { reasonKind: 'error', internalNativeError: 'native-text-model-route-not-authorized' },
        } } : item);
        return { ...state, handoffs: [...handoffs, task(permissionId, '合成权限核对', { status: 'pending' }),
          task('synthetic-failed-rate-limit', '合成限流后的原任务', { status: 'failed', diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT' } }),
          interrupted, { ...question, cardId: null, snapshot: { ...question.snapshot, card: null, purpose: 'query' } }],
          executionPermissionRequests: [{ id: 'synthetic-permission', handoffId: permissionId,
            status: 'recorded_unverified', createdAt: '2026-11-24T00:00:00Z' }] };
      },
      decideReviewRequest: blockWrite('decision'), approveExecutionPermissionRequest: blockWrite('permission'),
      executeHandoff: blockWrite('execute'), refreshHandoff: blockWrite('refresh'),
      listUndispatchedNativeRetryHistory: async () => [],
      previewUndispatchedNativeRetry: async () => { throw Error('native-retry-unused-inactive-grants-required'); },
      prepareUndispatchedNativeRetry: blockWrite('prepare-restart'),
    }} />));
  `, resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx' }, bundle: true,
    platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true, timeout: 7000,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'] });
  try {
    const page = await browser.newPage({ viewport: { width: 780, height: 660 }, serviceWorkers: 'block' });
    const url = 'http://127.0.0.1/todo-evidence-fixture';
    page.setDefaultTimeout(3600);
    await page.route('**/*', route => route.request().url() === url ? route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="zh"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>',
    }) : route.abort());
    await page.goto(url);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
    await page.getByRole('button', { name: /^全部任务/u }).press('Enter');
    const results = page.getByRole('region', { name: '任务筛选结果' });
    await results.locator('.workspace-task-row').first().waitFor();
    for (const width of [1536, 780]) {
      await page.setViewportSize({ width, height: 660 });
      const groups = await results.locator('.todo-group').evaluateAll(sections => sections.map(section => {
        const { left, width, bottom, top } = section.getBoundingClientRect();
        const rows = [...section.querySelectorAll('.workspace-task-row')];
        const fullWidth = rows.every(row => {
          const bounds = row.getBoundingClientRect();
          return bounds.left === left && bounds.width === width;
        });
        return { left, width, bottom, top, fullWidth, overflow: section.scrollWidth > section.clientWidth };
      }));
      expect(groups.length).toBeGreaterThan(2);
      expect(groups.every((group, index) => !group.overflow && group.fullWidth && group.left === groups[0].left
        && group.width === groups[0].width && (index === 0 || group.top >= groups[index - 1].bottom)), `viewport ${width}`).toBe(true);
    }
    for (const [label, selector, title] of [
      [/^查看任务并决定：核对本期播放量并回写指标 · .+ · 任务编号末尾 ompleted$/u, '#task-diagnostic-review-fixture-handoff-completed', '成果与验收'],
      ['查看复核要求：复核内容互动记录', '#task-diagnostic-review-fixture-handoff-completed-user-review', '成果与验收'],
      ['查看权限范围：合成权限核对', '#task-diagnostic-permissions-synthetic-pending-permission > summary', '权限范围记录（1）'],
      ['核对原会话：合成原会话核对', '#task-diagnostic-recovery-synthetic-interrupted > summary', '分层恢复范围'],
      ['核对原会话：合成问答原会话', '#task-diagnostic-recovery-synthetic-interrupted-question > summary', '普通问答的分层恢复范围'],
    ]) {
      const opener = page.getByRole('button', { name: label, exact: true });
      await opener.press('Enter');
      const focus = page.locator(selector).and(page.locator(':focus'));
      await focus.waitFor();
      expect(await focus.evaluate(element => {
        const panel = element.closest('aside');
        const banner = panel.querySelector(':scope > .todo-sticky-detail-head');
        const control = element.querySelector('h4') ?? element;
        const box = control.getBoundingClientRect();
        return box.top >= banner.getBoundingClientRect().bottom && box.bottom <= panel.getBoundingClientRect().bottom;
      }), title).toBe(true);
      if (selector.endsWith('summary')) expect(await focus.evaluate(element => element.parentElement.open)).toBe(true);
      await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
      await opener.and(page.locator(':focus')).waitFor();
    }
    const progress = page.getByRole('region', { name: '当前任务进展', exact: true });
    const rateLimitRow = results.locator('.todo-failed .workspace-task-row').filter({ hasText: '合成限流后的原任务' });
    expect(await rateLimitRow.getByText('执行失败', { exact: true }).isVisible()).toBe(false);
    await rateLimitRow.getByText(/等待频率限制解除/u).waitFor();
    const rateLimitOpener = rateLimitRow.getByRole('button', { name: '查看任务：合成限流后的原任务', exact: true });
    await rateLimitOpener.press('Enter');
    await progress.getByText(/等待频率限制解除/u).waitFor();
    await progress.getByRole('button', { name: '查看故障记录', exact: true }).waitFor();
    expect(await page.getByRole('region', { name: '本任务 Token 用量', exact: true }).count()).toBe(0);
    expect(await progress.getByText(/暂未登记成果/u).count()).toBe(0);
    expect(await page.getByRole('button', { name: /^展开同卡交办记录/u }).count()).toBe(0);
    const showHistory = page.getByRole('button', { name: /^查看同卡交办记录/u });
    await showHistory.press('Enter');
    const closeHistory = page.getByRole('button', { name: /^收起同卡交办记录/u }).and(page.locator(':focus'));
    await closeHistory.press('Enter');
    await showHistory.and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await rateLimitOpener.and(page.locator(':focus')).waitFor();
    for (const [openerLabel, shortcutLabel, returnLabel] of [
      ['查看任务：检查播放量变化', '查看故障记录', '从故障记录回到任务概况'],
      ['查看暂停队列：继续已批准的队列任务', '查看暂停记录', '从恢复记录回到任务概况'],
      ['查看结果：核对本期播放量并回写指标', '查看成果', '从成果回到任务概况'],
    ]) {
      await results.getByRole('button', { name: openerLabel, exact: true }).press('Enter');
      const shortcut = progress.getByRole('button', { name: shortcutLabel, exact: true });
      const checkingRetry = shortcutLabel === '查看故障记录';
      const retry = page.getByRole('button', { name: '检查能否重新启动', exact: true });
      if (checkingRetry) {
        await progress.getByText('模型权限检查未通过', { exact: true }).waitFor();
        expect(await retry.isVisible()).toBe(false);
      }
      await shortcut.press('Enter');
      if (checkingRetry) {
        await retry.waitFor();
        expect(await retry.evaluate(button => button.closest('section').previousElementSibling.id)).toBe('task-diagnostic-failure-fixture-handoff-failed');
        await retry.press('Enter');
        await page.getByRole('status').getByText(/请先核对任务的执行授权和回执/u).waitFor();
      }
      await page.getByRole('button', { name: returnLabel, exact: true }).press('Enter');
      await shortcut.and(page.locator(':focus')).waitFor();
      expect(await shortcut.evaluate(control => {
        const panel = control.closest('aside');
        const banner = panel.querySelector(':scope > .todo-sticky-detail-head');
        const box = control.getBoundingClientRect();
        return box.top >= banner.getBoundingClientRect().bottom && box.bottom <= panel.getBoundingClientRect().bottom;
      })).toBe(true);
      await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    }
    expect(await page.evaluate(() => window.attemptedWrites)).toEqual([]);
  } finally { await browser.close(); }
}, 25_000);

it('reconciles unconfirmed review submissions before allowing an exact retry', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const fixture = createFixtureAdapter();
    const taskId = 'fixture-handoff-completed-user-review';
    window.decisions = [];
    window.creates = [];
    window.signatures = [];
    const createMode = window.reviewMode.startsWith('create-');
    const signMode = window.reviewMode.startsWith('sign-');
    const escalateMode = window.reviewMode.startsWith('escalate-');
    const replaceMode = window.reviewMode === 'result-replaced-owner';
    let signed = null;
    let replacement = null;
    window.commitOtherRequest = () => fixture.createReviewRequest({ handoffId: taskId, risk: 'irreversible', rationale: '合成：另一窗口的请求' });
    window.readSavedRequests = async () => (await fixture.getWorkspace()).reviewRequests;
    const adapter = {
      ...fixture,
      ...(window.reviewMode === 'recorded' ? { getGenericArchiveState: async () => ({ status: 'ready', files: [] }) } : {}),
      getWorkspace: async () => {
        if (window.readMode === 'offline') throw Error('synthetic read unavailable');
        const state = await fixture.getWorkspace();
        if (window.reviewMode === 'recorded') {
          const completed = state.handoffs.find(task => task.id === taskId);
          state.handoffs.unshift(...Array.from({ length: 9 }, (_, index) => ({
            ...completed, id: 'desk-completed-' + index, goal: '较早完成的样例 ' + index,
          })));
        }
        if (['sign-recorded', 'sign-direct'].includes(window.reviewMode)) state.handoffs.find(task => task.id === taskId).goal =
          '复核内容互动记录：' + '在桌面分屏和文字放大后仍需看见回执、任务状态及原返回入口。'.repeat(8);
        if (signed) state.reviewRequests = [structuredClone(signed)];
        if (window.readMode === 'wrong-binding') state.reviewRequests = state.reviewRequests.map(record => ({
          ...record, sessionId: 'unrelated-session',
        }));
        if (window.reviewMode === 'stale') state.reviewRequests = state.reviewRequests.map(record => ({
          ...record, resultBinding: 'stale',
        }));
        if (window.readMode === 'changed-result') {
          state.handoffs.find(task => task.id === taskId).execution.result.summary = '合成：同一会话的新成果';
          if (replaceMode) state.reviewRequests = state.reviewRequests.map(record => ({ ...record, resultBinding: 'stale' }));
        }
        if (replaceMode) {
          state.reviewHistoryCapability = true;
          if (replacement) state.reviewRequests.unshift(replacement);
        }
        return state;
      },
      createReviewRequest: async (input) => {
        window.creates.push(input);
        if (replaceMode) {
          const old = (await fixture.getWorkspace()).reviewRequests[0];
          replacement = { ...old, id: 'review-for-replacement', resultDigest: input.expectedResultDigest,
            resultSummary: '合成：同一会话的新成果', rationale: input.rationale };
          return replacement;
        }
        if (window.creates.length === 1) {
          const recorded = ['create-recorded', 'escalate-recorded'].includes(window.reviewMode);
          const saved = recorded ? await fixture.createReviewRequest(input) : null;
          await new Promise(resolve => { window.releaseCreate = resolve; });
          if (saved) return saved;
        }
        return fixture.createReviewRequest(input);
      },
      submitIndependentReview: async input => {
        window.signatures.push(input);
        if (window.reviewMode === 'sign-rejected') throw Error('invalid-review-signature');
        const original = (await fixture.getWorkspace()).reviewRequests[0];
        const saved = { ...original, status: 'accepted', decidedAt: '2026-11-24T00:00:00Z',
          decidedBy: 'independent', reviewerId: input.reviewerId, reason: input.evidence, reviewEvidence: input.evidence,
          reviewSignature: input.signature, reviewerKeyFingerprint: 'a'.repeat(64) };
        if (window.signatures.length === 1 && window.reviewMode === 'sign-wrong-receipt') {
          return { ...saved, reviewSignature: 'B'.repeat(86) };
        }
        if (window.reviewMode === 'sign-competing') return new Promise(resolve => { window.releaseSignature = resolve; });
        signed = saved;
        if (window.reviewMode === 'sign-recorded') {
          return new Promise(resolve => { window.releaseSignature = () => resolve(saved); });
        }
        return saved;
      },
      decideReviewRequest: async (input) => {
        window.decisions.push(input);
        if (replaceMode) throw Error('review-result-stale');
        if (window.waitFirstDecision) {
          if (window.decisions.length === 1) await new Promise(resolve => { window.releaseDecision = resolve; });
          return fixture.decideReviewRequest(input);
        }
        const saved = await fixture.decideReviewRequest(input);
        return new Promise(resolve => { window.releaseDecision = () => resolve(saved); });
      },
    };
    const request = createMode || window.reviewMode === 'unrequested' ? Promise.resolve(null)
      : signMode || escalateMode ? fixture.createReviewRequest({ handoffId: taskId, risk: 'ordinary',
        rationale: '合成独立复核请求', authorizationRef: 'Synthetic Authorization' })
      : fixture.createReviewRequest({ handoffId: taskId, risk: 'important', rationale: '合成待验收请求' });
    request.then((request) => {
      if (request) {
        window.commitOtherDecision = () => fixture.decideReviewRequest({ id: request.id, decision: 'reject', reason: '合成：另一窗口决定' });
        window.requestId = request.id;
        window.escalateElsewhere = () => fixture.createReviewRequest({ handoffId: taskId,
          escalateRequestId: request.id, risk: 'important', rationale: '合成：另一窗口转交' });
      }
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    });
  `, resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx' }, bundle: true,
    platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'] });
  try {
    for (const mode of ['recorded', 'pending', 'changed', 'unrequested', 'stale',
      'create-recorded', 'create-pending', 'create-competing', 'create-replaced', 'result-replaced-owner',
      'escalate-recorded', 'escalate-pending', 'sign-recorded', 'sign-wrong-receipt', 'sign-rejected', 'sign-competing', 'sign-direct']) {
      const styled = ['sign-recorded', 'sign-direct'].includes(mode);
      const width = styled ? 960 : mode === 'unrequested' || mode === 'stale' ? 800 : 1040;
      const page = await browser.newPage({ viewport: { width, height: styled ? 672 : 720 },
        deviceScaleFactor: styled ? 1.25 : 1, serviceWorkers: 'block' });
      const url = 'http://127.0.0.1/review-decision-fixture';
      page.setDefaultTimeout(3300);
      await page.route('**/*', route => route.request().url() === url ? route.fulfill({
        body: '<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div></html>',
        contentType: 'text/html; charset=utf-8',
      }) : route.abort());
      await page.goto(url);
      if (styled) await page.addStyleTag({ content: css });
      await page.clock.install();
      await page.evaluate(mode => {
        window.reviewMode = mode;
        window.waitFirstDecision = mode !== 'recorded';
      }, mode);
      await page.addScriptTag({ content: bundle });
      const nav = page.getByRole('navigation', { name: '工作台主导航' });
      const management = nav.getByRole('button', { name: '项目总览', exact: true });
      await nav.getByRole('button', { name: /^任务/u }).press('Enter');
      const progress = page.getByRole('region', { name: '当前任务进展', exact: true });
      const review = page.getByRole('region', { name: '成果与验收', exact: true });
      if (/^(?:sign|escalate)-/.test(mode)) {
        const signing = mode.startsWith('sign-');
        await page.getByRole('button', { name: /^全部任务/ }).press('Enter');
        await page.getByRole('button', { name: /^查看复核要求：复核内容互动记录/u }).press('Enter');
        await progress.getByRole('button', { name: '查看验收请求', exact: true }).press('Enter');
        const form = review.getByRole('textbox', { name: signing ? '粘贴独立签名复核凭证 JSON' : '升级原因', exact: true });
        const input = signing ? JSON.stringify({ id: await page.evaluate(() => window.requestId),
          reviewerId: 'synthetic.reviewer', decision: 'accept', evidence: '合成签名证据', signature: 'A'.repeat(86) })
          : '合成：需用户检查成果风险';
        await form.fill(input);
        const submit = review.getByRole('button', { name: signing ? '提交并由 Host 验签' : '转交用户决定', exact: true });
        const back = review.getByRole('button', { name: '返回任务进展', exact: true });
        const title = review.getByRole('heading', { name: '成果与验收', exact: true });
        const assertReceiptVisible = async () => {
          const sticky = page.locator('.todo-sticky-detail-head');
          expect(await sticky.evaluate(el => getComputedStyle(el).position)).toBe('sticky');
          const belowSticky = locator => locator.evaluate(el => {
            const box = el.getBoundingClientRect();
            const panel = el.closest('aside');
            const head = panel.querySelector(':scope > .todo-sticky-detail-head').getBoundingClientRect();
            const hit = el.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            return box.top >= head.bottom && box.bottom <= panel.getBoundingClientRect().bottom && el.contains(hit);
          });
          await expect.poll(() => belowSticky(title)).toBe(true);
          expect(await belowSticky(back)).toBe(true);
        };
        if (mode === 'sign-direct') {
          await submit.evaluate(el => el.scrollIntoView({ block: 'start' }));
          await submit.click();
          await review.getByText('Host 已验签并记录独立复核。', { exact: true }).waitFor();
          await assertReceiptVisible();
          expect(await review.evaluate(el => document.activeElement === el)).toBe(true);
          await back.press('Enter');
          const receipt = progress.getByRole('button', { name: '查看验收回执', exact: true });
          expect(await receipt.evaluate(el => document.activeElement === el)).toBe(true);
          await page.close();
          continue;
        }
        await submit.press('Enter');
        const check = review.getByRole('button', { name: signing ? '核对本次验签回执' : '核对本次转交回执', exact: true });
        const retry = review.getByRole('button', { name: signing ? '按原凭证重试' : '按原转交内容重试', exact: true });
        if (mode === 'sign-rejected') {
          await review.getByText(/Host 未通过签名验证/).waitFor();
          expect(await form.inputValue()).toBe(input);
          expect(await form.isEnabled()).toBe(true);
          expect(await check.count()).toBe(0);
          await page.close();
          continue;
        }
        if (mode !== 'sign-wrong-receipt') {
          await page.waitForFunction(sign => sign ? window.releaseSignature : window.releaseCreate, signing);
          if (mode === 'sign-competing') await back.focus();
          await page.clock.fastForward(15_100);
        }
        await check.waitFor();
        expect(await form.inputValue()).toBe(input);
        expect(await form.isDisabled()).toBe(true);
        const expectedFocus = mode === 'sign-competing' ? back : check;
        expect(await expectedFocus.evaluate(el => document.activeElement === el)).toBe(true);
        if (styled) await assertReceiptVisible();
        expect(await retry.count()).toBe(0);
        if (mode === 'sign-competing') await page.evaluate(() => window.escalateElsewhere());
        if (styled) await check.click();
        else await check.press('Enter');
        const savedMessage = signing ? 'Host 已验签并记录独立复核。' : '已转交用户决定。';
        if (mode === 'escalate-pending' || mode === 'sign-wrong-receipt') {
          await review.getByText(/本次操作尚未记录/).waitFor();
          await retry.press('Enter');
          const calls = await page.evaluate(sign => sign ? window.signatures : window.creates, signing);
          expect(calls).toHaveLength(2);
          expect(calls[0]).toEqual(calls[1]);
          await review.getByText(savedMessage, { exact: true }).waitFor();
        } else if (mode === 'sign-competing') {
          await review.getByText(/验收记录已更新/).waitFor();
          await review.getByText(/合成：另一窗口转交/).waitFor();
          expect(await review.getByText(savedMessage, { exact: true }).count()).toBe(0);
        } else {
          await review.getByText(savedMessage, { exact: true }).waitFor();
          expect(await page.evaluate(sign => sign ? window.signatures.length : window.creates.length, signing)).toBe(1);
        }
        if (styled) {
          await assertReceiptVisible();
          expect(await review.evaluate(el => document.activeElement === el)).toBe(true);
          await back.press('Enter');
          const receipt = progress.getByRole('button', { name: '查看验收回执', exact: true });
          expect(await receipt.evaluate(el => document.activeElement === el)).toBe(true);
        }
        await management.press('Enter');
        await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
        await page.getByRole('heading', { name: '业务总览', exact: true }).waitFor();
        await page.close();
        continue;
      }
      if (mode.startsWith('create-')) {
        await page.getByRole('button', { name: /^全部任务/ }).press('Enter');
        await page.getByRole('button', { name: '查看结果：复核内容互动记录', exact: true }).press('Enter');
        await progress.getByRole('button', { name: '发起成果验收', exact: true }).press('Enter');
        const route = review.getByRole('combobox', { name: '处理方式' });
        expect(await route.inputValue()).toBe('ordinary');
        expect(await route.locator('option').evaluateAll(options => options.map(option => option.value)))
          .toEqual(['ordinary', 'important', 'irreversible', 'outside_scope']);
        const ordinary = review.getByRole('button', { name: '提交独立复核', exact: true });
        const rationale = review.getByRole('textbox', { name: '申请说明', exact: true });
        const requiredRef = review.getByRole('textbox', { name: '已有授权依据（必填）', exact: true });
        await rationale.fill('合成：申请验收当前成果');
        expect(await ordinary.isDisabled()).toBe(true);
        await requiredRef.fill('合成：既有授权记录');
        expect(await ordinary.isEnabled()).toBe(true);
        await requiredRef.clear();
        await route.selectOption('important');
        await review.getByText('提交后由你选择接受或驳回。', { exact: true }).waitFor();
        expect(await review.getByRole('textbox', { name: '已有授权依据（可选）', exact: true }).isVisible()).toBe(true);
        await review.getByRole('button', { name: '登记待决定事项', exact: true }).press('Enter');
        await page.waitForFunction(() => window.releaseCreate);
        await page.clock.fastForward(15_100);
        const check = review.getByRole('button', { name: '核对本次验收请求', exact: true });
        await check.waitFor();
        expect(await rationale.inputValue()).toBe('合成：申请验收当前成果');
        expect(await rationale.isDisabled()).toBe(true);
        expect(await check.evaluate(el => document.activeElement === el)).toBe(true);
        const retry = review.getByRole('button', { name: '按原请求重试', exact: true });
        expect(await retry.count()).toBe(0);
        if (mode === 'create-recorded') {
          await page.evaluate(() => { window.readMode = 'offline'; });
          await check.press('Enter');
          await review.getByText(/暂时无法核对本次验收请求/).waitFor();
          await page.evaluate(() => { window.readMode = 'wrong-binding'; });
          await check.press('Enter');
          await review.getByText(/已有请求与本次成果不一致/).waitFor();
          expect(await retry.count()).toBe(0);
          await page.evaluate(() => { window.readMode = 'matched'; });
          await check.press('Enter');
          await review.getByText('验收请求已保存。', { exact: true }).waitFor();
        } else if (mode === 'create-pending') {
          await check.press('Enter');
          await review.getByText(/本次请求尚未记录/).waitFor();
          await retry.press('Enter');
          await review.getByText('验收请求已保存。', { exact: true }).waitFor();
          const writes = await page.evaluate(() => window.creates);
          expect(writes).toHaveLength(2);
          expect(writes[1]).toEqual(writes[0]);
          await page.evaluate(() => window.releaseCreate());
        } else if (mode === 'create-competing') {
          await page.evaluate(() => window.commitOtherRequest());
          await check.press('Enter');
          await review.getByText(/已读取另一份验收请求/).waitFor();
          await review.getByText('提出理由：合成：另一窗口的请求', { exact: true }).waitFor();
          expect(await review.getByText('验收请求已保存。', { exact: true }).count()).toBe(0);
        } else {
          await page.evaluate(() => { window.readMode = 'changed-result'; });
          await check.press('Enter');
          await review.getByText(/原成果已变化/).waitFor();
          expect(await retry.count()).toBe(0);
          await review.getByRole('button', { name: '读取当前成果', exact: true }).press('Enter');
          await expect.poll(() => rationale.inputValue()).toBe('');
        }
        expect(await page.evaluate(() => window.creates.length)).toBe(mode === 'create-pending' ? 2 : 1);
        const saved = await page.evaluate(() => window.readSavedRequests());
        expect(saved).toHaveLength(mode === 'create-replaced' ? 0 : 1);
        await management.press('Enter');
        await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
        await page.getByRole('heading', { name: '业务总览', exact: true }).waitFor();
        await page.close();
        continue;
      }
      if (mode === 'unrequested' || mode === 'stale') {
        await page.getByRole('button', { name: /^全部任务/ }).press('Enter');
        await page.getByRole('button', { name: '查看结果：复核内容互动记录', exact: true }).press('Enter');
        const open = progress.getByRole('button', { name: mode === 'stale' ? '查看历史验收' : '发起成果验收', exact: true });
        await open.press('Enter');
        expect(await review.evaluate(el => document.activeElement === el)).toBe(true);
        const submit = review.getByRole('button', { name: '提交独立复核', exact: true });
        if (mode === 'stale') {
          await review.getByText(/历史状态：/).waitFor();
          expect(await submit.count()).toBe(0);
          expect(await review.getByRole('button', { name: '记录验收通过', exact: true }).count()).toBe(0);
        } else {
          expect(await submit.isDisabled()).toBe(true);
        }
        await review.getByRole('button', { name: '返回任务进展', exact: true }).press('Enter');
        expect(await open.evaluate(el => document.activeElement === el)).toBe(true);
        expect(await page.evaluate(() => window.decisions.length)).toBe(0);
        await page.close();
        continue;
      }
      const deskTasks = page.getByRole('region', { name: '我的任务', exact: true });
      if (mode === 'recorded') {
        await nav.getByRole('button', { name: '交办', exact: true }).press('Enter');
        await deskTasks.getByRole('button', { name: /^复核内容互动记录.*待你验收/u }).press('Enter');
      } else {
        await page.getByRole('button', { name: /^查看任务并决定：复核内容互动记录 · /u }).press('Enter');
      }
      await progress.getByRole('button', { name: '查看验收请求', exact: true }).press('Enter');
      const reason = review.getByRole('textbox', { name: '决定理由', exact: true });
      await reason.fill('合成：对照记录通过');
      const accept = review.getByRole('button', { name: '记录验收通过', exact: true });
      if (mode === 'result-replaced-owner') {
        const oldBinding = await page.evaluate(async () => (await window.readSavedRequests())[0]);
        await accept.press('Enter');
        const readCurrent = review.getByRole('button', { name: '读取当前成果', exact: true });
        await readCurrent.waitFor();
        expect(await readCurrent.evaluate(el => el === document.activeElement)).toBe(true);
        expect(await review.getByRole('button', { name: /核对本次验收决定|按原决定重试/ }).count()).toBe(0);
        await page.evaluate(() => { window.readMode = 'offline'; });
        await readCurrent.press('Enter');
        await review.getByText('暂时无法读取当前成果。可在这里重试。', { exact: true }).waitFor();
        expect(await reason.isDisabled()).toBe(true);
        await page.evaluate(() => { window.readMode = 'changed-result'; });
        await readCurrent.press('Enter');
        await review.getByText(/拟验收的当前成果 · 合成：同一会话的新成果/u).waitFor();
        await review.getByText(/历史状态：/).waitFor();
        expect(await accept.count()).toBe(0);
        const newReason = review.getByRole('textbox', { name: '申请说明', exact: true });
        expect(await newReason.inputValue()).toBe('');
        const risk = review.getByRole('combobox', { name: '处理方式', exact: true });
        await risk.selectOption('important');
        await newReason.fill('合成：只申请验收新内容');
        await review.getByRole('button', { name: '登记待决定事项', exact: true }).press('Enter');
        await review.getByText('验收请求已保存。', { exact: true }).waitFor();
        const old = review.locator('article').filter({ hasText: oldBinding.resultSummary });
        await old.getByText(/历史状态：/).waitFor();
        const fresh = review.locator('article').filter({ hasText: '合成：同一会话的新成果' });
        await fresh.getByRole('button', { name: '记录验收通过', exact: true }).waitFor();
        const writes = await page.evaluate(() => ({ creates: window.creates, decisions: window.decisions }));
        expect(writes.creates).toHaveLength(1);
        expect(writes.creates[0].expectedResultDigest).toMatch(/^[a-f0-9]{64}$/u);
        expect(writes.creates[0].expectedResultDigest).not.toBe(oldBinding.resultDigest);
        expect(writes.decisions).toEqual([{ id: oldBinding.id, decision: 'accept', reason: '合成：对照记录通过' }]);
        expect((await page.evaluate(() => window.readSavedRequests()))[0]).toEqual(oldBinding);
        await page.close();
        continue;
      }
      await accept.press('Enter');
      await page.waitForFunction(() => window.releaseDecision);
      await page.clock.fastForward(15_100);
      const check = review.getByRole('button', { name: '核对本次验收决定', exact: true });
      await check.waitFor();
      expect(await accept.isDisabled()).toBe(true);
      expect(await reason.inputValue()).toBe('合成：对照记录通过');
      expect(await check.evaluate(el => document.activeElement === el)).toBe(true);
      const retry = review.getByRole('button', { name: '按原决定重试', exact: true });
      expect(await retry.count()).toBe(0);
      if (mode === 'changed') {
        await page.evaluate(() => window.commitOtherDecision());
        await check.press('Enter');
        await review.getByText(/其内容与本次提交不同/).waitFor();
        await review.getByText('已记录驳回', { exact: true }).waitFor();
        expect(await review.getByText('本次验收决定已核对。', { exact: true }).count()).toBe(0);
        expect(await retry.count()).toBe(0);
        expect(await page.evaluate(() => window.decisions.length)).toBe(1);
        await page.close();
        continue;
      }
      if (mode === 'pending') {
        await check.press('Enter');
        await review.getByText(/本次决定尚未记录/).waitFor();
        expect(await page.evaluate(() => window.decisions.length)).toBe(1);
        await retry.press('Enter');
        await review.getByText('本次验收决定已核对。', { exact: true }).waitFor();
        await expect.poll(() => page.evaluate(() => JSON.stringify(window.decisions[0]) === JSON.stringify(window.decisions[1]))).toBe(true);
        await page.evaluate(() => window.releaseDecision());
        expect(await page.evaluate(() => window.decisions.length)).toBe(2);
        await page.close();
        continue;
      }
      await page.evaluate(() => { window.readMode = 'offline'; });
      await check.press('Enter');
      await review.getByText(/暂时无法读取本次决定/).waitFor();
      await page.evaluate(() => { window.readMode = 'wrong-binding'; });
      await check.press('Enter');
      await review.getByText(/回执与本次决定的任务或成果绑定不一致/).waitFor();
      expect(await accept.isDisabled()).toBe(true);
      await page.evaluate(() => { window.readMode = 'matched'; });
      await check.press('Enter');
      await review.getByText('本次验收决定已核对。', { exact: true }).waitFor();
      await review.getByText('已记录接受', { exact: true }).waitFor();
      expect(await accept.count()).toBe(0);
      expect(await review.evaluate(el => document.activeElement === el)).toBe(true);
      const receipt = progress.getByRole('button', { name: '查看验收回执', exact: true });
      await review.getByRole('button', { name: '返回任务进展', exact: true }).press('Enter');
      expect(await receipt.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await progress.evaluate(el => el.closest('aside').scrollTop)).toBe(0);
      await receipt.press('Enter');
      expect(await review.evaluate(el => document.activeElement === el)).toBe(true);
      await page.evaluate(() => window.releaseDecision());
      expect(await page.evaluate(() => window.decisions.length)).toBe(1);
      if (mode === 'recorded') {
        await page.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
        const completed = deskTasks.getByRole('button', { name: /^已完成 \d+/u });
        const returned = deskTasks.getByRole('button', { name: /^复核内容互动记录.*已验收/u });
        await expect.poll(() => completed.getAttribute('aria-pressed')).toBe('true');
        await returned.and(page.locator(':focus')).waitFor();
        expect(await deskTasks.getByRole('listitem').count()).toBe(9);
        await deskTasks.getByRole('button', { name: /^待我处理 \d+/u }).press('Enter');
        await completed.press('Enter');
        expect(await returned.count()).toBe(0);
        expect(await deskTasks.getByRole('listitem').count()).toBe(8);
      }
      await management.press('Enter');
      await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
      await page.getByRole('heading', { name: '业务总览', exact: true }).waitFor();
      await page.close();
    }
  } finally { await browser.close(); }
}, 45_000);
