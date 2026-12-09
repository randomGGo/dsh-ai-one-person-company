import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { beforeAll, expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const styles = ['workbench.css', 'interface.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');
const fixtures = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { Workbench } from './Workbench.jsx';
  import { createFixtureAdapter } from '../preview/fixture.mjs';
  const adapter = createFixtureAdapter();
  adapter.sharedBridge = Boolean(window.projectStatusFixtures);
  if (window.projectStatusFixtures === 'source') {
    adapter.operationsTrial = true;
    adapter.listOperationsAttentionVisibility = async () => [];
    adapter.listOperatingSourceAttention = async () => [{ id: 'source-review', cardId: 'fixture-card-1', source: 'github',
      severity: 'red', reason: 'github-project-traffic-access-denied', projectName: '内容运营试验', startedAt: '2026-11-30T10:00:00Z' }];
    adapter.listOperatingProjects = () => new Promise(resolve => {
      window.resolveSourceProfiles = () => resolve([{ cardId: 'fixture-card-1', capabilities: [{ capability: 'github', version: 2 }] }]);
    });
    adapter.getGitHubProjectBinding = async () => null;
    adapter.listGitHubProjectSources = async () => [];
  }
  const save = adapter.saveProjectProgress;
  const recoveredVideo = window.projectStatusFixtures === 'video-archive-return';
  const videoReturn = window.projectStatusFixtures === 'video-return' || recoveredVideo;
  const stableProgress = window.projectStatusFixtures === 'stable-progress' || videoReturn;
  if (videoReturn) adapter.videoEditing = { getTaskState: async () => ({}) };
  const seedProgress = stableProgress && Promise.all(['a', 'b'].map(async (suffix, index) => {
    const projectCardId = 'stable-progress-' + suffix;
    await adapter.saveCard({ id: projectCardId, title: '隔离项目卡 ' + suffix, projectName: '隔离同名项目' });
    await save({ projectName: '隔离同名项目', projectCardId, checkDate: '2026-12-0' + (index + 2),
      lastProgressDate: null, lastProgressNote: '', businessStatus: 'normal', statusReason: '' });
  }));
  if (stableProgress) {
    if (typeof crypto.randomUUID !== 'function') crypto.randomUUID = () => 'e7d0fc7a-9939-4ed4-af26-c738bd32bc84';
    adapter.listOperatingProjects = async () => {
      await seedProgress;
      return ['a', 'b'].map(suffix => ({ cardId: 'stable-progress-' + suffix, registered: true, capabilities: [] }));
    };
    adapter.createOperatingProject = async ({ name }) => ({ card: await adapter.saveCard({
      id: 'stable-progress-new', title: name, projectName: name,
    }) });
  }
  const read = adapter.getWorkspace;
  window.progressWrites = [];
  window.changeProgressElsewhere = async (patch) => {
    const current = (await read()).projectProgress.find(item => item.projectName === '内容运营试验');
    return save({ ...current, ...patch });
  };
  adapter.getWorkspace = async () => {
    if (window.progressReadOffline) throw Error('fixture read failed');
    await seedProgress;
    const data = await read();
    if (stableProgress) {
      const ids = ['stable-progress-a', 'stable-progress-b'];
      if (!videoReturn) return { ...data, registeredProjectCardIds: ids };
      const base = data.handoffs[0];
      const handoffs = ids.map((cardId, index) => {
        const card = data.cards.find(item => item.id === cardId);
        const goal = index === 0 ? '剪辑合成项目 甲 的口播' : '按已确认的 A 版交付';
        return { ...base, id: 'synthetic-video-' + cardId, cardId, goal, execution: { status: 'pending' },
          snapshot: { ...base.snapshot, goal, card: { ...base.snapshot.card, id: card.id, title: card.title, projectName: card.projectName },
            ...(recoveredVideo && index === 1 ? { archiveRecovery: { operatingVideo: true,
              checkpoint: { stage: '上次已核对画面', nextStep: '从断点继续' } } } : {}) } };
      });
      const video = handoffs[1];
      return { ...data, registeredProjectCardIds: ids, handoffs, unassignedTargets: recoveredVideo ? [] : [
        { id: 'synthetic-video-target', goal: video.goal, handoffId: video.id, cardId: video.cardId, ceoPlanApplied: true, operatingVideo: true },
      ] };
    }
    if (!window.projectStatusFixtures || window.projectStatusFixtures === 'source') return data;
    if (window.projectStatusFixtures === 'brief') return { ...data, reviewRequests: [{
      id: 'brief-user-review', handoffId: 'fixture-handoff-completed-user-review', status: 'pending_user', risk: 'important',
      rationale: '合成待验收记录', createdAt: '2026-11-03T11:00:00Z', resultBinding: 'current',
    }] };
    if (window.projectStatusFixtures === 'card-return') {
      const base = data.handoffs[0];
      const card = { ...data.cards.find(card => card.id === base.cardId), title: '隔离交办返位卡', projectName: '隔离交办返位项目' };
      const priorStatus = window.cardReturnRefresh === 'completed' ? 'completed' : 'interrupted';
      const handoff = (id, goal, createdAt, status) => ({ ...base, id, requestId: id + '-request', goal, createdAt,
        snapshot: { ...base.snapshot, goal, card: { ...base.snapshot.card, title: card.title } }, execution: { status } });
      return { ...data, cards: [card], handoffs: [
        handoff('newer-summary', '后来的普通交办', '2026-11-21T10:00:00Z', 'pending'),
        ...(window.cardReturnRefresh === 'removed' ? [] : [handoff('original-summary', '刚看过的交办', '2026-11-20T10:00:00Z', priorStatus)]),
      ] };
    }
    const failed = data.handoffs.find(item => item.id === 'fixture-handoff-failed');
    const recent = new Date();
    recent.setDate(recent.getDate() - 1);
    const recentAt = recent.toISOString();
    const recentTask = (id, goal, status) => ({ ...failed, id, goal, createdAt: recentAt, execution: { status } });
    const olderWorkflow = { ...recentTask('older-workflow', '近期开启复核的旧交办', 'pending'), createdAt: '2025-01-05T12:00:00Z' };
    return { ...data,
      cards: [...data.cards, { ...data.cards[0], id: 'other-project-card', projectName: '隔离的其他项目' }],
      activeWorkflowSteps: [...(data.activeWorkflowSteps ?? []), { handoffId: olderWorkflow.id, stepId: 'review-step', status: 'submitted', title: '核对成果', recordedAt: recentAt }],
      handoffs: [
        ...data.handoffs.flatMap(item => {
          if (item !== failed) return [item];
          if (window.projectReturnRefresh === 'removed') return [];
          const status = window.projectReturnRefresh === 'completed' ? 'completed' : 'failed';
          return [{ ...item, status, createdAt: '2025-01-05T12:00:00Z',
            execution: { ...item.execution, status, startedAt: null, completedAt: '2025-01-05T12:01:00Z' } }];
        }),
        { ...failed, id: 'undated-project-failure', goal: '没有时间的失败', createdAt: null,
          execution: { ...failed.execution, startedAt: null, completedAt: null } },
        { ...failed, id: 'other-project-failure', goal: '隔离项目的失败', cardId: 'other-project-card' },
        olderWorkflow,
        recentTask('active-project-task', '合成执行中交办', 'running'),
        recentTask('queued-project-task', '合成排队交办', 'queued'),
        ...Array.from({ length: 13 }, (_, i) => recentTask('completed-project-' + i, '合成完成交办 ' + i, 'completed')),
      ],
    };
  };
  adapter.saveProjectProgress = async input => {
    window.progressWrites.push(input);
    if (!window.progressHold) return save(input);
    const saved = window.progressHold === 'committed' ? await save(input) : undefined;
    return new Promise(resolve => { window.releaseProgressReply = () => resolve(saved); });
  };
  createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
`;
let bundle;
beforeAll(async () => {
  bundle = (await build({ stdin: { contents: fixtures, resolveDir: fileURLToPath(client), loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
});

async function withProjectView(test, projectStatusFixtures = false) {
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 640 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(3000);
    await page.route('**/*', route => route.abort());
    await page.clock.install({ time: new Date('2026-12-01T12:00:00Z') });
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>');
    await page.addStyleTag({ content: styles });
    await page.evaluate(value => { window.projectStatusFixtures = value; }, projectStatusFixtures);
    await page.addScriptTag({ content: bundle });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: '项目总览', exact: true }).press('Enter');
    await test(page);
  } finally { await browser.close(); }
}

function withProjectEditor(test) {
  return withProjectView(async (page) => {
    const trigger = page.getByRole('button', { name: '编辑项目记录：内容运营试验', exact: true });
    await trigger.press('Enter');
    const form = page.getByRole('region', { name: '编辑项目进展', exact: true });
    const checkDate = form.getByLabel('检查日', { exact: true });
    const submit = form.getByRole('button', { name: '保存记录', exact: true });
    await test({ page, trigger, form, checkDate, submit });
  });
}

it('edits and reconciles only the selected same-name project', () => withProjectView(async page => {
  const projectA = page.locator('[data-operating-card="stable-progress-a"]');
  const projectB = page.locator('[data-operating-card="stable-progress-b"]');
  const action = project => project.getByRole('button', { name: '编辑项目记录：隔离同名项目' });
  await projectA.getByText('检查日 · 2026-12-02', { exact: true }).waitFor();
  await projectB.getByText('检查日 · 2026-12-03', { exact: true }).waitFor();
  await action(projectA).press('Enter');
  const form = page.getByRole('region', { name: '编辑项目进展' });
  await form.getByLabel('检查日', { exact: true }).fill('2026-12-04');
  expect(await action(projectB).isDisabled()).toBe(true);
  await page.evaluate(() => { window.progressHold = 'committed'; });
  await form.getByRole('button', { name: '保存记录', exact: true }).press('Enter');
  await page.waitForFunction(() => typeof window.releaseProgressReply === 'function');
  await page.clock.fastForward(15_100);
  await form.getByRole('button', { name: '核对保存结果', exact: true }).press('Enter');
  await form.waitFor({ state: 'hidden' });
  expect(await page.evaluate(() => window.progressWrites.map(input => input.projectCardId))).toEqual(['stable-progress-a']);
  await projectA.getByText('检查日 · 2026-12-04', { exact: true }).waitFor();
  await projectB.getByText('检查日 · 2026-12-03', { exact: true }).waitFor();
}, 'stable-progress'));

it('keeps a same-name project created from a direction page separate without refreshing', () => withProjectView(async page => {
  const nav = page.getByRole('navigation', { name: '工作台主导航' });
  await nav.getByRole('button', { name: '日常办公', exact: true }).press('Enter');
  const direction = page.getByRole('region', { name: '日常办公项目与任务' });
  await direction.getByText('新建项目', { exact: true }).press('Enter');
  await direction.getByLabel('项目名称', { exact: true }).fill('隔离同名项目');
  await direction.getByRole('button', { name: '创建项目', exact: true }).press('Enter');
  const newOption = direction.locator('option[value="stable-progress-new"]');
  await newOption.waitFor({ state: 'attached' });
  const projects = newOption.locator('..');
  expect(await projects.inputValue()).toBe('stable-progress-new');
  expect(await newOption.textContent()).toContain('隔离同名项目 · 编号 stable-progress-new');
  await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
  const added = page.locator('[data-operating-card="stable-progress-new"]');
  await added.getByText('编号 stable-progress-new', { exact: false }).waitFor();
  await added.getByRole('button', { name: '编辑项目记录：隔离同名项目', exact: true }).press('Enter');
  await page.getByRole('region', { name: '编辑项目进展' }).waitFor();
}, 'stable-progress'));

it.each(['video-return', 'video-archive-return'])('opens the original video task for the selected same-name project (%s)', fixture => withProjectView(async page => {
  const nav = page.getByRole('navigation', { name: '工作台主导航' });
  await nav.getByRole('button', { name: '视频剪辑', exact: true }).press('Enter');
  const direction = page.getByRole('region', { name: '视频剪辑项目与任务' });
  const project = direction.getByRole('combobox', { name: '项目', exact: true });
  await project.selectOption('stable-progress-b');
  const tasks = direction.getByRole('region', { name: '视频原任务', exact: true });
  const original = tasks.getByRole('button', { name: '按已确认的 A 版交付', exact: true });
  await original.waitFor();
  expect(await tasks.getByRole('button', { name: '剪辑合成项目 甲 的口播', exact: true }).count()).toBe(0);
  await original.press('Enter');
  const detail = page.getByRole('complementary', { name: '业务卡片详情' });
  await detail.getByRole('heading', { name: '按已确认的 A 版交付', exact: true }).waitFor();
  await detail.getByText('视频剪辑与 MP4 成片', { exact: true }).waitFor();
  if (fixture === 'video-archive-return') {
    await detail.getByText('请在视频剪辑中重新选择本机素材和输出目录', { exact: false }).waitFor();
    expect(await detail.getByRole('button', { name: '设置当前续作模型' }).count()).toBe(0);
  }
  await detail.getByRole('button', { name: '返回视频剪辑', exact: true }).press('Enter');
  await original.and(page.locator(':focus')).waitFor();
  expect(await project.inputValue()).toBe('stable-progress-b');
}, fixture));

it('ends the wait, retains the project draft through a read fault, and reconciles one committed save', () => withProjectEditor(async ({ page, trigger, form, checkDate, submit }) => {
  await checkDate.fill('2026-12-02');
  await page.evaluate(() => { window.progressHold = 'committed'; });
  await submit.press('Enter');
  await page.waitForFunction(() => typeof window.releaseProgressReply === 'function');
  await page.clock.fastForward(15_100);
  const verify = form.getByRole('button', { name: '核对保存结果', exact: true });
  await verify.waitFor();
  await expect.poll(() => verify.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await checkDate.inputValue()).toBe('2026-12-02');
  expect(await submit.isDisabled()).toBe(true);

  await page.evaluate(() => { window.progressReadOffline = true; });
  await verify.press('Enter');
  await form.getByText('暂时无法读取此项目的进展。草稿已保留，可以重试。', { exact: true }).waitFor();
  expect(await checkDate.inputValue()).toBe('2026-12-02');
  await page.evaluate(async () => { window.progressReadOffline = false; await window.changeProgressElsewhere({ businessStatus: 'paused', statusReason: '独立状态更新' }); });
  await verify.press('Enter');
  await form.waitFor({ state: 'hidden' });
  await expect.poll(() => trigger.evaluate(el => el === document.activeElement)).toBe(true);
  await page.evaluate(() => window.releaseProgressReply());
  expect(await page.evaluate(() => window.progressWrites.length)).toBe(1);
  await page.getByText('独立状态更新', { exact: true }).waitFor();
}), 20_000);

it('opens actionable project counts across all dates and returns to the original date range', () => withProjectView(async (page) => {
  const search = page.getByRole('searchbox', { name: '查找项目', exact: true });
  const resultsId = await search.getAttribute('aria-controls');
  expect(resultsId).toBeTruthy();
  const results = page.locator(`[id="${resultsId}"]`);
  const projectGeometry = () => results.evaluate(el => {
    const [first, second] = [...el.querySelectorAll(':scope > .overview-project')].map(project => project.getBoundingClientRect());
    const task = el.querySelector('.workspace-card-task:has(.workspace-card-task-action)');
    const goal = task.querySelector('.workspace-card-task-goal').getBoundingClientRect();
    const action = task.querySelector('.workspace-card-task-action').getBoundingClientRect();
    return {
      projectsSideBySide: second.left >= first.right,
      goalFullWidth: Math.abs(goal.width - task.clientWidth) < 2,
      buttonBelowGoal: action.top >= goal.bottom,
      horizontalOverflow: el.scrollWidth - el.clientWidth,
    };
  });
  await page.setViewportSize({ width: 1680, height: 900 });
  expect(await projectGeometry()).toEqual({ projectsSideBySide: true, goalFullWidth: true, buttonBelowGoal: true, horizontalOverflow: 0 });
  await page.setViewportSize({ width: 900, height: 720 });
  expect(await projectGeometry()).toEqual({ projectsSideBySide: false, goalFullWidth: true, buttonBelowGoal: true, horizontalOverflow: 0 });
  await search.fill('没有匹配的合成项目');
  await results.getByText('没有匹配的项目或卡片', { exact: true }).waitFor();
  const clearSearch = page.getByRole('button', { name: '清除搜索', exact: true });
  expect(await clearSearch.getAttribute('aria-controls')).toBe(resultsId);
  await clearSearch.press('Enter');
  await search.and(page.locator(':focus')).waitFor();
  await search.fill('内容运营试验');
  const project = page.locator('.overview-project').filter({ has: page.getByRole('heading', { name: '内容运营试验', exact: true }) });
  const cycle = project.locator('.overview-project-cycle');
  const summary = cycle.locator('summary');
  await summary.press('Enter');
  await cycle.getByRole('combobox', { name: '记录范围' }).selectOption('30');
  await expect.poll(() => cycle.getByText('检查播放量变化', { exact: true }).count()).toBe(0);
  await cycle.getByRole('button', { name: /^显示更多交办/u }).press('Enter');
  const dateRowCount = await cycle.locator('.workspace-task-row').count();
  expect(dateRowCount).toBeGreaterThan(12);
  await cycle.getByRole('button', { name: /^查看工作流：近期开启复核的旧交办.*工作流更新/u }).waitFor();
  for (const [label, task] of [['执行中', '合成执行中交办'], ['系统排队', '合成排队交办'], ['已完成', '合成完成交办 0']]) {
    const shortcut = project.getByRole('button', { name: new RegExp('^查看项目「内容运营试验」的' + label + '交办') });
    await shortcut.press('Enter');
    await cycle.getByRole('heading', { name: new RegExp('^' + label + '交办') }).waitFor();
    expect(await shortcut.getAttribute('aria-pressed')).toBe('true');
    await cycle.getByText(task, { exact: true }).waitFor();
    await cycle.getByRole('button', { name: '返回按日期查看' }).press('Enter');
    expect(await cycle.locator('.workspace-task-row').count()).toBe(dateRowCount);
  }
  const failed = project.getByRole('button', { name: '查看项目「内容运营试验」的失败交办（2 条）', exact: true });
  await failed.press('Enter');
  const heading = cycle.getByRole('heading', { name: '失败交办 · 2 条' });
  await expect.poll(() => heading.evaluate(el => el === document.activeElement)).toBe(true);
  await cycle.getByText('不限日期', { exact: true }).waitFor();
  expect(await failed.getAttribute('aria-pressed')).toBe('true');
  expect(await cycle.locator('.workspace-task-row').count()).toBe(2);
  await cycle.getByText('没有时间的失败', { exact: true }).waitFor();
  await cycle.getByText(/时间未记录/).waitFor();
  expect(await cycle.getByText('隔离项目的失败', { exact: true }).count()).toBe(0);
  const original = cycle.getByRole('button', { name: /^查看交办：检查播放量变化/ });
  await original.press('Enter');
  await page.getByRole('button', { name: '返回项目周期' }).press('Enter');
  await expect.poll(() => original.evaluate(el => el === document.activeElement)).toBe(true);
  await cycle.getByRole('button', { name: '返回按日期查看' }).press('Enter');
  expect(await cycle.getByRole('combobox', { name: '记录范围' }).inputValue()).toBe('30');
  expect(await search.inputValue()).toBe('内容运营试验');
  expect(await failed.getAttribute('aria-pressed')).toBe('false');
}, true), 20_000);

it('opens the priority task and latest evidence directly from a project brief', () => withProjectView(async page => {
  const project = page.locator('.overview-project').filter({ has: page.getByRole('heading', { name: '内容运营试验', exact: true }) });
  const brief = project.getByRole('region', { name: '内容运营试验项目简报' });
  await brief.getByText(/待处理/).waitFor();
  await brief.getByText(/待你验收.*复核内容互动记录/).waitFor();
  const task = brief.getByRole('button', { name: '打开待办' });
  await task.press('Enter');
  const detail = page.locator('.detail-panel');
  await detail.getByRole('heading', { name: '复核内容互动记录', exact: true }).waitFor();
  await detail.getByRole('region', { name: '成果与验收', exact: true }).getByText(/发布说明清单已整理/).waitFor();
  await page.getByRole('button', { name: '返回项目周期', exact: true }).press('Enter');
  await expect.poll(() => task.evaluate(button => button === document.activeElement)).toBe(true);

  const evidence = brief.getByRole('button', { name: '查看成果证据' });
  await evidence.press('Enter');
  const review = detail.getByRole('region', { name: '成果与验收', exact: true });
  await review.getByText(/合成记录：本期增加 1,280 次播放。/).waitFor();
  await expect.poll(() => review.evaluate(element => element === document.activeElement || element.contains(document.activeElement))).toBe(true);
  await page.getByRole('button', { name: '返回项目周期', exact: true }).press('Enter');
  await expect.poll(() => evidence.evaluate(button => button === document.activeElement)).toBe(true);
}, 'brief'), 20_000);

it('opens the matching source issue from important information and reaches the original module', () => withProjectView(async page => {
  const nav = page.getByRole('navigation', { name: '工作台主导航' });
  await nav.getByRole('button', { name: '交办', exact: true }).press('Enter');
  const warning = page.getByRole('region', { name: '重要信息', exact: true });
  await warning.getByRole('button', { name: '打开原项目', exact: true }).press('Enter');
  const issue = page.locator('[data-operating-card="fixture-card-1"] [data-issue-id="source-review"]');
  const detail = issue.getByText('查看影响和处理方法', { exact: true });
  await detail.and(page.locator(':focus')).waitFor();
  await issue.getByText(/核对 GitHub CLI 登录账号/).last().waitFor();
  await issue.getByRole('button', { name: /定位GitHub处理入口/ }).press('Enter');
  await page.waitForFunction(() => typeof window.resolveSourceProfiles === 'function');
  await page.evaluate(() => window.resolveSourceProfiles());
  const source = page.locator('[data-operating-card="fixture-card-1"] [data-operating-source="github"]');
  await source.and(page.locator(':focus')).waitFor();
  await source.getByRole('region', { name: 'GitHub 项目观察', exact: true }).waitFor();
}, 'source'), 20_000);

it('explicitly retries the original project input after a read finds no matching write', () => withProjectEditor(async ({ page, form, checkDate, submit }) => {
  await checkDate.fill('2026-12-03');
  await page.evaluate(() => { window.progressHold = 'not-committed'; });
  await submit.press('Enter');
  await page.waitForFunction(() => typeof window.releaseProgressReply === 'function');
  await page.clock.fastForward(15_100);
  await form.getByRole('button', { name: '核对保存结果', exact: true }).press('Enter');
  const retry = form.getByRole('button', { name: '重试原保存', exact: true });
  await retry.waitFor();
  expect(await checkDate.inputValue()).toBe('2026-12-03');
  expect(await page.evaluate(() => window.progressWrites.length)).toBe(1);
  await page.evaluate(() => { window.progressHold = undefined; });
  await retry.press('Enter');
  await form.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.releaseProgressReply());
  const writes = await page.evaluate(() => window.progressWrites);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
}), 20_000);

it.each([
  ['采用当前值', 'blocked', '较新的阻塞原因'],
  ['保留草稿值', 'paused', '草稿中的暂停原因'],
])('resolves project conflict through %s while keeping an independent date', (choice, status, reason) => withProjectEditor(async ({ page, form, checkDate, submit }) => {
  await checkDate.fill('2026-12-04');
  const stateField = form.getByLabel('当前业务状态');
  const reasonField = form.getByLabel('状态原因（可选）');
  await stateField.selectOption('paused');
  await reasonField.fill('草稿中的暂停原因');
  await page.evaluate(() => window.changeProgressElsewhere({ businessStatus: 'blocked', statusReason: '较新的阻塞原因' }));
  await submit.press('Enter');
  const read = form.getByRole('button', { name: '读取当前进展', exact: true });
  await read.waitFor();
  await expect.poll(() => read.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await reasonField.inputValue()).toBe('草稿中的暂停原因');
  await read.press('Enter');
  await form.getByText('当前 · 阻塞 · 较新的阻塞原因', { exact: true }).waitFor();
  await form.getByText('草稿 · 暂停 · 草稿中的暂停原因', { exact: true }).waitFor();
  await form.getByRole('button', { name: choice, exact: true }).press('Enter');
  await expect.poll(() => checkDate.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await checkDate.inputValue()).toBe('2026-12-04');
  expect(await stateField.inputValue()).toBe(status);
  expect(await reasonField.inputValue()).toBe(reason);
  expect(await page.evaluate(() => window.progressWrites.length)).toBe(1);
  await submit.press('Enter');
  await form.waitFor({ state: 'hidden' });
  const writes = await page.evaluate(() => window.progressWrites);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ checkDate: '2026-12-04', businessStatus: status, statusReason: reason,
    baseline: { businessStatus: 'blocked', statusReason: '较新的阻塞原因' } });
}), 20_000);

it('returns a project-cycle task to its original control and keeps the search and date range', () => withProjectView(async (page) => {
  const search = page.getByRole('searchbox', { name: '查找项目', exact: true });
  await search.fill('内容运营试验');
  const project = page.locator('.overview-project').filter({ has: page.getByRole('heading', { name: '内容运营试验', exact: true }) });
  const cycle = project.locator('.overview-project-cycle');
  await cycle.locator('summary').press('Enter');
  await expect.poll(() => cycle.evaluate(el => el.open)).toBe(true);
  const range = cycle.getByRole('combobox', { name: /记录范围/u });
  await range.selectOption('30');
  const activity = cycle.getByRole('button', { name: /^查看交办：复核内容互动记录 · / });
  await activity.press('Enter');
  const back = page.getByRole('button', { name: '返回项目周期', exact: true });
  await back.press('Enter');
  await expect.poll(() => activity.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await range.inputValue()).toBe('30');
  expect(await search.inputValue()).toBe('内容运营试验');
}), 20_000);

it('keeps a return path when a refreshed task leaves the project filter', () => withProjectView(async (page) => {
  const search = page.getByRole('searchbox', { name: '查找项目', exact: true });
  await search.fill('内容运营试验');
  const project = page.locator('.overview-project').filter({ has: page.getByRole('heading', { name: '内容运营试验', exact: true }) });
  const cycle = project.locator('.overview-project-cycle');
  await project.getByRole('button', { name: /内容运营试验.*失败交办/ }).press('Enter');
  await cycle.getByRole('button', { name: /^查看交办：检查播放量变化/ }).press('Enter');
  const back = page.getByRole('button', { name: '返回项目周期', exact: true });
  const refresh = page.getByRole('button', { name: '刷新工作台', exact: true });
  await page.evaluate(() => { window.projectReturnRefresh = 'completed'; });
  await refresh.press('Enter');
  await page.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
  await back.press('Enter');
  const notice = page.getByRole('region', { name: '刚才的交办已移出原列表', exact: true });
  const heading = notice.getByRole('heading');
  await expect.poll(() => heading.evaluate(el => document.activeElement === el)).toBe(true);
  await notice.getByText('检查播放量变化 · 当前状态：已完成', { exact: true }).waitFor();
  await cycle.getByRole('heading', { name: '失败交办 · 1 条', exact: true }).waitFor();
  expect(await search.inputValue()).toBe('内容运营试验');
  expect(await cycle.getByRole('button', { name: /^查看交办：检查播放量变化/ }).count()).toBe(0);
  const reopen = notice.getByRole('button', { name: '重新打开交办', exact: true });
  await reopen.press('Enter');
  await back.press('Enter');
  await expect.poll(() => reopen.evaluate(el => document.activeElement === el)).toBe(true);
  await page.evaluate(() => { window.projectReturnRefresh = 'removed'; });
  await refresh.press('Enter');
  const missing = page.getByRole('region', { name: '刚才的交办当前不可用', exact: true });
  await missing.waitFor();
  expect(await missing.getByRole('button', { name: '重新打开交办' }).count()).toBe(0);
  await missing.getByRole('button', { name: '关闭提示', exact: true }).press('Enter');
  await expect.poll(() => search.evaluate(el => document.activeElement === el)).toBe(true);
  await missing.waitFor({ state: 'hidden' });
}, true), 20_000);

it('never returns focus to a replacement task on the same card', () => withProjectView(async (page) => {
  const navigation = page.getByRole('navigation', { name: '工作台主导航' });
  const refresh = page.getByRole('button', { name: '刷新工作台', exact: true });
  const back = page.getByRole('button', { name: '返回业务卡', exact: true });
  const refreshWith = async state => {
    await page.evaluate(value => { window.cardReturnRefresh = value; }, state);
    await refresh.press('Enter');
    await page.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
  };
  for (const [view, searchName, query] of [
    ['卡片列表', '查找卡片', '隔离交办返位卡'],
    ['项目总览', '查找项目', '隔离交办返位项目'],
  ]) {
    const scope = view === '卡片列表' ? page : navigation;
    await scope.getByRole('button', { name: view, exact: true }).press('Enter');
    await refreshWith(null);
    const search = page.getByRole('searchbox', { name: searchName, exact: true });
    await search.fill(query);
    const card = page.locator('.workspace-business-card:visible');
    const original = card.getByRole('button', { name: /^查看交办：刚看过的交办/u });
    await original.press('Enter');
    await refreshWith('completed');
    await back.press('Enter');
    const notice = page.getByRole('region', { name: '刚才的交办已移出原列表', exact: true });
    await notice.getByRole('heading').and(page.locator(':focus')).waitFor();
    await notice.getByText('刚看过的交办 · 当前状态：已完成', { exact: true }).waitFor();
    await card.getByRole('button', { name: /^查看交办：后来的普通交办/u }).waitFor();
    expect(await search.inputValue()).toBe(query);
    const reopen = notice.getByRole('button', { name: '重新打开交办', exact: true });
    await reopen.press('Enter');
    await page.getByRole('heading', { name: '刚看过的交办', exact: true }).waitFor();
    await back.press('Enter');
    await reopen.and(page.locator(':focus')).waitFor();
    await refreshWith('removed');
    const missing = page.getByRole('region', { name: '刚才的交办当前不可用', exact: true });
    await missing.waitFor();
    expect(await missing.getByRole('button', { name: '重新打开交办', exact: true }).count()).toBe(0);
    await missing.getByRole('button', { name: '关闭提示', exact: true }).press('Enter');
    await search.and(page.locator(':focus')).waitFor();
  }
}, 'card-return'), 20_000);
