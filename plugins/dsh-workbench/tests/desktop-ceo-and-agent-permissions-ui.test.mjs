import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const styles = ['workbench.css', 'interface.css', 'desktop-settings.css', 'CeoControlledPatrolPanel.css', 'graph-canvas.css']
  .map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');

it('keeps current CEO follow-up above a busy timeline and returns to an older event', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(client), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { createFixtureAdapter } from '../preview/fixture.mjs';
      const fixture = createFixtureAdapter();
      fixture.getWorkspace().then(data => {
        const base = data.handoffs[0];
        const workflowCard = { ...data.cards.find(card => card.id === base.cardId), id: 'synthetic-workflow-card', title: '合成待复核业务卡' };
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        const workflowUpdated = new Date(yesterday);
        workflowUpdated.setHours(14, 20, 0, 0);
        const activeStep = { handoffId: 'daily-event-8', stepId: 'review-step', title: '第九条的交付步骤',
          status: 'submitted', attempt: 2, recordedAt: workflowUpdated.toISOString() };
        const result = { version: 1, source: 'owner', summary: '合成步骤交付结果' };
        const pendingAcceptance = { handoffId: 'daily-event-9', stepId: 'acceptance-step', stepTitle: '第十条的终验步骤',
          attempt: 2, reviewedAt: workflowUpdated.toISOString() };
        const review = { decision: 'accept', reviewedAt: pendingAcceptance.reviewedAt };
        const handoffs = Array.from({ length: 26 }, (_, i) => {
          const createdAt = new Date(yesterday);
          createdAt.setHours(12, i, 0, 0);
          const goal = '合成日报事件 ' + (i + 1);
          return { ...base, id: 'daily-event-' + i, requestId: 'daily-request-' + i, goal,
            cardId: i === 8 ? workflowCard.id : base.cardId, createdAt: createdAt.toISOString(),
            snapshot: { ...base.snapshot, goal, card: i === 8 ? { ...base.snapshot.card, id: workflowCard.id, title: workflowCard.title } : base.snapshot.card },
            execution: i === 8 ? { status: 'completed', result: { version: 1, summary: '合成协调结果' } }
              : { status: i === 0 ? 'failed' : 'pending' } };
        });
        const oldDate = new Date(yesterday);
        oldDate.setDate(oldDate.getDate() - 1);
        const oldGoal = '跨日期合成目标 ' + '正文'.repeat(55) + ' 末尾匹配词';
        handoffs.push({ ...base, id: 'daily-older-record', goal: oldGoal, createdAt: oldDate.toISOString(),
          snapshot: { ...base.snapshot, goal: oldGoal, card: { ...base.snapshot.card, title: '跨日期合成卡片' } },
          execution: { status: 'completed' } });
        createRoot(document.getElementById('root')).render(<Workbench adapter={{ ...fixture,
          getWorkspace: async () => ({ ...data, cards: [...data.cards, workflowCard], handoffs, goalWorkflowCapability: true,
            activeWorkflowSteps: [activeStep], pendingDeliveryAcceptances: [pendingAcceptance] }),
          getHandoff: async id => handoffs.find(task => task.id === id),
          getGoalWorkflow: async id => {
            if (id === activeStep.handoffId) return { handoffId: id, status: 'active',
              steps: [{ id: activeStep.stepId, title: activeStep.title, status: activeStep.status, attempt: activeStep.attempt,
                acceptance: '核对合成交付', result, attempts: [{ attempt: activeStep.attempt, result }] }] };
            if (id === pendingAcceptance.handoffId) return { handoffId: id, status: 'complete',
              steps: [{ id: pendingAcceptance.stepId, title: pendingAcceptance.stepTitle, status: 'accepted', attempt: pendingAcceptance.attempt,
                acceptance: '核对合成交付', result, review,
                attempts: [{ attempt: pendingAcceptance.attempt, result, review, resultDigest: 'a'.repeat(64) }] }] };
            return null;
          },
          recordGoalWorkflowDeliveryAcceptance() { throw new Error('navigation fixture must stay read-only'); },
        }} />);
      });
    ` }, bundle: true, write: false, format: 'iife', platform: 'browser', target: 'esnext', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 780, height: 660 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4000);
    const fixtureUrl = 'http://127.0.0.1/daily-report-pagination-fixture';
    await page.route('**/*', route => route.request().url() === fixtureUrl ? route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="zh"><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>',
    }) : route.abort());
    await page.goto(fixtureUrl);
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: bundle });
    await page.locator('.daily-report > summary').press('Enter');
    const report = page.getByRole('region', { name: 'CEO 日报内容' });
    const date = report.getByRole('combobox', { name: '日报日期' });
    await report.getByText('该日期暂无任务记录', { exact: true }).waitFor();
    const today = await date.inputValue();
    const latest = report.getByRole('button', { name: '查看最近有记录的日期', exact: true });
    await latest.press('Enter');
    await date.and(page.locator(':focus')).waitFor();
    expect(await date.inputValue()).not.toBe(today);
    expect(await date.locator('option:checked').innerText()).toMatch(/26 条记录$/u);
    expect(await date.locator('option').first().innerText()).toMatch(/今天，0 条记录/u);
    const events = report.locator('.daily-report-events article');
    expect(await events.count()).toBe(20);
    expect(await events.first().innerText()).toContain('合成日报事件 26');
    const queueBeforeDate = await report.evaluate(element => Array.from(element.children).filter(child => child.matches('details, .daily-report-day'))
      .map(child => child.querySelector('summary')?.textContent ?? child.getAttribute('aria-label')));
    expect(queueBeforeDate).toEqual(expect.arrayContaining(['当前待跟进 · 24 条', '待用户终验 · 1 项任务', '失败诊断 · 1 条', '日报记录']));
    expect(queueBeforeDate.indexOf('当前待跟进 · 24 条')).toBeLessThan(queueBeforeDate.indexOf('日报记录'));
    expect(queueBeforeDate.indexOf('失败诊断 · 1 条')).toBeLessThan(queueBeforeDate.indexOf('日报记录'));
    expect(await report.getByText('已显示 20 / 26 条', { exact: true }).getAttribute('role')).toBe('status');
    await report.getByRole('button', { name: '显示更早记录（剩余 6 条）' }).press('Enter');
    const older = events.nth(20).getByRole('button');
    await older.and(page.locator(':focus')).waitFor();
    expect(await older.getAttribute('aria-label')).toContain('合成日报事件 6');
    expect(await events.count()).toBe(26);
    await report.getByText('已显示 26 / 26 条', { exact: true }).waitFor();
    const selectedDate = await date.inputValue();
    const search = report.getByRole('textbox', { name: '跨日期查找', exact: true });
    await search.fill('末尾匹配词');
    await report.getByRole('status').filter({ hasText: '所有日期 · 找到 1 条匹配记录' }).waitFor();
    expect(await events.first().innerText()).toContain('末尾匹配词');
    await search.fill('跨日期合成卡片');
    await report.getByRole('status').filter({ hasText: '所有日期 · 找到 1 条匹配记录' }).waitFor();
    await search.fill('编号 daily-older-record');
    const matching = events.getByRole('button', { name: /跨日期合成目标.*编号 daily-older-record$/u });
    await matching.press('Enter');
    await page.getByRole('heading', { name: /^跨日期合成目标/u }).waitFor();
    await page.getByRole('button', { name: '返回 CEO 日报', exact: true }).press('Enter');
    await matching.and(page.locator(':focus')).waitFor();
    expect(await search.inputValue()).toBe('编号 daily-older-record');
    await search.fill('无匹配的查询');
    await report.getByText('没有匹配的记录', { exact: true }).waitFor();
    await report.getByRole('button', { name: '清除日报查找', exact: true }).press('Enter');
    await search.and(page.locator(':focus')).waitFor();
    expect(await date.inputValue()).toBe(selectedDate);
    expect(await events.count()).toBe(26);
    await older.press('Enter');
    await page.getByRole('heading', { name: '合成日报事件 6', exact: true }).waitFor();
    await page.getByRole('button', { name: '返回 CEO 日报', exact: true }).press('Enter');
    await older.and(page.locator(':focus')).waitFor();
    expect(await date.inputValue()).toBe(selectedDate);
    await report.getByRole('button', { name: '回到今天', exact: true }).press('Enter');
    await date.and(page.locator(':focus')).waitFor();
    expect(await date.inputValue()).toBe(today);
    await report.getByText('该日期暂无任务记录', { exact: true }).waitFor();
    await latest.press('Enter');
    expect(await date.inputValue()).toBe(selectedDate);
    expect(await events.count()).toBe(20);
    expect(await report.getByRole('group', { name: '日报记录' }).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await report.getByText('当前待跟进 · 24 条', { exact: true }).press('Enter');
    const workflow = report.locator('article').filter({ hasText: /交付待复核/u });
    await workflow.getByText('第九条的交付步骤 · 第 2 轮', { exact: true }).waitFor();
    await workflow.getByText(/^工作流更新 · /u).waitFor();
    expect(await workflow.getByText(/工作流更新.*14:20/u).count()).toBe(1);
    await workflow.getByRole('button', { name: /^查看协调结果：合成日报事件 9/u }).waitFor();
    const stepButton = workflow.getByRole('button', { name: /^查看待复核步骤：合成日报事件 9/u });
    await stepButton.press('Enter');
    const reviewStep = page.locator('[data-workflow-step]').filter({ has: page.getByRole('heading', { name: /第九条的交付步骤/u }) });
    const reviewControl = reviewStep.getByText('自行复核', { exact: true }).and(page.locator(':focus'));
    await reviewControl.waitFor();
    await reviewStep.getByText('核对合成交付', { exact: true }).waitFor();
    await page.getByRole('button', { name: '返回 CEO 日报', exact: true }).press('Enter');
    await stepButton.and(page.locator(':focus')).waitFor();
    expect(await date.inputValue()).toBe(selectedDate);
    await report.getByText('待用户终验 · 1 项任务', { exact: true }).press('Enter');
    const acceptanceButton = report.getByRole('button', { name: /^查看待终验任务：合成日报事件 10/u });
    await acceptanceButton.press('Enter');
    await page.getByText('确认接受本轮交付', { exact: true }).and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: '返回 CEO 日报', exact: true }).press('Enter');
    await acceptanceButton.and(page.locator(':focus')).waitFor();

    const nav = page.getByRole('navigation', { name: '工作台主导航', exact: true });
    await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
    await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
    const cards = page.locator('.overview-card-list');
    const cardAcceptance = cards.getByRole('button', { name: /^查看待终验：合成日报事件 10/u });
    await cardAcceptance.press('Enter');
    await page.getByText('确认接受本轮交付', { exact: true }).and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: '返回业务卡', exact: true }).press('Enter');
    await cardAcceptance.and(page.locator(':focus')).waitFor();

    await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
    const projectWorkflow = page.locator('.overview-project-list').getByRole('button', { name: /^查看工作流：合成日报事件 9/u });
    await projectWorkflow.press('Enter');
    await reviewControl.waitFor();
    await page.getByRole('button', { name: '返回业务卡', exact: true }).press('Enter');
    await projectWorkflow.and(page.locator(':focus')).waitFor();
    const projects = page.locator('.overview-project-list');
    await projects.getByRole('button', { name: /待终验交办/u }).press('Enter');
    const projectAcceptance = projects.locator('.overview-project-cycle').getByRole('button', { name: /^查看待终验：合成日报事件 10/u });
    await projectAcceptance.press('Enter');
    await page.getByText('确认接受本轮交付', { exact: true }).and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: '返回项目周期', exact: true }).press('Enter');
    await projectAcceptance.and(page.locator(':focus')).waitFor();
    await projects.getByRole('button', { name: /待跟进交办/u }).press('Enter');
    const cycleWorkflow = projects.locator('.overview-project-cycle').getByRole('button', { name: /^查看工作流：合成日报事件 9/u });
    await cycleWorkflow.press('Enter');
    await reviewControl.waitFor();
    await page.getByRole('button', { name: '返回项目周期', exact: true }).press('Enter');
    await cycleWorkflow.and(page.locator(':focus')).waitFor();
  } finally { await browser.close(); }
}, 12_000);

it('opens compact CEO panels and exposes Agent permission declarations directly from the editor', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(client), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { createFixtureAdapter } from '../preview/fixture.mjs';
      const fixture = createFixtureAdapter();
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      yesterday.setHours(12, 0, 0, 0);
      window.writes = [];
      window.manualPatrolCalls = 0;
      const recordWrite = name => async () => { window.writes.push(name); throw Error('unexpected action'); };
      const adapter = { ...fixture,
        getWorkspace: async () => {
          if (window.manualPatrolReadFailure) throw Error('synthetic refresh failed');
          const data = await fixture.getWorkspace();
          const hasHistory = location.hash === '#report-events';
          const handoffs = hasHistory ? data.handoffs.slice(0, 2).map((item, index) => ({
            ...item, goal: '合成日报任务 ' + (index + 1) + ' ' + 'unbroken'.repeat(80) + '\\n任务正文末尾',
            createdAt: yesterday.toISOString(),
            execution: { ...item.execution, completedAt: yesterday.toISOString() },
          })) : [];
          if (hasHistory) handoffs.push(...data.handoffs.filter(item => ['failed', 'queued_paused'].includes(item.execution.status)));
          return { ...data, handoffs, unassignedTargetHandoffCapability: true, ceoControlledPatrolCapability: true, archiveWorkspaceCapability: true,
            ...(hasHistory ? { goalWorkflowToolsCapability: true, unassignedTargets: [
              { id: 'synthetic-attribution-target', goal: '合成 CEO 待判断目标', cardId: null, status: 'pending_attribution' },
              ...(window.ceoGoalSaves?.length ? [{ id: 'same-text-target', requestId: 'different-request', goal: window.ceoGoalSaves[0].goal,
                cardId: null, status: 'pending_attribution' }] : []),
              ...(window.savedCeoGoal ? [window.savedCeoGoal] : []),
            ] } : {}),
            reviewRequests: hasHistory ? [{ id: 'synthetic-review', handoffId: handoffs[0].id, status: 'pending_user', risk: 'important', resultSummary: '合成验收请求摘要' }] : [],
            pendingDeliveryAcceptances: hasHistory ? [{ handoffId: handoffs[1].id, stepId: 'synthetic-step', attempt: 1, stepTitle: '合成终验环节' }] : [],
            ceoManualReviewHandoff: hasHistory ? handoffs[2] : null,
            ceoManualPatrol: window.savedManualPatrol ?? (hasHistory ? { generatedAt: yesterday.toISOString(), items: [
              { type: 'failed_handoff', handoffId: 'fixture-handoff-failed', goal: '合成快照中可打开的任务' },
              { type: 'failed_handoff', handoffId: 'fixture-handoff-unavailable', goal: '合成快照中无法读取的任务' },
            ] } : null),
            agents: data.agents.map((item, i) => i ? item : { ...item, name: '合成权限成员',
              archiveGrants: [{ path: '02-项目档案/合成项目', archiveBindingId: 'synthetic', operations: ['read'] }] }),
            archiveBindingId: 'synthetic' };
        },
        getArchiveLocation: async () => {
          if (window.holdArchiveLocation) await new Promise((resolve, reject) => { window.archiveLocationRead = { resolve, reject }; });
          return { root: 'synthetic-root', bindingId: 'synthetic', identityValid: !location.hash };
        },
        getArchiveOverview: async () => ({ suggestedLocation: null, sections: [] }),
        listArchiveEntries: async () => [],
        runCeoManualPatrol: async () => {
          window.manualPatrolCalls += 1;
          return new Promise((resolve, reject) => {
            window.finishManualPatrol = ({ rejectReceipt = false, failRefresh = false } = {}) => {
              window.savedManualPatrol = { id: 'synthetic-patrol-' + window.manualPatrolCalls, generatedAt: new Date().toISOString(),
                items: [{ type: 'failed_handoff', handoffId: 'fixture-handoff-failed', goal: '合成巡查确认结果' }], analysisHandoffId: 'fixture-handoff-failed' };
              window.manualPatrolReadFailure = failRefresh;
              if (rejectReceipt) reject(Error('synthetic receipt lost'));
              else resolve(window.savedManualPatrol);
            };
          });
        },
        getCeoControlledPatrolState: async () => ({ grants: [], occurrences: [], scheduleBinding: { enabled: false },
          lifecyclePatrol: { enabled: false, intervalMinutes: 60 } }),
        previewCeoControlledPatrolGrant: recordWrite('preview'),
        issueCeoControlledPatrolGrant: recordWrite('issue'),
        revokeCeoControlledPatrolGrant: recordWrite('revoke'),
        createCeoControlledSchedule: recordWrite('schedule'),
        disableCeoSchedule: recordWrite('disable'),
        configureCeoLifecyclePatrol: recordWrite('lifecycle'),
        saveUnassignedTarget: async (input) => {
          if (!window.allowCeoGoalSave) return recordWrite('target')();
          (window.ceoGoalSaves ??= []).push(input);
          return new Promise((resolve, reject) => {
            window.completeCeoGoalSave = ({ receiptLost = false } = {}) => {
              window.savedCeoGoal = { id: 'synthetic-ceo-target', requestId: input.requestId, goal: input.goal,
                cardId: null, status: 'pending_attribution' };
              if (receiptLost) reject(Error('合成保存回执未收到'));
              else resolve(window.savedCeoGoal);
            };
          });
        },
        updateUnassignedTargetCard: async (input) => {
          (window.targetCardSaves ??= []).push(input);
          return new Promise((resolve, reject) => {
            window.completeTargetCardSave = ({ rejectReceipt = false } = {}) => {
              if (rejectReceipt) reject(Error('合成关联回执未收到'));
              else resolve({ id: input.targetId, cardId: input.cardId, goal: window.ceoGoalSaves.at(-1).goal, status: 'pending_attribution' });
            };
          });
        },
        createUnassignedTargetHandoff: async (input) => {
          const data = await fixture.getWorkspace();
          const { cardId } = window.targetCardSaves.at(-1);
          const card = data.cards.find(item => item.id === cardId);
          const agent = data.agents.find(item => item.id === card.responsibleAgentId);
          const { goal } = window.ceoGoalSaves.at(-1);
          (window.targetHandoffRequests ??= []).push(input);
          window.createdTargetHandoff ??= { id: 'synthetic-ceo-handoff', goal, cardId, agentId: agent.id,
            createdAt: new Date().toISOString(), status: 'pending', execution: { status: 'pending' }, snapshot: { goal, card, agent } };
          return new Promise((resolve, reject) => {
            window.completeTargetHandoff = ({ receiptLost = false } = {}) => {
              if (receiptLost) reject(Error('合成交办回执未收到'));
              else resolve(window.createdTargetHandoff);
            };
          });
        },
        createUnassignedTargetAttributionHandoff: async (input) => {
          const data = await fixture.getWorkspace();
          const card = data.cards.find(item => item.id === 'dsh-workbench-default-card-v1-workbench');
          const agent = data.agents.find(item => item.id === card.responsibleAgentId);
          const goal = '合成 CEO 归属判断任务';
          (window.targetAttributionRequests ??= []).push(input);
          window.createdAttributionHandoff ??= { id: 'synthetic-attribution-handoff', goal, cardId: card.id, agentId: agent.id,
            createdAt: new Date().toISOString(), status: 'pending', execution: { status: 'pending' }, snapshot: { goal, card, agent } };
          return new Promise((resolve, reject) => {
            window.completeTargetAttribution = ({ receiptLost = false } = {}) => {
              if (receiptLost) reject(Error('合成归属任务回执未收到'));
              else resolve(window.createdAttributionHandoff);
            };
          });
        },
        executeHandoff: recordWrite('execute'),
        updateAgent: recordWrite('agent'),
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    ` }, bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 2560, height: 1080 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const fixtureUrl = 'http://127.0.0.1/agent-permissions-fixture';
    await page.route('**/*', route => route.request().url() === fixtureUrl ? route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="zh"><body style="margin:0;display:grid;grid-template-columns:240px minmax(0,1fr)"><aside aria-label="合成宿主侧栏"></aside><div id="root" style="height:100vh;min-width:0"></div></body></html>',
    }) : route.abort());
    await page.goto(fixtureUrl);
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: bundle });
    const nav = page.getByRole('navigation', { name: '工作台主导航', exact: true });
    const support = page.getByRole('region', { name: 'CEO 工作区' });
    const summaries = support.locator(':scope > details > summary');
    await summaries.last().waitFor();
    const geometry = await summaries.evaluateAll(items => items.map(item => {
      const { y, height } = item.getBoundingClientRect();
      return { y, height, titleY: item.querySelector('b')?.getBoundingClientRect().y };
    }));
    expect(geometry.length).toBe(3);
    expect(new Set(geometry.map(({ y, height, titleY }) => JSON.stringify([y, height, titleY]))).size, JSON.stringify(geometry)).toBe(1);
    expect(geometry[0].height).toBeLessThanOrEqual(60);
    const canvas = await page.locator('.overview-command-canvas').boundingBox();
    const dock = await support.boundingBox();
    expect(dock.x + dock.width / 2).toBeCloseTo(canvas.x + canvas.width / 2, 0);
    const inactiveColors = await summaries.evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor));
    expect(inactiveColors[0]).not.toBe(inactiveColors[1]);
    expect(inactiveColors[1]).toBe(inactiveColors[2]);
    expect(await support.locator('.overview-report-counts > span').allTextContents()).toEqual(['今日 0 条记录']);
    for (const [width, rows] of [[1366, 1], [1040, 1], [780, 3]]) {
      await page.setViewportSize({ width, height: 1080 });
      expect(await support.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect(await summaries.evaluateAll(items => new Set(items.map(item => item.getBoundingClientRect().y)).size)).toBe(rows);
    }
    await page.setViewportSize({ width: 780, height: 620 });
    const jump = page.getByRole('button', { name: '前往 CEO 工作区', exact: true });
    const intake = support.locator('.ceo-goal-intake > summary');
    const toolbar = support.getByRole('group', { name: 'CEO 工作区导航', exact: true });
    const backToOverview = toolbar.getByRole('button', { name: '返回业务总览', exact: true });
    expect(await toolbar.isVisible()).toBe(false);
    expect(await support.evaluate(node => node.getBoundingClientRect().bottom > innerHeight)).toBe(true);
    expect(await jump.getAttribute('aria-controls')).toBe(await support.getAttribute('id'));
    await jump.press('Enter');
    expect(await intake.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return node === document.activeElement && rect.top >= 0 && rect.bottom <= innerHeight && node.contains(hit);
    })).toBe(true);
    expect(await nav.getByRole('button', { name: '关系画布', exact: true }).getAttribute('aria-current')).toBe('page');
    await backToOverview.press('Enter');
    await jump.and(page.locator(':focus')).waitFor();
    await toolbar.waitFor({ state: 'hidden' });
    await jump.click();
    await intake.and(page.locator(':focus')).waitFor();
    await backToOverview.click();
    await jump.and(page.locator(':focus')).waitFor();
    await toolbar.waitFor({ state: 'hidden' });
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    const goalDraftInput = support.getByRole('textbox', { name: '交办目标', exact: true });
    await goalDraftInput.fill('合成的未提交交办目标');
    await toolbar.getByRole('button', { name: '前往 CEO 日报', exact: true }).press('Enter');
    const reportSummary = support.locator('.daily-report > summary');
    await reportSummary.and(page.locator(':focus')).waitFor();
    expect(await goalDraftInput.inputValue()).toBe('合成的未提交交办目标');
    await goalDraftInput.fill('');
    await intake.press('Space');
    await backToOverview.press('Enter');
    await jump.press('Enter');
    await reportSummary.and(page.locator(':focus')).waitFor();
    await reportSummary.press('Space');
    await backToOverview.press('Enter');
    await toolbar.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.writes)).toEqual([]);
    await page.setViewportSize({ width: 2560, height: 1080 });
    await support.locator('.ceo-goal-intake > summary').press('Enter');
    const intakeBody = support.locator('.overview-intake-body');
    const hintId = await intakeBody.getByText(/CEO 会判断业务归属和岗位/u).getAttribute('id');
    expect(hintId).toBeTruthy();
    expect(await intakeBody.getByRole('textbox', { name: '交办目标' }).getAttribute('aria-describedby')).toBe(hintId);
    expect(await intakeBody.locator('form').evaluate(el => {
      const edge = el.getBoundingClientRect().right;
      return Math.abs(edge - el.querySelector('button').getBoundingClientRect().right);
    })).toBeLessThanOrEqual(1);
    await support.locator('.daily-report > summary').press('Enter');
    await support.locator('.ceo-controlled-overview > summary').press('Enter');
    const report = support.getByRole('region', { name: 'CEO 日报内容' });
    const panelInset = (await support.boundingBox()).width - (await support.locator('.daily-report').boundingBox()).width;
    expect(panelInset).toBeGreaterThan(0);
    expect(panelInset).toBeLessThanOrEqual(12);
    const empty = report.getByText('该日期暂无任务记录', { exact: true }).locator('..');
    await empty.waitFor();
    expect(await report.getByRole('combobox', { name: '日报日期' }).isDisabled()).toBe(true);
    expect(await report.getByRole('button', { name: '查看最近有记录的日期', exact: true }).count()).toBe(0);
    expect(await empty.textContent()).toContain('创建任务后');
    expect(await report.getByRole('group', { name: '日报记录' }).getByRole('combobox', { name: '日报日期' }).count()).toBe(1);
    expect(await report.getByRole('group', { name: '日报记录' }).getByText('该日期暂无任务记录', { exact: true }).count()).toBe(1);
    expect(await report.evaluate(el => getComputedStyle(el).overflowY)).toBe('visible');
    expect((await empty.boundingBox()).height).toBeLessThan(100);
    const patrolFields = support.locator('.ceo-patrol-fields:visible');
    await expect.poll(() => patrolFields.count()).toBe(2);
    const fields = await patrolFields.all();
    await page.setViewportSize({ width: 1040, height: 620 });
    const zoomStyle = await page.addStyleTag({ content: '.workbench { zoom: 1.25; }' });
    await fields[1].evaluate(el => el.scrollIntoView({ block: 'center' }));
    expect(await toolbar.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const group = node.parentElement.getBoundingClientRect();
      return group.top < rect.top - 10 && rect.top >= 0 && rect.bottom <= innerHeight && node.scrollWidth <= node.clientWidth + 1;
    })).toBe(true);
    const followUpSummary = report.locator(':scope > details > summary').filter({ hasText: '当前待跟进' });
    expect(await followUpSummary.evaluate(node => {
      const workbench = node.closest('.workbench');
      const bar = node.closest('.overview-command-support').querySelector('.overview-support-toolbar');
      const offset = node.getBoundingClientRect().top - bar.getBoundingClientRect().bottom + 12;
      workbench.scrollBy({ top: offset / Number(getComputedStyle(workbench).zoom), behavior: 'instant' });
      const rect = node.getBoundingClientRect();
      const covered = bar.contains(document.elementFromPoint(rect.left + rect.width / 3, rect.top + 2));
      node.parentElement.nextElementSibling.querySelector(':scope > summary').focus({ preventScroll: true });
      return covered;
    })).toBe(true);
    await page.keyboard.press('Shift+Tab');
    await followUpSummary.and(page.locator(':focus')).waitFor();
    await expect.poll(() => followUpSummary.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const bar = node.closest('.overview-command-support').querySelector('.overview-support-toolbar').getBoundingClientRect();
      return document.activeElement === node && rect.top >= bar.bottom + 4;
    })).toBe(true);
    await toolbar.getByRole('button', { name: '前往受控巡查', exact: true }).press('Enter');
    const patrolSummary = support.locator('.ceo-controlled-overview > summary');
    await patrolSummary.and(page.locator(':focus')).waitFor();
    expect(await patrolSummary.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
    await backToOverview.press('Enter');
    await jump.and(page.locator(':focus')).waitFor();
    await zoomStyle.evaluate(node => node.remove());
    for (const [width, columns] of [[2560, 2], [1040, 2], [780, 1]]) {
      await page.setViewportSize({ width, height: 1080 });
      expect((await support.boundingBox()).width).toBeLessThanOrEqual(1216);
      for (const field of fields) {
        expect(await field.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(columns);
        expect(await field.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
    }
    const patrol = support.getByRole('region', { name: 'CEO 受控巡查', exact: true });
    expect(await patrol.getByRole('button', { name: '预览授权范围', exact: true }).isDisabled()).toBe(true);
    expect(await patrol.getByRole('button', { name: '创建并启用受控计划', exact: true }).isDisabled()).toBe(true);
    expect(await patrol.getByRole('checkbox', { name: /允许受限档案正文读取/ }).isChecked()).toBe(false);

    await page.getByRole('button', { name: 'Agent 设置', exact: true }).press('Enter');
    await page.getByRole('button', { name: '继续配置成员：合成权限成员' }).press('Enter');
    const editor = page.locator('.agent-management-editor');
    const permissions = editor.locator('summary').filter({ hasText: /^权限设置/ });
    expect(await permissions.innerText()).toContain('1 条目录声明');
    await permissions.press('Enter');
    const group = editor.getByRole('group', { name: '档案目录权限声明' });
    const directories = group.getByRole('textbox', { name: '档案子目录' });
    expect(await directories.inputValue()).toBe('02-项目档案/合成项目');
    expect(await group.getByRole('checkbox', { name: '读取', exact: true }).isChecked()).toBe(true);
    const addDirectory = group.getByRole('button', { name: '添加档案目录', exact: true });
    expect(await addDirectory.isEnabled()).toBe(true);
    await addDirectory.press('Enter');
    expect(await directories.count()).toBe(2);
    expect(await directories.last().evaluate(input => input === document.activeElement)).toBe(true);
    await group.getByRole('button', { name: '移除目录：第 2 项', exact: true }).press('Enter');
    expect(await directories.count()).toBe(1);
    expect(await directories.evaluate(input => input === document.activeElement)).toBe(true);
    await group.getByRole('button', { name: '移除目录：02-项目档案/合成项目', exact: true }).press('Enter');
    expect(await directories.count()).toBe(0);
    expect(await addDirectory.evaluate(button => button === document.activeElement)).toBe(true);
    await addDirectory.press('Enter');
    await editor.getByRole('button', { name: '取消', exact: true }).press('Enter');
    await editor.getByRole('button', { name: '放弃未保存修改' }).press('Enter');
    await page.setViewportSize({ width: 1040, height: 660 });
    await page.evaluate(() => { location.hash = '#unavailable'; });
    await nav.getByRole('button', { name: '关系画布', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Agent 设置', exact: true }).press('Enter');
    await page.getByRole('button', { name: '继续配置成员：合成权限成员' }).press('Enter');
    await permissions.press('Enter');
    expect(await group.getByRole('button', { name: '添加档案目录', exact: true }).isDisabled()).toBe(true);
    expect(await group.getByText(/暂无法确认档案目录可用/).isVisible()).toBe(true);
    const goToArchive = group.getByRole('button', { name: '打开协作档案设置', exact: true });
    await goToArchive.waitFor();
    const agentName = editor.getByRole('textbox', { name: '名称', exact: true });
    await agentName.fill('合成未保存成员');
    expect(await goToArchive.isDisabled()).toBe(true);
    await group.getByText('请先保存或放弃当前修改，再打开档案设置。', { exact: true }).waitFor();
    await agentName.fill('合成权限成员');
    expect(await goToArchive.isEnabled()).toBe(true);
    await page.evaluate(() => { window.holdArchiveLocation = true; });
    await goToArchive.press('Enter');
    const archive = page.getByRole('region', { name: '协作档案', exact: true });
    const archiveHeading = archive.getByRole('heading', { name: '协作档案', exact: true });
    await archive.getByRole('status').filter({ hasText: '正在检查档案位置' }).waitFor();
    await expect.poll(() => archiveHeading.evaluate(el => document.activeElement === el)).toBe(true);
    await page.waitForFunction(() => window.archiveLocationRead);
    await page.evaluate(() => {
      window.archiveLocationRead.reject(new Error('synthetic read failure'));
      window.archiveLocationRead = null;
    });
    const retryArchive = archive.getByRole('button', { name: '重新读取档案', exact: true });
    await retryArchive.waitFor();
    await expect.poll(() => retryArchive.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await retryArchive.evaluate(el => document.getElementById(el.getAttribute('aria-describedby'))?.textContent)).toContain('读取档案位置失败');
    await retryArchive.press('Enter');
    await page.waitForFunction(() => window.archiveLocationRead);
    await page.evaluate(() => {
      window.archiveLocationRead.resolve();
      window.archiveLocationRead = null;
      window.holdArchiveLocation = false;
    });
    const archiveLocation = page.locator('details.archive-settings > summary');
    await archiveLocation.waitFor();
    await expect.poll(() => archiveLocation.evaluate(node => ({
      opened: node.parentElement.open,
      active: document.activeElement?.tagName,
      ownsFocus: node === document.activeElement,
    }))).toMatchObject({ opened: true, ownsFocus: true });
    const recheck = archive.getByRole('button', { name: '重新检查档案位置', exact: true });
    await page.evaluate(() => { window.holdArchiveLocation = true; });
    await recheck.press('Enter');
    await page.waitForFunction(() => window.archiveLocationRead);
    await page.evaluate(() => {
      window.archiveLocationRead.reject(new Error('synthetic recheck failure'));
      window.archiveLocationRead = null;
    });
    await retryArchive.waitFor();
    expect(await recheck.count()).toBe(0);
    await expect.poll(() => retryArchive.evaluate(el => document.activeElement === el)).toBe(true);
    await retryArchive.press('Enter');
    await page.waitForFunction(() => window.archiveLocationRead);
    await page.evaluate(() => {
      window.holdArchiveLocation = false;
      window.archiveLocationRead.resolve();
      window.archiveLocationRead = null;
    });
    await recheck.waitFor();
    await expect.poll(() => recheck.evaluate(el => document.activeElement === el)).toBe(true);
    await page.getByRole('button', { name: 'Agent 设置', exact: true }).press('Enter');
    if (!await editor.isVisible()) await page.getByRole('button', { name: '继续配置成员：合成权限成员' }).press('Enter');
    if (!await group.isVisible()) await permissions.press('Enter');
    await page.evaluate(() => { window.holdArchiveLocation = true; });
    await goToArchive.press('Enter');
    await archive.getByRole('status').filter({ hasText: '正在检查档案位置' }).waitFor();
    const settingsTabs = page.getByRole('navigation', { name: '工作台设置页面' });
    const versionTab = settingsTabs.getByRole('button', { name: /^版本与更新/ });
    await versionTab.press('Enter');
    await page.waitForFunction(() => window.archiveLocationRead);
    await page.evaluate(() => { window.archiveLocationRead.resolve(); });
    await archiveLocation.waitFor({ state: 'attached' });
    expect(await archiveLocation.isVisible()).toBe(false);
    expect(await versionTab.getAttribute('aria-pressed')).toBe('true');
    expect(await versionTab.evaluate(el => document.activeElement === el)).toBe(true);
    const archiveTab = settingsTabs.getByRole('button', { name: /^协作档案/ });
    await archiveTab.press('Enter');
    await archiveLocation.waitFor();
    expect(await archiveLocation.evaluate(el => el.parentElement.open)).toBe(true);
    expect(await archiveTab.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await page.evaluate(() => window.writes)).toEqual([]);

    const historical = await browser.newPage({ viewport: { width: 720, height: 660 }, serviceWorkers: 'block' });
    historical.setDefaultTimeout(5000);
    await historical.route('**/*', route => route.request().url() === fixtureUrl ? route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="zh"><body style="margin:0;display:grid;grid-template-columns:240px minmax(0,1fr)"><aside></aside><div id="root" style="height:100vh;min-width:0"></div></body></html>',
    }) : route.abort());
    await historical.goto(fixtureUrl + '#report-events');
    await historical.addStyleTag({ content: styles });
    await historical.addScriptTag({ content: bundle });
    const historicalSupport = historical.getByRole('region', { name: 'CEO 工作区' });
    const historicalSummaries = historicalSupport.locator(':scope > details > summary');
    await historicalSummaries.last().waitFor();
    const counts = historicalSupport.locator('.overview-report-counts');
    expect(await counts.innerText()).toMatch(/待跟进\s+\d+\s+待终验\s+\d+\s+待决策\s+\d+/u);
    for (const [width, rows] of [[2560, 1], [1366, 1], [1040, 1], [780, 3]]) {
      await historical.setViewportSize({ width, height: 768 });
      expect(await historicalSummaries.evaluateAll(items => new Set(items.map(item => item.getBoundingClientRect().y)).size)).toBe(rows);
      const layout = await historicalSummaries.evaluateAll(items => items.map(item => {
        const title = item.querySelector('b').getBoundingClientRect();
        const box = item.getBoundingClientRect();
        return { titleInset: title.top - box.top, titleX: title.left - box.left, height: box.height, overflow: item.scrollWidth - item.clientWidth };
      }));
      expect(layout.every(item => item.overflow <= 1)).toBe(true);
      expect(new Set(layout.map(item => item.titleInset)).size).toBe(1);
      expect(new Set(layout.map(item => item.titleX)).size).toBe(1);
      if (rows === 1) expect(new Set(layout.map(item => item.height)).size).toBe(1);
    }
    await historical.setViewportSize({ width: 720, height: 660 });
    await historical.locator('.daily-report > summary').press('Enter');
    const history = historical.getByRole('region', { name: 'CEO 日报内容' });
    const date = history.getByRole('combobox', { name: '日报日期' });
    expect(await date.isEnabled()).toBe(true);
    await history.getByRole('button', { name: '查看最近有记录的日期', exact: true }).press('Enter');
    const reportEvents = history.locator('.daily-report-events');
    const task = reportEvents.getByRole('button', { name: /^查看任务：合成日报任务 2 .* · 执行结束 · .+/u });
    await task.waitFor();
    expect(await reportEvents.getByRole('button', { name: /^查看任务：合成日报任务 1 .* · 任务创建 · .+/u }).count()).toBe(1);
    expect(await reportEvents.locator('article').count()).toBe(4);
    expect(await reportEvents.getByText('任务正文末尾', { exact: false }).count()).toBe(0);
    expect(await reportEvents.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const originalDate = await date.inputValue();
    await task.press('Enter');
    const back = historical.getByRole('button', { name: '返回 CEO 日报', exact: true });
    await back.waitFor();
    const fullGoal = historical.getByText('完整任务目标', { exact: true });
    await fullGoal.press('Enter');
    const original = fullGoal.locator('..').locator('p');
    await original.waitFor();
    expect(await original.textContent()).toMatch(/^合成日报任务 2 .*任务正文末尾$/su);
    await back.press('Enter');
    await history.waitFor();
    expect(await date.inputValue()).toBe(originalDate);
    await historical.waitForFunction(() => document.activeElement?.getAttribute('aria-label')?.includes('合成日报任务 2'));
    expect(await task.evaluate(el => document.activeElement === el)).toBe(true);
    for (const [groupName, buttonName, opensReview] of [
      [/^当前待跟进/, /^查看任务：继续已批准的队列任务/],
      [/^待用户终验/, /^查看结果：合成日报任务 2/],
      [/^失败诊断/, /^查看任务：检查播放量变化/],
      [/^验收队列 ·/, /^查看复核记录：合成日报任务 1 .* · 任务编号末尾 /u, true],
      [/^最近检查结果/, /^查看任务：合成快照中可打开的任务/],
    ]) {
      const group = history.locator('details > summary').filter({ hasText: groupName });
      await group.press('Enter');
      const trigger = group.locator('..').getByRole('button', { name: buttonName });
      await trigger.press('Enter');
      if (opensReview) {
        await historical.locator('[id^="task-diagnostic-review-"]:focus').waitFor();
      }
      await back.press('Enter', { timeout: 2500 });
      await expect.poll(() => trigger.evaluate(el => document.activeElement === el)).toBe(true);
      if (opensReview) {
        const review = trigger.locator('..');
        expect(await review.evaluate(row => row.scrollWidth - row.clientWidth)).toBeLessThanOrEqual(1);
      }
      expect(await date.inputValue()).toBe(originalDate);
    }
    const manual = history.getByRole('button', { name: '打开 CEO 分析任务', exact: true });
    await manual.press('Enter');
    await back.press('Enter');
    await expect.poll(() => manual.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await date.inputValue()).toBe(originalDate);
    const unavailable = history.getByText('合成快照中无法读取的任务', { exact: false }).locator('..');
    expect(await unavailable.getByText('关联任务暂不可查看。', { exact: true }).isVisible()).toBe(true);
    expect(await unavailable.getByRole('button').count()).toBe(0);
    expect(await historical.evaluate(() => window.writes)).toEqual([]);
    const manualPatrol = history.getByRole('region', { name: '手动状态巡查' });
    expect(await manualPatrol.getByText(/CEO 分析任务 · 失败/).isVisible()).toBe(true);
    const runPatrol = manualPatrol.getByRole('button', { name: '立即巡查', exact: true });
    const retryPatrolRead = manualPatrol.getByRole('button', { name: '重新读取巡查状态', exact: true });
    await runPatrol.press('Enter');
    await manualPatrol.getByRole('status').filter({ hasText: '正在保存巡查快照' }).waitFor({ timeout: 2000 });
    expect(await runPatrol.isDisabled()).toBe(true);
    await historical.evaluate(() => window.finishManualPatrol({ failRefresh: true }));
    await manualPatrol.getByRole('status').filter({ hasText: '快照已保存，巡查状态暂未刷新' }).waitFor();
    expect(await history.getByText('失败任务：合成巡查确认结果', { exact: true }).isVisible()).toBe(true);
    expect(await runPatrol.isDisabled()).toBe(true);
    await historical.evaluate(() => { window.manualPatrolReadFailure = false; });
    await retryPatrolRead.press('Enter');
    await manualPatrol.getByRole('status').filter({ hasText: '巡查状态已更新' }).waitFor();
    expect(await runPatrol.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await historical.evaluate(() => window.manualPatrolCalls)).toBe(1);
    await runPatrol.press('Enter');
    await historical.waitForFunction(() => window.manualPatrolCalls === 2);
    await historical.evaluate(() => window.finishManualPatrol({ rejectReceipt: true }));
    await manualPatrol.getByRole('alert').filter({ hasText: '未能确认本次巡查是否完成' }).waitFor();
    expect(await runPatrol.isDisabled()).toBe(true);
    await retryPatrolRead.press('Enter');
    await manualPatrol.getByRole('status').filter({ hasText: '最近巡查状态已读取，本次巡查仍未确认' }).waitFor();
    expect(await historical.evaluate(() => window.manualPatrolCalls)).toBe(2);
    expect(await date.inputValue()).toBe(originalDate);
    await runPatrol.press('Enter');
    await historical.waitForFunction(() => window.manualPatrolCalls === 3);
    await historical.evaluate(() => window.finishManualPatrol());
    await manualPatrol.getByRole('status').filter({ hasText: '巡查快照已保存。' }).waitFor();

    await historical.evaluate(() => { window.allowCeoGoalSave = true; });
    await historicalSupport.locator('.ceo-goal-intake > summary').press('Enter');
    const goal = '合成 CEO 目标定位';
    const goalInput = historicalSupport.getByRole('textbox', { name: '交办目标', exact: true });
    await goalInput.fill(goal);
    const saveGoal = historicalSupport.getByRole('button', { name: '交给 CEO', exact: true });
    const saveProgress = historicalSupport.getByRole('status').filter({ hasText: '正在保存目标' });
    const saveFailure = historicalSupport.getByRole('alert').filter({ hasText: '暂未确认目标已保存' });
    const checkSave = historicalSupport.getByRole('button', { name: '核对本次保存', exact: true });
    const receipt = historicalSupport.getByRole('button', { name: '打开原交办', exact: true });
    const goalStatusRegion = await historicalSupport.locator('.ceo-goal-intake [role="status"]').elementHandle();
    const goalAlertRegion = await historicalSupport.locator('.ceo-goal-intake [role="alert"]').elementHandle();
    await historical.clock.install();
    await saveGoal.press('Enter');
    await saveProgress.waitFor();
    expect(await saveProgress.evaluate((node, region) => node === region, goalStatusRegion)).toBe(true);
    expect(await saveGoal.getAttribute('aria-disabled')).toBe('true');
    expect(await saveGoal.evaluate(button => button === document.activeElement)).toBe(true);
    await historical.keyboard.press('Enter');
    expect(await historical.evaluate(() => window.ceoGoalSaves.length)).toBe(1);
    await historical.clock.runFor(15_001);
    await saveFailure.waitFor();
    expect(await saveFailure.evaluate((node, region) => node === region, goalAlertRegion)).toBe(true);
    expect(await saveFailure.textContent()).toContain('超过 15 秒');
    expect(await goalInput.inputValue()).toBe(goal);
    expect(await receipt.count()).toBe(0);
    expect(await saveGoal.evaluate(button => button === document.activeElement)).toBe(true);
    await checkSave.press('Enter');
    await historicalSupport.getByRole('alert').filter({ hasText: '暂未查到本次目标' }).waitFor();
    expect(await historical.evaluate(() => window.ceoGoalSaves.length)).toBe(1);
    expect(await goalInput.inputValue()).toBe(goal);
    await saveGoal.press('Enter');
    await saveProgress.waitFor();
    expect(await saveFailure.count()).toBe(0);
    expect(await historical.evaluate(() => window.ceoGoalSaves)).toEqual([
      expect.objectContaining({ goal, requestId: expect.any(String) }),
      expect.objectContaining({ goal, requestId: expect.any(String) }),
    ]);
    expect(await historical.evaluate(() => window.ceoGoalSaves[0].requestId === window.ceoGoalSaves[1].requestId)).toBe(true);
    await historical.evaluate(() => window.completeCeoGoalSave({ receiptLost: true }));
    await saveFailure.waitFor();
    await checkSave.press('Enter');
    expect(await historical.evaluate(() => window.ceoGoalSaves.length)).toBe(2);
    await expect.poll(() => receipt.evaluate(button => button === document.activeElement)).toBe(true);
    const savedStatus = historicalSupport.getByRole('status').filter({ hasText: '目标已记录。' });
    expect(await savedStatus.evaluate((node, region) => node === region && !node.querySelector('button'), goalStatusRegion)).toBe(true);
    await historical.keyboard.press('Enter');
    const targets = historical.getByRole('region', { name: '目标归属记录' });
    const targetRow = targets.locator('#unassigned-target-synthetic-ceo-target');
    const attributionAction = targetRow.getByRole('button', { name: '请 CEO 判断项目归属', exact: true });
    await expect.poll(() => attributionAction.evaluate(control => control === document.activeElement)).toBe(true);
    await targetRow.getByText('我自己选项目', { exact: true }).press('Enter');
    const cardSelect = targetRow.getByRole('combobox', { name: `关联业务卡片：${goal}`, exact: true });
    await cardSelect.waitFor();

    const saveAssociation = targetRow.getByRole('button', { name: '确认业务卡片', exact: true });
    const createHandoff = targetRow.getByRole('button', { name: '创建交办', exact: true });
    const associationProgress = targetRow.getByRole('status').filter({ hasText: '正在保存关联' });
    const associationError = targetRow.getByRole('alert').filter({ hasText: '暂未确认关联已保存' });
    const rowStatusRegion = await targetRow.getByRole('status').elementHandle();
    const rowAlertRegion = await targetRow.getByRole('alert').elementHandle();
    expect(await createHandoff.count()).toBe(0);
    await cardSelect.selectOption('fixture-card-1');
    await saveAssociation.press('Enter');
    await associationProgress.waitFor();
    expect(await associationProgress.evaluate((node, region) => node === region, rowStatusRegion)).toBe(true);
    expect(await saveAssociation.evaluate(button => button === document.activeElement)).toBe(true);
    await historical.evaluate(() => window.completeTargetCardSave({ rejectReceipt: true }));
    await associationError.waitFor();
    expect(await associationError.evaluate((node, region) => node === region, rowAlertRegion)).toBe(true);
    expect(await cardSelect.inputValue()).toBe('fixture-card-1');
    expect(await saveAssociation.evaluate(button => button === document.activeElement)).toBe(true);
    await historical.keyboard.press('Enter');
    await associationProgress.waitFor();
    const association = { targetId: 'synthetic-ceo-target', cardId: 'fixture-card-1', expectedCardId: null };
    expect(await historical.evaluate(() => window.targetCardSaves)).toEqual([association, association]);
    await historical.evaluate(() => window.completeTargetCardSave());
    await targetRow.getByRole('status').filter({ hasText: '已选好业务卡片。可以创建交办。' }).waitFor();
    await targetRow.getByText(/^抖音账号内容增长.*负责人/u).waitFor();
    await expect.poll(() => createHandoff.evaluate(button => button === document.activeElement && !button.disabled)).toBe(true);
    const handoffProgress = targetRow.getByRole('status').filter({ hasText: '正在创建交办' });
    const handoffError = targetRow.getByRole('alert').filter({ hasText: '暂未确认交办已创建' });
    await historical.keyboard.press('Enter');
    await handoffProgress.waitFor();
    expect(await handoffProgress.evaluate((node, region) => node === region, rowStatusRegion)).toBe(true);
    expect(await createHandoff.getAttribute('aria-disabled')).toBe('true');
    expect(await createHandoff.evaluate(button => button === document.activeElement)).toBe(true);
    await historical.keyboard.press('Enter');
    expect(await historical.evaluate(() => window.targetHandoffRequests)).toEqual([{ targetId: association.targetId }]);
    await historical.evaluate(() => window.completeTargetHandoff({ receiptLost: true }));
    await handoffError.waitFor();
    expect(await createHandoff.evaluate(button => button === document.activeElement)).toBe(true);
    await historical.keyboard.press('Enter');
    await handoffProgress.waitFor();
    expect(await historical.evaluate(() => window.targetHandoffRequests)).toEqual([
      { targetId: association.targetId }, { targetId: association.targetId },
    ]);
    await historical.evaluate(() => window.completeTargetHandoff());
    await targetRow.getByRole('status').filter({ hasText: '交办已创建' }).waitFor();
    const openHandoff = targetRow.getByRole('button', { name: '打开任务', exact: true });
    await expect.poll(() => openHandoff.evaluate(button => document.activeElement === button)).toBe(true);
    await historical.keyboard.press('Enter');
    await historical.getByRole('heading', { name: goal, exact: true }).waitFor();
    await historical.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
    await historical.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
    const pending = targets.locator('summary').filter({ hasText: /待安排|尚未派发/u });
    await pending.waitFor();
    if (!(await pending.evaluate(control => control.parentElement.open))) await pending.press('Enter');
    await targets.getByRole('button', { name: /^合成 CEO 待判断目标/u }).press('Enter');
    const attributionRow = targets.getByRole('listitem').filter({ hasText: '合成 CEO 待判断目标' });
    const createAttribution = attributionRow.getByRole('button', { name: '请 CEO 判断项目归属', exact: true });
    const attributionProgress = attributionRow.getByRole('status').filter({ hasText: '正在创建 CEO 归属任务' });
    await createAttribution.press('Enter');
    await attributionProgress.waitFor();
    expect(await createAttribution.getAttribute('aria-disabled')).toBe('true');
    expect(await createAttribution.evaluate(button => button === document.activeElement)).toBe(true);
    await historical.evaluate(() => window.completeTargetAttribution({ receiptLost: true }));
    await attributionRow.getByRole('alert').filter({ hasText: '暂未确认 CEO 归属任务已创建' }).waitFor();
    await historical.keyboard.press('Enter');
    await attributionProgress.waitFor();
    expect(await historical.evaluate(() => window.targetAttributionRequests)).toEqual([
      { targetId: 'synthetic-attribution-target' }, { targetId: 'synthetic-attribution-target' },
    ]);
    await historical.evaluate(() => window.completeTargetAttribution());
    await attributionRow.getByRole('status').filter({ hasText: '已关联 CEO 归属任务，状态为待手动执行' }).waitFor();
    const openAttribution = attributionRow.getByRole('button', { name: '请 CEO 判断项目归属', exact: true });
    await expect.poll(() => openAttribution.evaluate(button => document.activeElement === button)).toBe(true);
    await historical.keyboard.press('Enter');
    await historical.getByRole('heading', { name: 'CEO 判断归属 · 合成 CEO 待判断目标', exact: true }).waitFor();
    expect(await historical.evaluate(() => window.writes)).toEqual([]);
  } finally { await browser.close(); }
}, 20000);
