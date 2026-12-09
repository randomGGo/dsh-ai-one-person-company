import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

it('opens a saved goal from its compact task row and returns to the same row with its draft intact', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = (await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { createFixtureAdapter } from '../preview/fixture.mjs';
      const fixture = createFixtureAdapter();
      const adapter = { ...fixture, getGenericArchiveState: async () => ({ status: 'unbound' }),
        getWorkspace: async () => ({ ...await fixture.getWorkspace(), unassignedTargetHandoffCapability: true }) };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    ` }, define: { 'process.env.NODE_ENV': '"test"' }, loader: { '.css': 'empty' }, bundle: true, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(3500);
    const url = 'https://saved-goal-fixture.test/';
    await page.route('**/*', route => route.request().url() === url
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>' })
      : route.abort());
    await page.goto(url);
    for (const file of ['workbench.css', 'interface.css', 'assignment-desk.css']) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(client, file), 'utf8') });
    }
    await page.addScriptTag({ content: bundle });
    const goal = '合成目标 唯一待安排入口';
    await page.getByRole('textbox', { name: '交办目标' }).fill(goal);
    await page.getByRole('button', { name: '保存并安排', exact: true }).press('Enter');
    const list = page.getByRole('region', { name: '我的任务' });
    const row = list.locator('[data-desk-target-id]').filter({ hasText: goal });
    await row.waitFor();
    expect(await row.count()).toBe(1);
    await row.press('Enter');
    const arrangement = page.getByRole('region', { name: '安排当前任务' });
    const card = arrangement.getByRole('combobox', { name: /关联业务卡片/u });
    await card.selectOption('fixture-card-1');
    await arrangement.getByRole('button', { name: '返回交办台' }).press('Enter');
    await row.and(page.locator(':focus')).waitFor();
    await row.press('Enter');
    expect(await card.inputValue()).toBe('fixture-card-1');
    await arrangement.getByRole('button', { name: '确认业务卡片' }).press('Enter');
    await arrangement.getByText(/负责人 内容观察员/u).waitFor();
  } finally { await browser.close(); }
}, 12000);

it('keeps first-use Todo compact and restores search when tasks can be looked up', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = (await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React, { useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { TodoPage } from './WorkspacePages.jsx';
      const task = { id: 'completed-task', goal: '合成发布说明', execution: { status: 'completed', result: { summary: '旧成果检索标记' } } };
      const updated = { ...task, goal: '更新后的测试目标', execution: { ...task.execution, status: 'failed' } };
      const unreadableTask = { handoffId: 'unreadable-task', goal: '合成不可读任务', cardId: 'fixture-card' };
      const repaired = { id: unreadableTask.handoffId, goal: unreadableTask.goal, cardId: unreadableTask.cardId,
        createdAt: '2026-11-25T02:00:00Z', execution: { status: 'completed' } };
      const collisions = [
        { ...repaired, id: 'first-ble-task', goal: '同名合成交办' },
        { ...repaired, id: 'second-ble-task', goal: '同名合成交办', execution: { status: 'pending' } },
      ];
      function Fixture() {
        const [state, setState] = useState('empty');
        window.setTodoFixture = setState;
        return <TodoPage handoffs={state === 'readable' ? [task] : state === 'updated' ? [updated] : state === 'repaired' ? [repaired] : state === 'collision' ? collisions : []}
          cards={['unreadable', 'repaired', 'collision'].includes(state) ? [{ id: 'fixture-card', title: '编号查找合成卡片' }] : []}
          unreadableHandoffs={state === 'unreadable' || state === 'collision' ? [unreadableTask] : []}
          onViewHandoff={task => { window.selectedTestTask = task.id; }}
          onRefreshWorkspace={async () => {
            if (!window.todoRetrySucceeds) return false;
            setState('repaired');
            return true;
          }}
          composerTriggerRef={useRef(null)} onCompose={() => {}} executionStatus={String} formatDate={String} />;
      }
      createRoot(document.getElementById('root')).render(<Fixture />);
    ` }, define: { 'process.env.NODE_ENV': '"test"' }, loader: { '.css': 'empty' }, bundle: true, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(3500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh-CN"><body><main class="workbench" id="root"></main></body></html>');
    for (const file of ['workbench.css', 'interface.css']) await page.addStyleTag({ content: fs.readFileSync(path.join(client, file), 'utf8') });
    await page.addScriptTag({ content: bundle });
    const start = page.getByRole('button', { name: '新建交办', exact: true });
    const search = page.getByRole('searchbox', { name: '搜索任务', exact: true });
    const filter = page.getByRole('combobox', { name: '其他状态' });
    const empty = page.getByText('还没有交办记录', { exact: true });
    await empty.waitFor();
    expect(await search.count()).toBe(0);
    expect(await filter.count()).toBe(0);
    expect((await empty.locator('..').boundingBox()).height).toBeLessThan(100);

    await page.evaluate(() => window.setTodoFixture('unreadable'));
    await page.getByText('暂无可查看的交办记录', { exact: true }).waitFor();
    expect(await empty.count()).toBe(0);
    expect(await filter.count()).toBe(0);
    expect((await search.boundingBox()).width).toBeGreaterThan(220);
    await search.fill('编号 unreadable-task');
    const results = page.getByRole('region', { name: '任务筛选结果' });
    await results.getByText('此任务记录暂时无法读取', { exact: true }).waitFor();
    await results.getByText('合成不可读任务', { exact: true }).waitFor();
    await results.getByText(/编号查找合成卡片 · 编号 unreadable-task/u).waitFor();
    expect(await page.getByText(/匹配 0 条任务/u).count()).toBe(0);
    const retry = results.getByRole('button', { name: '重新读取任务记录', exact: true });
    await retry.press('Enter');
    await results.getByRole('alert').filter({ hasText: '重新读取失败，可以重试。' }).waitFor();
    await page.evaluate(() => { window.todoRetrySucceeds = true; });
    await retry.press('Enter');
    await results.getByText('按任务编号匹配', { exact: false }).waitFor();
    await search.and(page.locator(':focus')).waitFor();
    expect(await search.inputValue()).toBe('编号 unreadable-task');
    expect(await results.getByText('此任务记录暂时无法读取', { exact: true }).count()).toBe(0);
    await page.evaluate(() => window.setTodoFixture('collision'));
    await search.fill('任务编号末尾：BLE-TASK');
    await results.getByRole('heading', { name: /按编号末尾匹配.*2/u }).waitFor();
    await results.getByRole('button', { name: /打开任务：同名合成交办.*任务编号 first-ble-task$/u }).waitFor();
    await results.getByRole('button', { name: /打开任务：同名合成交办.*任务编号 second-ble-task$/u }).press('Enter');
    expect(await page.evaluate(() => window.selectedTestTask)).toBe('second-ble-task');
    await results.getByText(/编号查找合成卡片 · 编号 unreadable-task/u).waitFor();
    await search.fill('编号末尾：BLE TASK');
    await page.getByText('编号末尾格式无效', { exact: true }).waitFor();
    await page.evaluate(() => window.setTodoFixture('empty'));
    await page.getByRole('button', { name: '清除搜索', exact: true }).press('Enter');
    await empty.waitFor();
    expect(await search.count()).toBe(0);
    await start.and(page.locator(':focus')).waitFor();

    await page.evaluate(() => window.setTodoFixture('readable'));
    await filter.waitFor();
    await search.fill('合成发布说明');
    await page.getByRole('button', { name: '查看全部 1 条匹配', exact: true }).press('Enter');
    await page.getByRole('region', { name: '任务筛选结果' }).getByText('合成发布说明', { exact: true }).waitFor();
    await search.fill('旧成果检索标记');
    await page.getByText('成果摘要匹配：旧成果检索标记', { exact: true }).waitFor();
    await page.evaluate(() => window.setTodoFixture('updated'));
    await page.getByText('没有匹配的任务', { exact: true }).waitFor();
    await search.fill('更新后的测试目标');
    await page.getByRole('region', { name: '任务筛选结果' }).getByText('更新后的测试目标', { exact: true }).waitFor();
  } finally { await browser.close(); }
}, 12000);

const buildDesktopBootstrapFixture = async (client) => {
  return (await build({
    stdin: { resolveDir: path.resolve(client), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { activeWorkflowStep, workflowExecutionProgress } from '../shared/active-workflow-step.mjs';
      import { DEFAULT_CEO_AGENT_ID, DEFAULT_PROJECT_MANAGER_AGENT_ID } from '../shared/default-organization.mjs';
      import { completedWorkflowDeliverySummary, pendingWorkflowDeliveryAcceptances } from '../shared/workflow-delivery-acceptance.mjs';

      const compact = window.compactTodo === true;
      const card = { id: 'card', title: '合成业务卡', projectName: '合成项目', metrics: [] };
      const task = { id: 'task', requestId: 'creation-request', cardId: card.id, agentId: 'agent', goal: window.taskGoal ?? '合成交办', createdAt: '2026-11-20T00:00:00Z',
        snapshot: { card: { ...card, description: '合成冻结说明' }, agent: { name: '合成 Agent' } },
        execution: { status: compact && !window.refreshFixture ? 'interrupted' : 'pending' } };
      const { requestId, ...summary } = task;
      summary.snapshot = { card: { title: card.title, projectName: card.projectName }, agent: { name: '合成 Agent' } };
      const largeHistory = window.largeTodo ? [
        ...Array.from({ length: 120 }, (_, index) => ({
          ...task, id: 'extra-' + index, goal: '合成分页任务 ' + String(index + 1).padStart(3, '0'),
        })),
        { ...task, id: '902deb22-e31d-48ce-9036-fc492c869ff2', goal: '合成分页任务 120 · 已完成旧版本', execution: { status: 'completed' } },
      ] : window.assignmentDesk && !window.noDeskCards ? Array.from({ length: 10 }, (_, index) => ({
        ...task, id: 'desk-completed-' + index, goal: '合成已完成任务 ' + (index + 1),
        ...(index === 1 ? { cardId: 'archived-card', execution: { status: 'pending' } }
          : { execution: { status: 'completed', result: { summary: '合成成果 ' + (index + 1) } } }),
      })) : [];
      const followups = window.assignmentDesk && !window.noDeskCards ? [
        { handoffId: 'desk-await-child', goal: '合成待启动分步', status: 'dispatched', executionProgress: { assigneeId: 'desk-owner', status: 'pending' } },
        { handoffId: 'desk-active-review', goal: '合成正在复核', status: 'submitted', reviewProgress: { reviewerAgentId: 'desk-owner', reviewRound: 2, status: 'running' } },
        { handoffId: 'desk-ended-review', goal: '合成复核已结束', status: 'submitted', reviewProgress: { reviewerAgentId: 'desk-owner', reviewRound: 1, status: 'completed' } },
      ] : [];
      largeHistory.push(...followups.map(({ handoffId, goal }) => ({ ...task, id: handoffId, goal, execution: { status: 'pending' } })));
      const attributionHandoffIds = ['desk-new-attribution', 'desk-earlier-attribution'];
      if (window.assignmentDesk && !window.noDeskCards) {
        largeHistory.push(...attributionHandoffIds.map(id => ({ ...task, id, agentId: DEFAULT_CEO_AGENT_ID,
          snapshot: { ...task.snapshot, agent: { id: DEFAULT_CEO_AGENT_ID, name: 'CEO Agent' } },
          goal: '合成内部归属指令', execution: { status: 'pending' } })));
      }
      const overviewHandoffs = [...(window.noDeskCards ? [] : [summary]), ...largeHistory.map(({ id, cardId, goal, execution }) => ({ ...summary, id, cardId, goal, execution }))];
      const common = { cards: [card], agents: [], archiveWorkspaceCapability: true, todoOverviewCapability: compact, sharedWorkspace: compact };
      const scopedHistory = (cardId, ids) => ({
        ...common, detailCardId: cardId, detailHandoffIds: ids, overviewHandoffs,
        handoffs: [task, ...largeHistory].filter((item) => ids.includes(item.id)),
        ...(window.archiveScoped && { reviewRequests: window.archiveReviewStatus ? [{
          id: 'archive-live-review', handoffId: 'desk-completed-0', status: window.archiveReviewStatus,
          risk: window.archiveReviewStatus === 'pending_review' ? 'ordinary' : 'important',
          resultSummary: '合成成果 1', rationale: '从最新任务详情读取的合成验收',
          ...(window.archiveReviewStale && { resultBinding: 'stale' }),
        }] : [] }),
      });
      if (window.largeTodo || window.archiveScoped) Object.assign(common, { taskDetailScopeCapability: true, taskHistoryBodyScopeCapability: true });
      const reportReviews = [
        { id: 'independent', handoffId: 'another-task', resultSummary: '合成独立复核', status: 'pending_review', risk: 'ordinary' },
        { id: 'older', handoffId: task.id, resultSummary: '已失效的合成回执', status: 'accepted', risk: 'important', resultBinding: 'stale' },
      ];
      if (window.reportReviews) common.reviewRequests = reportReviews;
      const deskOwner = { id: 'desk-owner', name: '合成负责人', status: 'enabled', projectName: null };
      let deskWorkflow = null;
      if (window.assignmentDesk) Object.assign(common, {
        cards: window.noDeskCards ? [] : [card, { ...card, id: 'other-desk-card', projectName: '另一合成项目' },
          { ...card, id: 'owned-desk-card', projectName: '已有负责人的合成项目', responsibleAgentId: deskOwner.id }],
        agents: [deskOwner],
        unassignedTargets: window.noDeskCards ? [] : [{ id: 'desk-old-target', goal: '较早的合成目标', status: 'pending_attribution',
          attributionHandoffId: attributionHandoffIds[0], attributionHandoffIds }],
        unassignedTargetHandoffCapability: true,
        goalWorkflowCapability: true,
        goalWorkflowToolsCapability: true,
        ...(window.noDeskCards ? { pendingDeliveryAcceptances: [] } : {}),
        activeWorkflowSteps: followups.map(({ handoffId, status, executionProgress, reviewProgress }) => ({
          handoffId, status, executionProgress, reviewProgress, stepId: 'current-step', title: '检查合成结果', attempt: 2,
        })),
        completedWorkflowHandoffIds: ['desk-completed-1'],
        completedWorkflowDeliverySummaries: [{ handoffId: 'desk-completed-1', acceptedSteps: 2, totalSteps: 2, attempt: null, acceptedAt: '2026-11-27T00:00:00Z' }],
      });
      if (window.scopedStaffingCatalog) {
        common.companyRolesCapability = true;
        common.organizationCatalog = null;
        common.agents.push({ id: DEFAULT_PROJECT_MANAGER_AGENT_ID, name: '项目管理 Agent', roleLabel: '项目管理',
          managerId: null, projectName: null, status: 'enabled' });
      }
      window.setDeskOwnerStatus = status => {
        common.agents = common.agents.map(agent => agent.id === deskOwner.id ? { ...agent, status } : agent);
      };
      const fixtureTime = '2026-11-27T01:00:00Z';
      const saveDeskWorkflow = (workflow) => {
        deskWorkflow = workflow;
        const step = workflow.steps[0];
        const active = activeWorkflowStep(workflow);
        const progress = workflowExecutionProgress(step, largeHistory.find(item => item.id === workflow.handoffId),
          largeHistory.find(item => item.id === step.childHandoffId));
        const completed = completedWorkflowDeliverySummary(workflow);
        common.activeWorkflowSteps = active ? [{ ...active, executionProgress: progress }] : [];
        common.pendingDeliveryAcceptances = pendingWorkflowDeliveryAcceptances(workflow);
        common.completedWorkflowHandoffIds = completed ? [workflow.handoffId] : [];
        common.completedWorkflowDeliverySummaries = completed ? [completed] : [];
        return workflow;
      };
      const projectCard = { id: 'project-from-archive', title: '运营项目', projectName: '运营项目', metrics: [] };
      const projectFolder = '04-项目档案/项目-02-运营项目';
      const projectStatus = { name: '02-项目当前状态.md', type: 'markdown', readAllowed: true,
        relativePath: projectFolder + '/02-项目当前状态.md' };
      window.reads = { full: 0, archive: 0, sources: [] };
      window.todoReads = { overview: [], detail: [], fullRefresh: [] };
      window.modelTrialReads = [];
      const extraArchiveTasks = window.longArchiveList ? Array.from({ length: 8 }, (_, index) => ({
        path: '02-任务档案/history-' + index + '.md', title: '任务 合成历史任务 ' + (index + 1),
      })) : [];
      const adapters = ['first', 'second'].map(name => ({
        ...(window.scopedStaffingCatalog ? {
          scopedOrganizationCatalog: true,
          getOrganizationCatalog: () => new Promise(resolve => {
            window.finishStaffingCatalog = () => resolve(common.organizationCatalog = { positions: [], skills: [] });
          }),
          createAgent: async input => {
            window.staffingCreates = [...(window.staffingCreates ?? []), input];
            const saved = { ...input, id: 'staffing-created-agent', status: 'enabled' };
            common.agents = [...common.agents, saved];
            return saved;
          },
        } : {}),
        ...(window.assignmentDesk ? {
          getGenericArchiveState: async () => {
            window.genericReads = (window.genericReads ?? 0) + 1;
            if (window.preferenceReadUnavailable) throw new Error('synthetic temporary read failure');
            window.genericArchivedGoals = common.unassignedTargets.filter(item => !item.handoffId).map(item => item.goal);
            return { status: 'ready', files: [{ path: 'README.md', title: '通用协作档案' },
              { path: '00-入口/04-待归属目标.md', title: '待安排的目标' },
              { path: '00-入口/02-任务索引.md', title: '工作台任务索引' },
              { path: '00-入口/03-项目索引.md', title: '工作台项目索引' },
              { path: '01-个人档案/03-使用习惯观察.md', title: '使用习惯观察' },
              { path: '02-项目档案/opaque-hash.md', title: '项目 合成项目' },
              { path: '02-项目档案/empty-hash.md', title: '项目 暂无进展的合成项目' },
              { path: '02-任务档案/completed-hash.md', title: '任务 合成已完成任务 1' },
              { path: '02-任务档案/accepted-hash.md', title: '任务 合成已完成任务 2' },
              ...extraArchiveTasks], preference: window.genericPreference ?? '' };
          },
          saveGenericArchivePreference: async ({ preference }) => {
            window.preferenceWrites = [...(window.preferenceWrites ?? []), preference];
            if (window.preferenceMode !== 'drop-before-write') window.genericPreference = preference;
            if (window.preferenceMode) throw new Error('synthetic lost response');
            return { saved: true, preference };
          },
          previewGenericArchiveFile: async ({ path }) => {
            window.genericPreviewPaths = [...(window.genericPreviewPaths ?? []), path];
            if (window.previewFailurePath === path) throw new Error('synthetic file read failure');
            if (path === '01-个人档案/03-使用习惯观察.md') return { path, content: [
              '# 使用习惯观察', '', '截至 2026-11-28，来源：本机工作台。', '', '- 手动交办成功保存：2 次', '- 已纳入的项目：1',
            ].join('\\n') };
            if (path === '02-任务档案/completed-hash.md') return { path, content: '已保存的合成任务档案',
              task: { id: 'desk-completed-0', cardId: 'card' } };
            if (path === '02-任务档案/accepted-hash.md') return { path, content: [
              '# 任务 合成已完成任务 2', '', '- 任务编号：desk-completed-1', '- 项目：合成项目',
              '- 创建时间：2026-11-27T12:00:00Z', '- 任务状态：已验收', '- 验收进度：2 / 2 个步骤',
              '- 最近验收时间：2026-11-28T12:00:00Z', '- 回看交付：在交办台打开原任务。',
              '- 状态来源：工作台任务与验收记录', '', '## 任务目标摘要', '', '已验收的合成任务档案', '',
            ].join('\\n'),
              task: { id: 'desk-completed-1', cardId: 'archived-card' } };
            if (path === '02-项目档案/opaque-hash.md') return { path, content: [
              '# 项目 合成项目', '', '来源：工作台中当前纳管的项目卡片。', '', '## 已保存进展', '',
              '- 业务状态：等待输入', '- 最近进展日期：2026-11-27', '', '## 关联任务', '',
              ...extraArchiveTasks.map(item => '- [' + item.title + '](../' + item.path + ') · 已验收'),
              '- [desk-completed-1](../02-任务档案/accepted-hash.md) · 已验收', '',
              '## 待安排的目标', '', '- 合成待安排目标 · 待选卡 · 目标编号 fixture-goal', '',
            ].join('\\n') };
            if (path === '02-项目档案/empty-hash.md') return { path, content: [
              '# 项目 暂无进展的合成项目', '', '来源：工作台中当前纳管的项目卡片。', '',
              '## 已保存进展', '', '【待确认】工作台尚无已保存的项目进展。', '',
              '## 关联任务', '', '暂无关联任务。', '',
            ].join('\\n') };
            if (path === '00-入口/02-任务索引.md') return { path, content: [
              '# 工作台任务索引', '',
              ...(window.missingArchiveTask ? ['- [缺失任务](../02-任务档案/missing.md) · 已验收'] : []),
              ...(window.missingArchiveTask === 'all' ? [] : ['- [合成已完成任务 1](../02-任务档案/completed-hash.md) · 已完成']),
            ].join('\\n') };
            if (path === '00-入口/03-项目索引.md') return { path, content: [
              '# 工作台项目索引', '', '- [合成项目](../02-项目档案/opaque-hash.md)',
            ].join('\\n') };
            return { path, content: path === '00-入口/04-待归属目标.md'
              ? window.genericArchivedGoals.join('\\n') : '合成通用档案' };
          },
          createPersonalArchive: async (input, requestId) => {
            window.archiveCreateRequests = [...(window.archiveCreateRequests ?? []), requestId];
            window.createdArchive = input;
            window.binding = { root: '/fixture/personal', bindingId: 'fixture-binding', identityValid: true };
            if (window.holdPersonalArchiveReceipt) return new Promise(() => {});
            return { ...window.binding, created: true };
          },
          getPersonalArchiveCreateReceipt: async requestId => {
            if (!requestId) return window.recoveredPersonalArchive ?? null;
            window.archiveReceiptReads = [...(window.archiveReceiptReads ?? []), requestId];
            if (window.personalArchiveStatus === 'pending') return { status: 'pending' };
            return requestId === window.archiveCreateRequests?.[0]
              ? { ...window.binding, status: 'saved', created: true } : { status: 'unconfirmed' };
          },
          acknowledgePersonalArchiveCreateReceipt: async requestId => {
            window.archiveReceiptAcknowledged = requestId;
            window.recoveredPersonalArchive = null;
            return { acknowledged: true };
          },
          bindArchiveLocation: async (root, options) => {
            window.importRequests = [...(window.importRequests ?? []), { root, options }];
            window.binding = { root, bindingId: 'fixture-import', identityValid: true };
            if (window.holdImportReceipt) {
              window.failNextArchiveLocation = true;
              return new Promise(() => {});
            }
            if (window.replaceBindingAfterReceipt) {
              const receipt = window.binding;
              window.binding = { ...receipt, bindingId: 'fixture-replacement' };
              return receipt;
            }
            return window.binding;
          },
          getArchiveOverview: async () => ({ sections: [{ id: 'projects-v2', label: '项目档案（新版）', relativePath: '04-项目档案' }] }),
          listArchiveEntries: async folder => folder === projectFolder ? [projectStatus] : [],
          previewArchiveEntry: async (path, bindingId) => {
            if (path !== projectStatus.relativePath || bindingId !== 'fixture-binding') throw new Error('Wrong project archive');
            return { relativePath: path, type: 'markdown', text: '# 项目当前状态\\n\\n运营项目：待整理发布说明。' };
          },
          syncArchiveCards: async (bindingId) => {
            window.syncRequests = [...(window.syncRequests ?? []), bindingId];
            if (bindingId !== window.binding?.bindingId) throw new Error('archive-sync-binding-changed');
            if (!common.cards.some(item => item.id === projectCard.id)) common.cards.push(projectCard);
            return { created: 1, matched: 0, skipped: 0 };
          },
          saveUnassignedTarget: async input => {
            const target = { ...input, id: 'desk-target-' + common.unassignedTargets.length, status: 'pending', createdAt: '2026-11-27T00:00:00Z' };
            if (input.goal === '核对已匹配归属') target.cardId = 'card';
            common.unassignedTargets = [target, ...common.unassignedTargets];
            return target;
          },
          updateUnassignedTargetCard: async input => {
            const target = common.unassignedTargets.find(item => item.id === input.targetId);
            window.targetAssociation = input;
            if ((target.cardId ?? null) === input.cardId) return target;
            if ((target.cardId ?? null) !== input.expectedCardId) throw new Error('unassigned-target-version-conflict');
            const saved = { ...target, cardId: input.cardId };
            common.unassignedTargets = common.unassignedTargets.map(item => item.id === target.id ? saved : item);
            if (window.loseTargetAssociationReply) {
              window.loseTargetAssociationReply = false;
              throw new Error('合成关联回执未返回');
            }
            return saved;
          },
          createUnassignedTargetAttributionHandoff: async () => { throw new Error('fixture must not call CEO automatically'); },
          createUnassignedTargetHandoff: async ({ targetId }) => {
            window.guidedCreates = [...(window.guidedCreates ?? []), targetId];
            const target = common.unassignedTargets.find(item => item.id === targetId);
            const card = common.cards.find(item => item.id === target.cardId);
            if (!card?.responsibleAgentId) throw new Error('fixture requires a saved owner');
            const saved = { ...task, id: 'guided-task', cardId: card.id, goal: target.goal, agentId: deskOwner.id,
              snapshot: { card, agent: deskOwner }, execution: { status: 'pending' } };
            common.unassignedTargets = common.unassignedTargets.map(item => item.id === targetId ? { ...item, handoffId: saved.id } : item);
            largeHistory.push(saved);
            return saved;
          },
          getGoalWorkflow: async (id) => {
            if (deskWorkflow?.handoffId === id) return deskWorkflow;
            const step = deskWorkflow?.steps.find(item => item.childHandoffId === id);
            return step ? { handoffId: id, parentHandoffId: deskWorkflow.handoffId, status: 'child', steps: [],
              taskRelation: { role: 'executor', stepId: step.id, stepTitle: step.title, attempt: step.attempt } } : null;
          },
          getNativeTextAuthorization: async () => null,
          ...(window.noDeskCards || window.scopedStaffingCatalog ? {
            updateGoalWorkflow: async (input) => {
              if (input.handoffId !== 'guided-task') throw new Error('unexpected fixture workflow');
              if (input.action === 'plan') {
                const steps = input.steps.map((step, index) => ({ ...step, id: 'saved-step-' + index, status: 'planned', attempt: 0,
                  acceptanceItems: [{ id: 'criterion-' + index, criterion: step.acceptance }] }));
                return saveDeskWorkflow({ handoffId: input.handoffId, status: 'active', acceptanceMode: 'itemized', steps });
              }
              const step = deskWorkflow.steps[0];
              const attempt = step.attempts?.[0];
              const saveStep = (changes, nextAttempt, status = deskWorkflow.status) =>
                saveDeskWorkflow({ ...deskWorkflow, status, steps: [{ ...step, ...changes, attempts: [nextAttempt] }] });
              if (input.stepId !== step.id) throw new Error('unexpected fixture step');
              if (input.action === 'dispatch' && step.status === 'planned' && input.attempt === 0 && input.agentId === deskOwner.id) {
                const parent = largeHistory.find(item => item.id === input.handoffId);
                const child = { ...parent, id: 'guided-child', requestId: 'guided-child-creation',
                  goal: step.title, execution: { status: 'pending' } };
                largeHistory.push(child);
                window.finishDeskChild = () => {
                  const summary = '合成交付清单：发布说明，按清单逐项核对。';
                  largeHistory[largeHistory.indexOf(child)] = { ...child, execution: { status: 'completed',
                    requestId: 'guided-child-execution', sessionId: 'guided-child-session', result: { summary } } };
                  saveDeskWorkflow(deskWorkflow);
                };
                const dispatched = { status: 'dispatched', attempt: 1, childHandoffId: child.id, assigneeId: input.agentId };
                return saveStep(dispatched, dispatched);
              }
              if (input.action === 'submit' && step.status === 'dispatched') {
                const child = largeHistory.find(item => item.id === step.childHandoffId);
                if (child.execution.status !== 'completed' || input.summary) throw new Error('expected the original synthetic result');
                const result = { ...child.execution.result, submittedAt: fixtureTime };
                return saveStep({ status: 'submitted', result }, { ...attempt, status: 'submitted', result,
                  resultDigest: 'a'.repeat(64), submissionSaveId: input.ownerSave.id });
              }
              if (input.action === 'review' && step.status === 'submitted' && input.decision === 'accept'
                && input.resultDigest === attempt.resultDigest && input.attempt === step.attempt
                && input.checks?.some(check => check.itemId === step.acceptanceItems[0].id && check.status === 'passed' && check.evidence)) {
                const review = { decision: input.decision, note: input.note, checks: input.checks,
                  attempt: input.attempt, resultDigest: input.resultDigest, ownerSaveId: input.ownerSave.id,
                  reviewedAt: fixtureTime, reviewedBy: { source: 'owner' } };
                return saveStep({ status: 'accepted', review }, { ...attempt, status: 'accepted', review }, 'complete');
              }
              throw new Error('unexpected fixture workflow action: ' + input.action);
            },
            recordGoalWorkflowDeliveryAcceptance: async (input) => {
              const step = deskWorkflow.steps[0];
              const attempt = step.attempts[0];
              if (input.handoffId !== deskWorkflow.handoffId || input.stepId !== step.id || input.attempt !== attempt.attempt
                || input.resultDigest !== attempt.resultDigest || step.status !== 'accepted' || attempt.deliveryAcceptance)
                throw new Error('unexpected fixture acceptance');
              window.deskAccepted = input;
              const deliveryAcceptance = { acceptedAt: fixtureTime, resultDigest: input.resultDigest, note: input.note };
              return saveDeskWorkflow({ ...deskWorkflow, steps: [{ ...step, attempts: [{ ...attempt, deliveryAcceptance }] }] });
            },
          } : {}),
        } : {}),
        ...(window.largeTodo || window.archiveScoped ? {
          getWorkspaceDetail: async (cardId) => scopedHistory(cardId, []),
          getWorkspaceTaskHistory: async (cardId, ids) => {
            if (window.holdDeskTaskRead) {
              window.holdDeskTaskRead = false;
              await new Promise(resolve => { window.finishDeskTaskRead = resolve; });
            }
            if (window.archiveScoped && window.failArchiveTaskRead) throw new Error('synthetic detail transport failure');
            return scopedHistory(cardId, ids);
          },
        } : {}),
        getModelTrialState: () => new Promise((resolve, reject) => window.modelTrialReads.push({ resolve, reject })),
        getWorkspaceOverview: async (revision) => {
          window.todoReads.overview.push(revision ?? null);
          if (window.holdManualRefresh) {
            window.holdManualRefresh = false;
            await new Promise(resolve => { window.finishLateRefresh = resolve; });
            return { ...common, cards: [], handoffs: [], overviewHandoffs: [], workspaceRevision: 'late-empty' };
          }
          if (window.failManualRefresh) {
            window.failManualRefresh = false;
            throw new Error('合成宿主离线');
          }
          if (window.partialManualRefresh) {
            window.partialManualRefresh = false;
            return { cards: [] };
          }
          if (window.failFirstOverview) {
            window.failFirstOverview = false;
            throw new Error('合成启动读取失败');
          }
          if (window.holdInitialOverview) {
            window.holdInitialOverview = false;
            await new Promise(resolve => { window.finishInitialOverview = resolve; });
            if (window.lateInitialOverviewEmpty) return { ...common, cards: [], handoffs: [], overviewHandoffs: [], workspaceRevision: 'late-empty' };
          }
          if (window.emptyOverview) return { ...common, cards: [], handoffs: [], overviewHandoffs: [], workspaceRevision: 'fixture-overview' };
          if (window.deskQueueScenario) return { ...common, unassignedTargets: [], handoffs: [],
            overviewHandoffs: overviewHandoffs.filter(item => item.id.startsWith('desk-completed-')
              || (window.deskQueueScenario === 'active' && item.id === 'desk-active-review')),
            workspaceRevision: 'fixture-desk-' + window.deskQueueScenario };
          return { ...common, handoffs: [], overviewHandoffs, workspaceRevision: 'fixture-overview' };
        },
        getWorkspace: async () => {
          window.reads.full++;
          if (window.failNextWorkspace) {
            window.failNextWorkspace = false;
            throw new Error('合成完整读取失败');
          }
          return { ...common, ...(window.emptyOverview ? { cards: [], handoffs: [] } : { handoffs: [...(window.noDeskCards ? [] : [task]), ...largeHistory] }), workspaceRevision: 'fixture-full' };
        },
        getWorkspaceRefresh: async (revision) => {
          window.todoReads.fullRefresh.push(revision);
          return { unchanged: true };
        },
        saveCard: async (input) => {
          const { createOnly, expectedBaseline, ...fields } = input;
          if (createOnly) window.cardCreates = [...(window.cardCreates ?? []), fields.id];
          const saved = { ...fields, metrics: [] };
          if (window.assignmentDesk) common.cards = [...common.cards.filter(item => item.id !== saved.id), saved];
          return saved;
        },
        getHandoff: async (id) => {
          window.todoReads.detail.push(id);
          if (window.holdTaskDetail) {
            window.holdTaskDetail = false;
            await new Promise(resolve => { window.finishTaskDetail = resolve; });
          }
          return window.returnOnlySummary ? summary : id === task.id ? task : largeHistory.find((item) => item.id === id);
        },
        getArchiveLocation: () => window.assignmentDesk ? (window.failNextArchiveLocation
          ? (window.failNextArchiveLocation = false, Promise.reject(new Error('fixture binding read unavailable')))
          : Promise.resolve(window.binding ?? { bindingId: null }))
          : compact ? Promise.resolve({ bindingId: null }) : new Promise(resolve => {
          window.reads.archive++;
          window['finish-' + name] = (bindingId) => resolve({ bindingId });
        }),
        listCardLinks: async () => {
          if (window.holdCardLinks) {
            window.holdCardLinks = false;
            return new Promise((resolve, reject) => {
              window.finishCardLinks = resolve;
              window.failCardLinks = () => reject(new Error('fixture links offline'));
            });
          }
          return { links: [] };
        },
        listArchiveCardSources: async (id) => {
          window.reads.sources.push([name, id]);
          if (id === projectCard.id) return [{ label: '当前状态', relativePath: projectStatus.relativePath }];
          if (window.rejectCardSources) {
            window.rejectCardSources = false;
            throw new Error('fixture archive offline');
          }
          return [{ label: '合成档案来源', relativePath: 'fixture.md' }];
        },
      }));
      if (window.fullOnly) for (const adapter of adapters) delete adapter.getWorkspaceOverview;
      const root = createRoot(document.getElementById('root'));
      window.mount = (index = 0) => root.render(React.createElement(Workbench, { adapter: adapters[index] }));
    ` },
    define: { 'process.env.NODE_ENV': '"test"' }, bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
};

describe('workbench bootstrap and archive navigation', () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  let bundle;
  let browser;

  beforeAll(async () => {
    bundle = await buildDesktopBootstrapFixture(client);
    browser = await chromium.launch({
      channel: 'msedge', headless: true,
      args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'],
    });
  });
  afterAll(() => browser?.close());

  const openProjectOverview = async (page) => {
    const nav = page.getByRole('navigation', { name: '工作台主导航' });
    await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
  };

  it.each([false, true])('links a new card to the current goal without resaving the card (lost receipt: %s)', async (loseReceipt) => {
    const page = await browser.newPage({ viewport: { width: 540, height: 660 }, serviceWorkers: 'block' });
    try {
      const url = 'https://archive-fixture.test/new-card-for-goal';
      await page.route('**/*', route => route.request().url() === url
        ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
      await page.goto(url);
      await page.evaluate(loseReply => {
        window.assignmentDesk = true; window.compactTodo = true; window.noDeskCards = true;
        window.loseTargetAssociationReply = loseReply;
      }, loseReceipt);
      await page.addScriptTag({ content: bundle });
      await page.evaluate(() => window.mount());
      await page.getByRole('textbox', { name: '交办目标', exact: true }).fill('整理首份验收清单');
      await page.getByRole('button', { name: '保存并安排', exact: true }).press('Enter');
      const taskList = page.getByRole('region', { name: '我的任务', exact: true });
      await taskList.locator('[data-desk-target-id]').filter({ hasText: '整理首份验收清单' }).press('Enter');
      const arrangement = page.getByRole('region', { name: '安排当前任务', exact: true });
      await arrangement.getByRole('button', { name: '新建业务卡片', exact: true }).press('Enter');
      const editor = page.getByRole('region', { name: '卡片编辑', exact: true });
      await editor.getByLabel('卡片标题').fill('交付清单');
      if (!loseReceipt) await editor.getByLabel('负责 Agent').selectOption('desk-owner');
      await editor.getByRole('button', { name: '保存并用于当前交办', exact: true }).press('Enter');
      const confirm = arrangement.getByRole('button', { name: '确认业务卡片', exact: true });
      if (loseReceipt) {
        await arrangement.getByRole('alert').filter({ hasText: '卡片已保存。暂未确认关联已保存。' }).waitFor();
        const attempted = await page.evaluate(() => window.targetAssociation);
        await confirm.and(page.locator(':focus')).press('Enter');
        await arrangement.getByRole('button', { name: '设置卡片负责人', exact: true }).and(page.locator(':focus')).waitFor();
        expect(await page.evaluate(() => window.targetAssociation)).toEqual(attempted);
      } else {
        await arrangement.getByRole('button', { name: '创建交办并打开分工', exact: true }).and(page.locator(':focus')).waitFor();
      }
      expect(await confirm.count()).toBe(0);
      expect(await editor.count()).toBe(0);
      expect(await arrangement.getByRole('option', { name: /^交付清单/u }).count()).toBe(1);
      expect(await page.evaluate(() => window.cardCreates)).toEqual([await arrangement.getByRole('combobox').inputValue()]);
      expect(await page.evaluate(() => window.guidedCreates ?? [])).toEqual([]);
    } finally { await page.close(); }
  }, 12_000);

  it.each(['saved goal', 'blocked step', 'task detail'])('keeps the project and returns from staffing for a %s', async (origin) => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    try {
      page.setDefaultTimeout(4500);
      const fixtureUrl = 'https://archive-fixture.test/project-staffing';
      await page.route('**/*', route => route.request().url() === fixtureUrl
        ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
      await page.goto(fixtureUrl);
      await page.evaluate(() => { window.assignmentDesk = true; window.compactTodo = true; window.scopedStaffingCatalog = true; });
      await page.addScriptTag({ content: bundle });
      await page.evaluate(() => window.mount());
      const goal = '开发合成日志客户端';
      await page.getByRole('textbox', { name: '交办目标', exact: true }).fill(goal);
      await page.getByRole('button', { name: '保存并安排', exact: true }).press('Enter');
      const taskList = page.getByRole('region', { name: '我的任务', exact: true });
      await taskList.locator('[data-desk-target-id]').filter({ hasText: goal }).press('Enter');
      const arrangement = page.getByRole('region', { name: '安排当前任务', exact: true });
      await arrangement.locator('details.unassigned-manual-choice > summary').press('Enter');
      const project = arrangement.getByRole('combobox', { name: '关联业务卡片：' + goal, exact: true });
      await project.selectOption('owned-desk-card');
      await arrangement.getByRole('button', { name: '确认业务卡片', exact: true }).press('Enter');
      const workflow = page.getByRole('region', { name: '目标工作流', exact: true });
      if (origin !== 'saved goal') await arrangement.getByRole('button', { name: '创建交办并打开分工', exact: true }).press('Enter');
      if (origin === 'blocked step') {
        await page.getByRole('textbox', { name: '验收标准', exact: true }).fill('可显示一条模拟日志');
        await page.getByRole('button', { name: '保存工作流计划', exact: true }).press('Enter');
        await workflow.getByText('状态：待派发', { exact: true }).waitFor();
        await page.evaluate(() => window.setDeskOwnerStatus('retired'));
        await page.getByRole('button', { name: '刷新工作台', exact: true }).press('Enter');
        await workflow.getByRole('button', { name: '前往 Agent 设置', exact: true }).press('Enter');
      } else {
        const source = origin === 'saved goal' ? arrangement : page.locator('details.current-task-record');
        await source.getByText(/^团队交接与验收/u).press('Enter');
        await source.getByRole('button', { name: '查看本项目补岗建议', exact: true }).press('Enter');
      }
      await page.getByRole('status').getByText('正在读取岗位与技能目录…', { exact: true }).waitFor();
      expect(await page.evaluate(() => window.staffingCreates ?? [])).toEqual([]);
      await page.evaluate(() => window.finishStaffingCatalog());

      await page.getByText('项目团队建议与补岗', { exact: true }).and(page.locator(':focus')).waitFor();
      const proposal = page.getByRole('region', { name: '人事团队模板与缺岗提案', exact: true });
      expect(await proposal.getByLabel('归属项目', { exact: true }).inputValue()).toBe('已有负责人的合成项目');
      expect(await proposal.getByRole('textbox', { name: '软件目标 / 需求', exact: true }).inputValue()).toBe(goal);
      const returnLabel = { 'blocked step': '返回原步骤', 'saved goal': '返回任务安排', 'task detail': '返回原任务' }[origin];
      const returnControl = page.getByRole('button', { name: returnLabel, exact: true });
      const role = origin === 'task detail' ? '技术复核' : '软件开发';
      const agentName = `合成项目${role}补岗`;
      await proposal.getByRole('button', { name: '准备成员草稿：软件开发', exact: true }).waitFor();
      await proposal.getByRole('button', { name: `准备成员草稿：${role}`, exact: true }).press('Enter');
      const editor = page.getByRole('region', { name: '新增 Agent', exact: true });
      await editor.getByRole('textbox', { name: '名称', exact: true }).and(page.locator(':focus')).fill(agentName);
      expect(await page.evaluate(() => window.staffingCreates ?? [])).toEqual([]);
      await returnControl.press('Enter');
      await page.getByText(/请先保存或放弃 Agent 草稿/u).waitFor();
      await editor.getByRole('button', { name: '保存', exact: true }).press('Enter');
      await page.getByText('成员已保存。', { exact: true }).waitFor();
      const writes = await page.evaluate(() => window.staffingCreates);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ name: agentName, projectName: '已有负责人的合成项目', archiveGrants: [], cardIds: [] });
      expect(writes[0].instructions).toMatch(new RegExp(`^<!-- dsh-team-preset:software-build:${role} -->`, 'u'));
      await returnControl.press('Enter');
      if (origin === 'blocked step') {
        const executor = workflow.getByRole('combobox', { name: '手动派发执行人 · 步骤 1', exact: true });
        await executor.and(page.locator(':focus')).waitFor();
        expect(await executor.inputValue()).toBe('');
        expect(await executor.getByRole('option', { name: agentName, exact: true }).count()).toBe(1);
      } else if (origin === 'saved goal') {
        await arrangement.getByText(goal, { exact: true }).waitFor();
        expect(await project.inputValue()).toBe('owned-desk-card');
      } else await page.getByRole('heading', { name: goal, exact: true }).waitFor();
    } finally { await page.close(); }
  }, 25_000);

  it('recovers startup reads and keeps focus when onboarding and editing the first card', async () => {
    const recovery = await browser.newPage({ serviceWorkers: 'block' });
    try {
      recovery.setDefaultTimeout(5000);
      const fixtureUrl = 'https://archive-fixture.test/recovery';
      await recovery.route('**/*', route => route.request().url() === fixtureUrl
        ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
      await recovery.goto(fixtureUrl);
      await recovery.addScriptTag({ content: bundle });
      await recovery.evaluate(() => { window.failFirstOverview = true; window.emptyOverview = true; window.mount(); });
      await recovery.getByRole('alert').getByText('读取工作台失败。请确认 DSH 已就绪，再重试。').waitFor();
      expect(await recovery.getByRole('button', { name: '创建第一张业务卡片' }).count()).toBe(0);
      await recovery.evaluate(() => { window.holdInitialOverview = true; });
      const bootRetry = recovery.getByRole('button', { name: '重新读取工作台' });
      const retryOrigin = await bootRetry.elementHandle();
      await bootRetry.press('Enter');
      await recovery.waitForFunction(() => typeof window.finishInitialOverview === 'function');
      expect(await retryOrigin.evaluate(button => button === document.activeElement)).toBe(true);
      expect(await bootRetry.getAttribute('aria-disabled')).toBe('true');
      await recovery.keyboard.press('Enter');
      expect(await recovery.evaluate(() => window.todoReads.overview.length)).toBe(2);
      await recovery.evaluate(() => window.finishInitialOverview());
      const createCard = recovery.getByRole('button', { name: '创建第一张业务卡片' });
      await createCard.waitFor();
      await recovery.waitForFunction((button) => button === document.activeElement, await createCard.elementHandle());
      const guide = recovery.locator('details.workbench-first-use');
      const guideToggle = guide.locator('summary');
      expect(await guideToggle.textContent()).toBe('快速上手');
      expect(await guide.getByRole('button', { name: '打开交办表单', exact: true }).count()).toBe(0);
      await guideToggle.press('Enter');
      await guide.getByText(/在「任务」跟进进度，到「验收」确认成果/).waitFor();
      await guide.getByRole('button', { name: '绑定或新建协作档案', exact: true }).waitFor();
      expect(await guide.getByRole('button', { name: '按编号查找任务', exact: true }).count()).toBe(0);
      await guide.getByRole('button', { name: '前往 Agent 设置', exact: true }).press('Enter');
      const nav = recovery.getByRole('navigation', { name: '工作台主导航' });
      const agentSettingsTab = nav.getByRole('button', { name: 'Agent 设置', exact: true });
      await agentSettingsTab.and(recovery.locator(':focus')).waitFor();
      await recovery.getByRole('button', { name: '新增 Agent', exact: true }).waitFor();
      await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
      await guideToggle.press('Enter');
      await guideToggle.press('Enter');
      expect(await guide.getByRole('group', { name: '其他入口', exact: true }).count()).toBe(0);
      expect(await recovery.getByRole('alert').count()).toBe(0);

      const editor = recovery.getByRole('complementary', { name: '业务卡片详情' });
      const title = editor.getByRole('textbox', { name: '卡片标题' });
      const waitForFocus = (control) => recovery.waitForFunction(
        (element) => element === document.activeElement, control,
      );
      await createCard.press('Enter');
      await waitForFocus(await title.elementHandle());
      await title.fill('我的首张合成卡片');
      await editor.getByRole('button', { name: '取消编辑' }).press('Enter');
      const keepEditing = editor.getByRole('button', { name: '继续编辑' });
      await waitForFocus(await keepEditing.elementHandle());
      const discardPrompt = editor.getByRole('group', { name: '放弃卡片修改' });
      expect(await discardPrompt.locator('xpath=preceding-sibling::*[1]').getByRole('button', { name: '取消编辑' }).count()).toBe(1);
      await recovery.keyboard.press('Enter');
      await waitForFocus(await title.elementHandle());
      expect(await title.inputValue()).toBe('我的首张合成卡片');
      await editor.getByRole('button', { name: '取消编辑' }).press('Enter');
      await waitForFocus(await keepEditing.elementHandle());
      await recovery.keyboard.press('Tab');
      await recovery.keyboard.press('Enter');
      await waitForFocus(await createCard.elementHandle());
      expect(await editor.count()).toBe(0);

      await recovery.keyboard.press('Enter');
      await waitForFocus(await title.elementHandle());
      await title.fill('保存后的首张合成卡片');
      const feedback = await recovery.locator('.workbench-feedback[role="status"]').elementHandle({ timeout: 1500 });
      expect(await feedback.textContent()).toBe('');
      await editor.getByRole('button', { name: '保存卡片' }).press('Enter');
      await recovery.getByRole('status').getByText('卡片已保存').waitFor();
      expect(await feedback.textContent()).toBe('卡片已保存');
      await waitForFocus(await editor.getByRole('heading', { name: '保存后的首张合成卡片' }).elementHandle());
      await recovery.keyboard.press('Tab');
      await waitForFocus(await editor.getByRole('button', { name: '关闭详情' }).elementHandle());
      await recovery.keyboard.press('Enter');
      await waitForFocus(await recovery.getByRole('button', { name: '新建业务卡片' }).elementHandle());
    } finally { await recovery.close(); }
  }, 18_000);

  it('keeps the workspace usable before the optional archive read returns', async () => {
    const firstUse = await browser.newPage({ serviceWorkers: 'block' });
    try {
      firstUse.setDefaultTimeout(5000);
      await firstUse.route('**/*', route => route.abort());
      await firstUse.setContent('<div id="root"></div>');
      await firstUse.evaluate(() => { window.fullOnly = true; window.emptyOverview = true; });
      await firstUse.addScriptTag({ content: bundle });
      await firstUse.evaluate(() => window.mount());
      await firstUse.waitForFunction(() => window.reads.full === 1 && window.reads.archive === 1);
      await firstUse.getByRole('button', { name: '创建第一张业务卡片' }).filter({ visible: true }).waitFor({timeout:2000});
      expect(await firstUse.getByText('正在读取工作台…', { exact: true }).count()).toBe(0);
      await firstUse.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
      await firstUse.getByText('还没有交办记录', { exact: true }).waitFor();
      expect(await firstUse.getByRole('navigation', { name: '常用任务筛选' }).count()).toBe(0);
      expect(await firstUse.getByRole('combobox', { name: '其他状态' }).count()).toBe(0);
      await openProjectOverview(firstUse);
      await firstUse.locator('details.workbench-first-use > summary').press('Enter');
      await firstUse.getByRole('button', { name: '打开交办表单', exact: true }).press('Enter');
      const input = firstUse.getByRole('textbox', { name: '交办目标' });
      await firstUse.waitForFunction((element) => element === document.activeElement, await input.elementHandle());
      await firstUse.getByRole('button', { name: '新建业务卡片' }).waitFor();
      await firstUse.evaluate(() => window['finish-first'](null));
    } finally { await firstUse.close(); }
  }, 15_000);

  it('keeps the desk draft, history, and generic archive paths connected', async () => {
    const desk = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
    try {
      desk.setDefaultTimeout(3500);
      const fixtureUrl = 'https://archive-fixture.test/assignment';
      await desk.route('**/*', route => route.request().url() === fixtureUrl
        ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
      await desk.goto(fixtureUrl);
      for (const file of ['workbench.css', 'interface.css', 'assignment-desk.css', 'archive-personal-intake.css']) {
        await desk.addStyleTag({ content: fs.readFileSync(path.join(client, file), 'utf8') });
      }
      await desk.evaluate(() => { window.assignmentDesk = true; window.compactTodo = true; window.longArchiveList = true; });
      await desk.addScriptTag({ content: bundle });
      await desk.evaluate(() => window.mount());
      await desk.getByRole('button', { name: '交办', exact: true }).and(desk.locator('[aria-current="page"]')).waitFor();
      await desk.getByText('已准备通用协作档案', { exact: true }).waitFor();
      const draftGoal = desk.getByRole('textbox', { name: '交办目标', exact: true });
      await draftGoal.fill('尚未交办的样例草稿');
      await desk.getByRole('region', { name: '协作档案', exact: true }).getByRole('button', { name: '导入已有档案', exact: true }).press('Enter');
      const importPath = desk.getByRole('textbox', { name: '档案目录', exact: true });
      await importPath.and(desk.locator(':focus')).waitFor();
      await importPath.fill('/fixture/not-saved');
      await desk.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await desk.getByRole('status').filter({ hasText: '档案设置尚未保存' }).waitFor();
      await desk.getByRole('button', { name: '恢复原位置', exact: true }).press('Enter');
      await desk.getByText('新位置尚未保存。', { exact: true }).waitFor({ state: 'hidden' });
      await desk.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await draftGoal.and(desk.locator(':focus')).waitFor();
      expect(await draftGoal.inputValue()).toBe('尚未交办的样例草稿');
      expect(await desk.evaluate(() => window.importRequests)).toBeUndefined();
      await desk.getByRole('button', { name: '创建个人档案', exact: true }).press('Enter');
      await desk.getByRole('heading', { name: '通过 AI 对话整理' }).waitFor();
      await desk.getByRole('button', { name: '关闭', exact: true }).press('Enter');
      await draftGoal.and(desk.locator(':focus')).waitFor();
      expect(await draftGoal.inputValue()).toBe('尚未交办的样例草稿');
      const deskTasks = desk.getByRole('region', { name: '我的任务', exact: true });
      const originalTarget = deskTasks.getByRole('button', { name: /较早的合成目标/u });
      expect(await originalTarget.count()).toBe(1);
      expect(await deskTasks.getByText('合成内部归属指令', { exact: true }).count()).toBe(0);
      await originalTarget.press('Enter');
      const targetArrangement = desk.getByRole('region', { name: '安排当前任务', exact: true });
      const openAttribution = targetArrangement.getByRole('button', { name: '请 CEO 判断项目归属', exact: true });
      const originalCard = targetArrangement.getByRole('combobox', { name: /较早的合成目标/u });
      await openAttribution.waitFor();
      await targetArrangement.getByText('打开归属任务，核对本次授权后再启动。', { exact: true }).waitFor();
      await targetArrangement.getByText('我自己选项目', { exact: true }).press('Enter');
      await originalCard.selectOption('owned-desk-card');
      expect(await openAttribution.count()).toBe(0);
      expect(await targetArrangement.getByRole('button', { name: '确认业务卡片', exact: true }).evaluate(button => button.classList.contains('button-primary'))).toBe(true);
      const olderJudgment = targetArrangement.locator('summary').filter({ hasText: /^CEO 归属判断$/u });
      await olderJudgment.press('Enter');
      await openAttribution.press('Enter');
      await desk.getByRole('heading', { name: 'CEO 判断归属 · 较早的合成目标', exact: true }).waitFor();
      const taskProgress = desk.getByRole('region', { name: '当前任务进展', exact: true });
      await taskProgress.getByText('核对本次归属授权，再决定是否启动。', { exact: true }).waitFor();
      expect(await taskProgress.getByRole('button', { name: '查看分工计划', exact: true }).count()).toBe(0);
      const attributionRecord = desk.locator('details.current-task-record');
      const executionInstructions = attributionRecord.getByText('归属判断的运行指令', { exact: true });
      const internalGoal = attributionRecord.getByText('合成内部归属指令', { exact: true });
      expect(await executionInstructions.isVisible()).toBe(false);
      await taskProgress.getByRole('button', { name: '查看归属授权', exact: true }).press('Enter');
      await attributionRecord.getByText('CEO 归属授权：未授权', { exact: true }).and(desk.locator(':focus')).waitFor();
      await attributionRecord.getByText('CEO 可在授权范围内关联或新建业务卡片，也可请你确认。归属完成后，回到原目标继续交办。', { exact: true }).waitFor();
      expect(await internalGoal.isVisible()).toBe(false);
      await executionInstructions.press('Enter');
      await internalGoal.waitFor();
      await desk.getByRole('button', { name: '返回任务安排', exact: true }).press('Enter');
      expect(await originalCard.inputValue()).toBe('owned-desk-card');
      await targetArrangement.getByRole('button', { name: '取消修改', exact: true }).press('Enter');
      await openAttribution.waitFor();
      await targetArrangement.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await deskTasks.getByRole('button', { name: /合成待启动分步.*子任务待启动/u }).waitFor();
      await deskTasks.getByRole('button', { name: /合成复核已结束.*待负责人核对/u }).waitFor();
      expect(await deskTasks.getByRole('button', { name: /合成正在复核.*复核人正在复核/u }).count()).toBe(0);
      await deskTasks.getByRole('button', { name: /^进行中/u }).press('Enter');
      const activeReview = deskTasks.getByRole('button', { name: /合成正在复核.*复核人正在复核/u });
      await activeReview.getByText('检查合成结果 · 第 2 轮交付 · 第 2 次复核 · 合成负责人', { exact: true }).waitFor();
      expect(await deskTasks.getByRole('button', { name: /合成复核已结束/u }).count()).toBe(0);
      const deskNav = desk.getByRole('navigation', { name: '工作台主导航' });
      const todoTab = deskNav.getByRole('button', { name: /^任务/u });
      const deskTab = deskNav.getByRole('button', { name: '交办', exact: true });
      await todoTab.press('Enter');
      const savedGoals = desk.getByRole('region', { name: '目标归属记录' });
      const savedGoalsSummary = savedGoals.locator(':scope > details > summary');
      await savedGoalsSummary.getByText('待安排', { exact: true }).waitFor();
      const savedGoal = savedGoals.getByRole('button', { name: /较早的合成目标.*继续安排/u });
      await savedGoal.press('Enter');
      await openAttribution.press('Enter');
      await desk.getByRole('heading', { name: 'CEO 判断归属 · 较早的合成目标', exact: true }).waitFor();
      await desk.getByRole('button', { name: '返回任务安排', exact: true }).press('Enter');
      await targetArrangement.getByRole('button', { name: '返回任务列表', exact: true }).press('Enter');
      await savedGoal.and(desk.locator(':focus')).waitFor();
      await savedGoalsSummary.press('Enter');
      expect(await savedGoalsSummary.evaluate(summary => summary.parentElement.open)).toBe(false);
      const taskSearch = desk.getByRole('searchbox', { name: '搜索任务' });
      const todoAttribution = desk.getByRole('region', { name: '任务筛选结果' });
      await desk.setViewportSize({ width: 1040, height: 690 });
      const workbenchHost = desk.locator('#root');
      await workbenchHost.evaluate(node => { node.style.width = '760px'; });
      await taskSearch.fill('较早的合成目标');
      expect((await taskSearch.boundingBox()).width).toBeGreaterThan(220);
      await workbenchHost.evaluate(node => { node.style.width = ''; });
      await desk.setViewportSize({ width: 720, height: 690 });
      await todoAttribution.getByRole('button', { name: /查看任务：CEO 判断归属 · 较早的合成目标.*desk-new-attribution/u }).waitFor();
      await todoAttribution.getByRole('button', { name: /查看任务：CEO 判断归属 · 较早的合成目标.*desk-earlier-attribution/u }).waitFor();
      expect(await todoAttribution.getByText('合成内部归属指令', { exact: true }).count()).toBe(0);
      await taskSearch.fill('合成内部归属指令');
      await desk.getByRole('region', { name: '任务跟进' }).getByText('没有匹配的任务', { exact: true }).waitFor();
      await taskSearch.fill('任务编号：desk-earlier-attribution');
      await todoAttribution.getByRole('button', { name: '打开任务：CEO 判断归属 · 较早的合成目标', exact: true }).waitFor();
      await taskSearch.fill('上一次搜索留下的条件');
      await deskTab.press('Enter');
      const findTask = deskTasks.getByRole('button', { name: '查找任务', exact: true });
      await findTask.press('Enter');
      await taskSearch.and(desk.locator(':focus')).waitFor();
      expect(await taskSearch.inputValue()).toBe('上一次搜索留下的条件');
      expect(await desk.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /^全部任务/u }).getAttribute('aria-pressed')).toBe('true');
      await taskSearch.fill('任务编号：desk-completed-9');
      await todoAttribution.getByText('合成已完成任务 10', { exact: true }).waitFor();
      expect(await todoAttribution.locator('article.workspace-task-row').count()).toBe(1);
      await deskTab.press('Enter');
      expect(await draftGoal.inputValue()).toBe('尚未交办的样例草稿');
      await desk.getByRole('button', { name: '已完成 10', exact: true }).press('Enter');
      await desk.getByRole('button', { name: '去待办查看全部' }).press('Enter');
      const todoResults = desk.getByRole('region', { name: '任务筛选结果' });
      await todoResults.and(desk.locator(':focus')).waitFor();
      await todoResults.getByText('合成已完成任务 10', { exact: true }).waitFor();
      expect(await taskSearch.inputValue()).toBe('');
      expect(await desk.getByRole('combobox', { name: '其他状态' }).inputValue()).toBe('completed');
      await deskTab.press('Enter');
      await desk.getByRole('button', { name: /合成已完成任务 1\s+已完成$/u }).press('Enter');
      await desk.locator('details.task-deliverables[open] > summary').and(desk.locator(':focus')).waitFor();
      await desk.getByRole('region', { name: '任务成果摘要' }).getByText('结果摘要 · 合成成果 1', { exact: true }).waitFor();
      await desk.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await desk.getByRole('button', { name: /合成已完成任务 2\s+已完成$/u }).press('Enter');
      await desk.getByText(/成果验收.*已验收 2 \/ 2 项/u).and(desk.locator(':focus')).waitFor();
      await desk.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await draftGoal.fill('查看档案时保留的目标');
      const genericSummary = desk.getByText('查看通用协作档案', { exact: true });
      await genericSummary.press('Enter');
      await genericSummary.and(desk.locator(':focus')).waitFor();
      expect(await genericSummary.evaluate(element => element.parentElement.open)).toBe(true);
      expect(await draftGoal.inputValue()).toBe('查看档案时保留的目标');
      const archiveFiles = desk.getByRole('combobox', { name: '档案文件' });
      await archiveFiles.getByRole('option', { name: '项目 合成项目', exact: true }).waitFor({ state: 'attached' });
      const pendingInArchive = desk.getByRole('list', { name: '待安排的目标', exact: true });
      const resumeArchivedGoal = pendingInArchive.getByRole('button', { name: '继续安排：较早的合成目标', exact: true });
      await resumeArchivedGoal.waitFor();
      expect(await desk.evaluate(() => window.genericPreviewPaths ?? [])).toEqual([]);
      await resumeArchivedGoal.press('Enter');
      const archivedAssignment = desk.getByRole('region', { name: '安排当前任务', exact: true });
      await archivedAssignment.getByRole('button', { name: '请 CEO 判断项目归属', exact: true }).and(desk.locator(':focus')).waitFor();
      await archivedAssignment.getByRole('button', { name: '返回协作档案', exact: true }).press('Enter');
      await resumeArchivedGoal.and(desk.locator(':focus')).waitFor();
      expect(await draftGoal.inputValue()).toBe('查看档案时保留的目标');
      const archiveOriginal = desk.getByText('查看档案原文', { exact: true });
      await archiveOriginal.press('Enter');
      const document = desk.getByLabel('档案文件正文');
      await document.getByText('较早的合成目标').waitFor();
      expect(await archiveFiles.inputValue()).toBe('00-入口/04-待归属目标.md');
      await resumeArchivedGoal.press('Enter');
      await archivedAssignment.getByRole('button', { name: '请 CEO 判断项目归属', exact: true }).press('Enter');
      await desk.getByRole('heading', { name: 'CEO 判断归属 · 较早的合成目标', exact: true }).waitFor();
      await desk.getByRole('button', { name: '返回协作档案', exact: true }).press('Enter');
      await resumeArchivedGoal.and(desk.locator(':focus')).waitFor();
      await document.getByText('较早的合成目标').waitFor();
      expect(await archiveFiles.inputValue()).toBe('00-入口/04-待归属目标.md');
      expect(await archiveFiles.locator('optgroup').evaluateAll(groups => groups.map(group => group.label))).toEqual(['入口与索引', '个人协作记录', '项目档案', '任务档案']);
      expect(await draftGoal.inputValue()).toBe('查看档案时保留的目标');
      await desk.evaluate(() => { window.previewFailurePath = 'README.md'; });
      await archiveFiles.selectOption({ label: '通用协作档案' });
      await desk.getByRole('alert').filter({ hasText: '暂时无法读取此文件。' }).waitFor();
      expect(await archiveFiles.inputValue()).toBe('README.md');
      await desk.evaluate(() => { window.previewFailurePath = ''; });
      await desk.getByRole('button', { name: '重试读取文件', exact: true }).press('Enter');
      await document.getByText('合成通用档案').waitFor();
      await archiveFiles.and(desk.locator(':focus')).waitFor();
      await archiveFiles.selectOption({ label: '任务 合成已完成任务 1' });
      const originalTask = desk.getByRole('button', { name: '打开原任务', exact: true });
      await originalTask.press('Enter');
      await desk.getByRole('region', { name: '任务成果摘要' }).getByText('结果摘要 · 合成成果 1', { exact: true }).waitFor();
      await desk.getByRole('button', { name: '返回任务档案', exact: true }).press('Enter');
      await originalTask.and(desk.locator(':focus')).waitFor();
      expect(await archiveFiles.inputValue()).toBe('02-任务档案/completed-hash.md');
      await document.getByText('已保存的合成任务档案', { exact: true }).waitFor();
      const archiveIndexes = desk.getByRole('group', { name: '常用档案', exact: true });
      await archiveIndexes.getByRole('button', { name: '使用记录', exact: true }).press('Enter');
      expect(await archiveFiles.inputValue()).toBe('01-个人档案/03-使用习惯观察.md');
      const usage = desk.getByRole('list', { name: '使用记录摘要', exact: true });
      await usage.getByText('手动交办成功保存：2 次', { exact: true }).waitFor();
      await usage.getByText('已纳入的项目：1', { exact: true }).waitFor();
      expect(await document.isVisible()).toBe(false);
      await archiveOriginal.press('Enter');
      await document.getByText('- 手动交办成功保存：2 次', { exact: false }).waitFor();
      expect(await desk.evaluate(() => window.preferenceWrites ?? [])).toEqual([]);
      await archiveIndexes.getByRole('button', { name: '项目索引', exact: true }).press('Enter');
      const projectEntry = desk.getByRole('list', { name: '项目索引', exact: true })
        .getByRole('button', { name: '合成项目', exact: true });
      await projectEntry.press('Enter');
      const projectSummary = desk.getByRole('region', { name: '档案摘要', exact: true });
      await projectSummary.getByRole('heading', { name: '合成项目', exact: true }).waitFor();
      await projectSummary.getByText('项目状态', { exact: true }).waitFor();
      await projectSummary.getByText('等待输入', { exact: true }).waitFor();
      await projectSummary.getByText('2026-11-27', { exact: true }).waitFor();
      const pendingProjectGoal = projectSummary.getByText(/合成待安排目标.*fixture-goal/u);
      expect(await pendingProjectGoal.isVisible()).toBe(false);
      await projectSummary.getByText('待安排的目标 · 1 项', { exact: true }).press('Enter');
      await pendingProjectGoal.waitFor();
      expect(await projectSummary.textContent()).not.toMatch(/##|工作台中当前纳管/u);
      const moreArchiveTasks = desk.getByText('查看其余 1 项', { exact: true });
      expect(await desk.getByRole('list', { name: '关联任务', exact: true }).getByRole('button').count()).toBe(8);
      expect(await moreArchiveTasks.evaluate(el => el.parentElement.open)).toBe(false);
      await moreArchiveTasks.press('Enter');
      const linkedTask = desk.getByRole('list', { name: '其余档案', exact: true })
        .getByRole('button', { name: /合成已完成任务 2\s+已验收/u });
      await linkedTask.waitFor();
      expect(await document.isVisible()).toBe(false);
      await archiveOriginal.press('Enter');
      await document.getByText('desk-completed-1', { exact: false }).waitFor();
      await archiveOriginal.press('Enter');
      const archiveSearch = desk.getByRole('searchbox', { name: '搜索档案任务', exact: true });
      const beforeSearch = await desk.evaluate(() => window.genericPreviewPaths.length);
      await archiveSearch.fill('没有匹配的样例词');
      await desk.getByText('没有匹配的任务。', { exact: true }).waitFor();
      const searchQuery = '合成已完成任务 ２ 已验收';
      await archiveSearch.fill(searchQuery);
      const searchResults = desk.getByRole('list', { name: '关联任务', exact: true }).getByRole('button');
      const result = searchResults.filter({ hasText: /合成已完成任务 2.*已验收/u });
      await result.waitFor();
      expect(await searchResults.count()).toBe(1);
      expect(await moreArchiveTasks.isVisible()).toBe(false);
      expect(await desk.evaluate(() => window.genericPreviewPaths.length)).toBe(beforeSearch);
      await result.press('Enter');
      expect(await archiveFiles.inputValue()).toBe('02-任务档案/accepted-hash.md');
      const taskSummary = desk.getByRole('region', { name: '任务档案摘要', exact: true });
      await taskSummary.getByRole('heading', { name: '合成已完成任务 2', exact: true }).and(desk.locator(':focus')).waitFor();
      await taskSummary.getByText('已验收', { exact: true }).waitFor();
      await taskSummary.getByText('2 / 2 个步骤', { exact: true }).waitFor();
      await taskSummary.getByText('合成项目', { exact: true }).waitFor();
      expect(await document.isVisible()).toBe(false);
      await archiveOriginal.press('Enter');
      await document.getByText('已验收的合成任务档案', { exact: false }).waitFor();
      await originalTask.press('Enter');
      await desk.getByText(/成果验收.*已验收 2 \/ 2 项/u).and(desk.locator(':focus')).waitFor();
      await desk.getByRole('button', { name: '返回任务档案', exact: true }).press('Enter');
      await originalTask.and(desk.locator(':focus')).waitFor();
      expect(await archiveFiles.inputValue()).toBe('02-任务档案/accepted-hash.md');
      await document.getByText('已验收的合成任务档案', { exact: false }).waitFor();
      expect(await draftGoal.inputValue()).toBe('查看档案时保留的目标');
      await desk.getByRole('button', { name: '返回项目档案', exact: true }).press('Enter');
      await result.and(desk.locator(':focus')).waitFor();
      expect(await archiveSearch.inputValue()).toBe(searchQuery);
      await archiveSearch.fill('');
      await moreArchiveTasks.press('Enter');
      await linkedTask.press('Enter');
      await taskSummary.getByText('已验收的合成任务档案', { exact: true }).waitFor();
      expect(await document.isVisible()).toBe(false);
      await desk.getByRole('button', { name: '返回项目档案', exact: true }).press('Enter');
      await linkedTask.and(desk.locator(':focus')).waitFor();
      expect(await moreArchiveTasks.evaluate(el => el.parentElement.open)).toBe(true);
      expect(await archiveFiles.inputValue()).toBe('02-项目档案/opaque-hash.md');
      await desk.getByRole('button', { name: '返回项目索引', exact: true }).press('Enter');
      await projectEntry.and(desk.locator(':focus')).waitFor();
      expect(await archiveFiles.inputValue()).toBe('00-入口/03-项目索引.md');
      await archiveFiles.selectOption({ label: '项目 暂无进展的合成项目' });
      await projectSummary.getByText('暂无已保存的进展。', { exact: true }).waitFor();
      await desk.getByText('暂无关联任务。', { exact: true }).waitFor();
      expect(await archiveSearch.count()).toBe(0);
      expect(await document.isVisible()).toBe(false);
      await archiveOriginal.press('Enter');
      await document.getByText(/【待确认】工作台尚无已保存的项目进展/u).waitFor();
      await archiveIndexes.getByRole('button', { name: '任务索引', exact: true }).press('Enter');
      await desk.getByRole('list', { name: '任务索引', exact: true })
        .getByRole('button', { name: /合成已完成任务 1\s+已完成/u }).press('Enter');
      await document.getByText('已保存的合成任务档案', { exact: true }).waitFor();
      await desk.evaluate(() => { window.missingArchiveTask = 'partial'; });
      await desk.getByRole('button', { name: '返回任务索引', exact: true }).press('Enter');
      const taskIndex = desk.getByRole('list', { name: '任务索引', exact: true });
      await desk.getByText('有 1 项暂时无法从这里打开，可查看档案原文。', { exact: true }).waitFor();
      expect(await taskIndex.getByRole('button').count()).toBe(1);
      expect(await document.isVisible()).toBe(false);
      await archiveOriginal.press('Enter');
      await document.getByText('missing.md', { exact: false }).waitFor();
      await taskIndex.getByRole('button', { name: /合成已完成任务 1\s+已完成/u }).press('Enter');
      await document.getByText('已保存的合成任务档案', { exact: true }).waitFor();
      await desk.evaluate(() => { window.missingArchiveTask = 'all'; });
      await desk.getByRole('button', { name: '返回任务索引', exact: true }).press('Enter');
      await document.getByText('missing.md', { exact: false }).waitFor();
      expect(await desk.getByRole('list', { name: '任务索引', exact: true }).count()).toBe(0);
      const preference = desk.getByRole('textbox', { name: '希望 AI 以后怎么和你配合？', exact: true });
      const preferenceSummary = desk.getByText(/^协作偏好 · /u);
      expect(await preference.isVisible()).toBe(false);
      expect(await preferenceSummary.innerText()).toContain('未填写');
      await preferenceSummary.press('Enter');
      await preference.waitFor();
      const savePreference = desk.getByRole('button', { name: '确认保存偏好', exact: true });
      const checkPreference = desk.getByRole('button', { name: '核对保存结果', exact: true });
      await desk.evaluate(() => { window.preferenceMode = 'drop-after-write'; });
      await preference.fill('先说结论，再给依据。');
      await savePreference.press('Enter');
      await checkPreference.and(desk.locator(':focus')).waitFor();
      expect(await preferenceSummary.innerText()).toContain('待核对');
      expect(await savePreference.isEnabled()).toBe(false);
      await desk.evaluate(() => { window.preferenceReadUnavailable = true; });
      await checkPreference.press('Enter');
      await desk.getByText('暂时无法读取已保存的偏好。草稿已保留，可再次核对。', { exact: true }).waitFor();
      expect(await preference.inputValue()).toBe('先说结论，再给依据。');
      expect(await preferenceSummary.innerText()).toContain('待核对');
      expect(await savePreference.isEnabled()).toBe(false);
      await preferenceSummary.press('Enter');
      expect(await checkPreference.isVisible()).toBe(false);
      expect(await preferenceSummary.innerText()).toContain('待核对');
      await preferenceSummary.press('Enter');
      expect(await preference.inputValue()).toBe('先说结论，再给依据。');
      await desk.evaluate(() => { window.preferenceReadUnavailable = false; });
      await checkPreference.press('Enter');
      await desk.getByText('已确认保存到通用协作档案。', { exact: true }).and(desk.getByRole('status')).waitFor();
      expect(await preferenceSummary.innerText()).toContain('已保存');
      expect(await preference.inputValue()).toBe('先说结论，再给依据。');
      expect(await desk.evaluate(() => window.preferenceWrites)).toEqual(['先说结论，再给依据。']);

      await desk.evaluate(() => { window.preferenceMode = 'drop-before-write'; });
      await preference.fill('遇到风险时，先问我。');
      await savePreference.press('Enter');
      await checkPreference.press('Enter');
      await desk.getByText('已保存的内容与草稿不同。草稿已保留，可重新保存。', { exact: true }).and(desk.getByRole('status')).waitFor();
      expect(await preference.inputValue()).toBe('遇到风险时，先问我。');
      expect(await savePreference.isEnabled()).toBe(true);
      expect(await desk.evaluate(() => window.preferenceWrites)).toHaveLength(2);
      await desk.evaluate(() => { window.preferenceMode = ''; });
      await savePreference.press('Enter');
      await desk.getByText('已保存到通用协作档案。', { exact: true }).and(desk.getByRole('status')).waitFor();
      const archiveSummary = desk.getByText('查看通用协作档案', { exact: true });
      await archiveSummary.press('Enter');
      await preference.waitFor({ state: 'detached' });
      await desk.evaluate(() => { window.genericPreference = '另一窗口已保存的偏好。'; });
      await archiveSummary.press('Enter');
      await expect.poll(() => preference.inputValue()).toBe('另一窗口已保存的偏好。');
      await archiveFiles.selectOption({ label: '通用协作档案' });
      await archiveSummary.press('Enter');
      await archiveFiles.waitFor({ state: 'detached' });
      await desk.evaluate(() => { window.preferenceReadUnavailable = true; });
      await archiveSummary.press('Enter');
      await desk.getByRole('alert').filter({ hasText: '暂时无法读取通用档案，可以重新检查。' }).waitFor();
      expect(await archiveFiles.inputValue()).toBe('README.md');
      await desk.evaluate(() => {
        window.preferenceReadUnavailable = false;
        window.genericPreference = '重试后读到的协作偏好。';
      });
      await desk.getByRole('button', { name: '重新检查', exact: true }).press('Enter');
      await desk.getByText('暂时无法读取通用档案，可以重新检查。').waitFor({ state: 'hidden' });
      await archiveSummary.and(desk.locator(':focus')).waitFor();
      await expect.poll(() => preference.inputValue()).toBe('重试后读到的协作偏好。');
      expect(await archiveFiles.inputValue()).toBe('README.md');
      await desk.getByRole('button', { name: '稍后再说' }).click();
      await desk.getByRole('button', { name: '创建个人档案', exact: true }).waitFor();
      expect(await desk.getByRole('region', { name: '协作档案提示' }).count()).toBe(0);
      await archiveFiles.selectOption({ label: '待安排的目标' });
      await archiveOriginal.press('Enter');
      const archivedGoals = desk.getByLabel('档案文件正文');
      await archivedGoals.getByText('较早的合成目标', { exact: true }).waitFor();
      const input = desk.getByRole('textbox', { name: '交办目标', exact: true });
      await input.fill('合成任务：整理工作台发布说明');
      await desk.getByRole('button', { name: '保存并安排', exact: true }).click();
      await deskTasks.locator('[data-desk-target-id]').filter({ hasText: '合成任务：整理工作台发布说明' }).press('Enter');
      const guided = desk.getByRole('region', { name: '安排当前任务', exact: true });
      await guided.getByText('合成任务：整理工作台发布说明', { exact: true }).waitFor();
      await guided.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      const resumeNewGoal = deskTasks.getByRole('button', { name: /合成任务：整理工作台发布说明.*待选业务卡片/u });
      await resumeNewGoal.and(desk.locator(':focus')).waitFor();
      await genericSummary.press('Enter');
      await pendingInArchive.getByRole('button', { name: '继续安排：合成任务：整理工作台发布说明', exact: true }).waitFor();
      await archiveFiles.selectOption('00-入口/04-待归属目标.md');
      await archiveOriginal.press('Enter');
      await archivedGoals.getByText('合成任务：整理工作台发布说明', { exact: false }).waitFor();
      expect(await archiveFiles.inputValue()).toBe('00-入口/04-待归属目标.md');
      await resumeNewGoal.press('Enter');
      const cardSelect = guided.getByRole('combobox', { name: /整理工作台发布说明/u });
      expect(await desk.getByRole('searchbox', { name: '搜索任务', exact: true }).count()).toBe(0);
      expect(await guided.getByText('较早的合成目标', { exact: true }).count()).toBe(0);
      const requestAttribution = guided.getByRole('button', { name: '请 CEO 判断项目归属', exact: true });
      await requestAttribution.and(desk.locator(':focus')).waitFor();
      await guided.locator('details.unassigned-manual-choice > summary').press('Enter');
      await guided.getByRole('searchbox', { name: '筛选卡片选项' }).fill('另一合成项目');
      await guided.getByText('找到 1 张可选卡片', { exact: true }).waitFor();
      await cardSelect.selectOption('other-desk-card');
      await guided.getByRole('status').filter({ hasText: '所选卡片还没有负责人。确认卡片后可以设置。' }).waitFor();
      expect(await requestAttribution.count()).toBe(0);
      const judgment = guided.locator('summary').filter({ hasText: /^CEO 归属判断$/u });
      await judgment.press('Enter');
      await requestAttribution.waitFor();
      await judgment.press('Enter');
      expect(await desk.evaluate(() => window.targetAssociation)).toBeUndefined();
      await guided.getByRole('button', { name: '确认业务卡片', exact: true }).press('Enter');
      await guided.getByRole('button', { name: '设置卡片负责人', exact: true }).and(desk.locator(':focus')).waitFor();
      expect(await desk.evaluate(() => window.targetAssociation.cardId)).toBe('other-desk-card');
      await guided.getByRole('button', { name: '查看全部待办', exact: true }).press('Enter');
      await savedGoal.waitFor();
      expect(await savedGoalsSummary.evaluate(summary => summary.parentElement.open)).toBe(true);
      await deskTab.press('Enter');
      await input.fill('核对已匹配归属');
      await desk.getByRole('button', { name: '保存并安排', exact: true }).press('Enter');
      await deskTasks.locator('[data-desk-target-id]').filter({ hasText: '核对已匹配归属' }).press('Enter');
      await guided.getByRole('button', { name: '设置卡片负责人', exact: true }).and(desk.locator(':focus')).waitFor();
      const matchedCardSelect = guided.getByRole('combobox', { name: /核对已匹配归属/u });
      expect(await matchedCardSelect.inputValue()).toBe('card');
      expect(await guided.getByRole('button', { name: '确认业务卡片', exact: true }).count()).toBe(0);
      await guided.getByRole('searchbox', { name: '筛选卡片选项' }).fill('已有负责人的合成项目');
      await matchedCardSelect.selectOption('owned-desk-card');
      await guided.getByRole('status').filter({ hasText: '所选卡片的负责人是「合成负责人」。确认卡片后可以创建交办。' }).waitFor();
      await guided.getByRole('button', { name: '清除卡片筛选', exact: true }).press('Enter');
      await matchedCardSelect.selectOption('card');
      expect(await guided.getByRole('button', { name: '取消修改', exact: true }).count()).toBe(0);
      await matchedCardSelect.selectOption({ label: '暂不关联业务卡片' });
      await guided.getByRole('status').filter({ hasText: '取消关联后，目标会保留，可以稍后重新选卡。' }).waitFor();
      const clearAssociation = guided.getByRole('button', { name: '确认取消关联', exact: true });
      await guided.getByRole('button', { name: '保留原关联', exact: true }).press('Enter');
      await matchedCardSelect.and(desk.locator(':focus')).waitFor();
      expect(await matchedCardSelect.inputValue()).toBe('card');
      expect(await desk.evaluate(() => window.targetAssociation.cardId)).toBe('other-desk-card');
      await matchedCardSelect.selectOption({ label: '暂不关联业务卡片' });
      await clearAssociation.press('Enter');
      await matchedCardSelect.and(desk.locator(':focus')).waitFor();
      expect(await matchedCardSelect.inputValue()).toBe('');
      expect(await desk.evaluate(() => window.targetAssociation)).toMatchObject({ cardId: null, expectedCardId: 'card' });
      expect(await guided.locator('.unassigned-target-goal').innerText()).toBe('核对已匹配归属');
      await guided.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await input.fill('帮我生成协作档案');
      await desk.getByRole('button', { name: '保存并安排', exact: true }).click();
      await desk.getByRole('heading', { name: '创建个人协作档案' }).waitFor();
      await desk.getByRole('heading', { name: '通过 AI 对话整理' }).and(desk.locator(':focus')).waitFor();
      const copyPrompt = desk.getByRole('button', { name: '复制建档提示词', exact: true });
      const preview = desk.getByRole('button', { name: '核对草稿', exact: true });
      expect(await copyPrompt.evaluate(node => node.classList.contains('button-primary'))).toBe(true);
      expect(await preview.isEnabled()).toBe(false);
      expect(await desk.getByRole('button', { name: '改为逐项填写' }).count()).toBe(0);
      await desk.getByText('其他建档方式', { exact: true }).press('Enter');
      await desk.getByRole('button', { name: '改为逐项填写' }).press('Enter');
      for (let step = 0; step < 6; step++) await desk.getByRole('button', { name: '跳过', exact: true }).click();
      await desk.getByText('预览将创建的文件（13 项）', { exact: true }).waitFor();
      expect(await desk.evaluate(() => window.createdArchive)).toBeUndefined();
      await desk.getByRole('button', { name: '返回问答' }).press('Enter');
      await desk.getByRole('button', { name: '改用 AI 对话' }).press('Enter');
      await desk.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          writeText: async (value) => {
            window.copiedPrompt = value;
            if (window.clipboardUnavailable) throw new Error('fixture copy unavailable');
          },
        } });
      });
      await copyPrompt.press('Enter');
      await desk.getByRole('status').filter({ hasText: '已复制，发到你选用的 AI 会话即可开始。' }).waitFor();
      await desk.evaluate(() => { window.clipboardUnavailable = true; });
      await copyPrompt.press('Enter');
      const copyField = desk.getByRole('textbox', { name: '建档提示词' });
      await copyField.and(desk.locator(':focus')).waitFor();
      expect(await copyField.evaluate(field => field.selectionStart === 0 && field.selectionEnd === field.value.length)).toBe(true);
      expect(await desk.evaluate(() => window.copiedPrompt)).toContain('一次问一个最有用的问题');
      expect(await desk.evaluate(() => window.copiedPrompt)).toContain('旧记录与近况冲突时，先问我以哪份信息为准。');
      expect(await desk.evaluate(() => window.copiedPrompt)).not.toContain('合成任务：整理工作台发布说明');
      const paste = desk.getByRole('textbox', { name: '粘贴 AI 生成的草稿' });
      await paste.fill('{"goal":"字段不足"}');
      expect(await preview.evaluate(node => node.classList.contains('button-primary'))).toBe(true);
      expect(await copyPrompt.evaluate(node => node.classList.contains('button-primary'))).toBe(false);
      await preview.press('Enter');
      await desk.getByRole('alert').filter({ hasText: '请按建档提示词的格式重发草稿，只输出一个 JSON 对象。' }).waitFor();
      await paste.and(desk.locator(':focus')).waitFor();
      expect(await paste.getAttribute('aria-invalid')).toBe('true');
      expect(await paste.inputValue()).toBe('{"goal":"字段不足"}');
      const archiveDraft = { background: '合成背景', preference: '用中文报告', goal: '整理合成安装指南',
        status: '已有第 1 版\n待核对安装步骤', bounds: '', project: '合成项目' };
      await paste.fill('```json\n' + JSON.stringify(archiveDraft) + '\n```');
      await preview.press('Enter');
      await desk.getByRole('heading', { name: '核对并修改内容' }).and(desk.locator(':focus')).waitFor();
      const goalField = desk.getByRole('textbox', { name: '任务目标', exact: true });
      expect(await goalField.inputValue()).toBe(archiveDraft.goal);
      await goalField.fill('整理修订后的合成安装指南');
      await desk.getByRole('button', { name: '返回粘贴草稿' }).press('Enter');
      expect(JSON.parse(await paste.inputValue()).goal).toBe('整理修订后的合成安装指南');
      await desk.getByRole('button', { name: '关闭', exact: true }).press('Enter');
      const keepEditing = desk.getByRole('button', { name: '继续编辑' });
      await keepEditing.and(desk.locator(':focus')).waitFor();
      await keepEditing.press('Enter');
      await preview.press('Enter');
      await desk.getByText(/^预览将创建的文件/).press('Enter');
      await desk.getByText('04-项目档案/当前任务/00-任务入口.md', { exact: true }).press('Enter');
      await desk.getByText(/## 目标\s+整理修订后的合成安装指南/u).waitFor();
      expect(await desk.evaluate(() => window.createdArchive)).toBeUndefined();
      await desk.getByRole('button', { name: '返回粘贴草稿' }).press('Enter');
      const multiDraft = { background: '合成背景', preference: '用中文报告', bounds: '仅合成测试', projects: [
        { name: '安装项目', scope: '安装说明', status: '初稿完整', nextStep: '检查' },
        { name: '运营项目', scope: '简化发布', status: '', nextStep: '', acceptance: '列出发布步骤' },
      ], tasks: [{ name: '合成任务', goal: '流程验证', status: '', nextStep: '', projectIndex: 1, materials: '上一版说明' }] };
      await paste.fill(JSON.stringify({ ...multiDraft,
        projects: [multiDraft.projects[0], { ...multiDraft.projects[1], name: multiDraft.projects[0].name }],
        tasks: [{ ...multiDraft.tasks[0], name: '', projectIndex: 3 }],
      }));
      await preview.press('Enter');
      await desk.getByText('请处理项目或任务中的提示，再确认建档。', { exact: true }).waitFor();
      const create = desk.getByRole('button', { name: '确认新建并绑定' });
      expect(await create.isEnabled()).toBe(false);
      expect(await desk.getByText(/^预览将创建的文件/).count()).toBe(0);
      const projectsToFix = desk.locator('.personal-intake-group > summary').filter({ hasText: /^项目（2）/u });
      expect(await projectsToFix.innerText()).toContain('待核对');
      await projectsToFix.press('Enter');
      const projectToRename = projectsToFix.locator('..').locator('details.personal-intake-file').nth(1);
      await projectToRename.locator(':scope > summary').press('Enter');
      await projectToRename.getByText('项目名称重复，请改成不同的名称。', { exact: true }).waitFor();
      await projectToRename.getByRole('textbox', { name: /^项目名称/u }).fill('运营项目');
      await projectToRename.getByText(/验收、技术与发布.*已填写/u).press('Enter');
      await projectToRename.getByRole('textbox', { name: '需求与验收' }).fill('读者能按三步完成发布');

      const tasksToFix = desk.locator('.personal-intake-group > summary').filter({ hasText: /^任务（1）.*待核对/u });
      await tasksToFix.press('Enter');
      const task = desk.locator('details.personal-intake-file').filter({ has: desk.getByText(/项目归属待修正/u) });
      await task.locator(':scope > summary').press('Enter');
      await task.getByText('填写任务名称。', { exact: true }).waitFor();
      await task.getByRole('textbox', { name: /^任务名称/u }).fill('合成任务');
      expect(await create.isEnabled()).toBe(false);
      await task.getByRole('combobox', { name: /^所属项目/u }).selectOption({ label: '运营项目' });
      await desk.getByText('合成任务 · 运营项目', { exact: true }).waitFor();
      await desk.getByText(/^预览将创建的文件/).press('Enter');
      await desk.getByText(/^项目档案（\d+ 项）$/u).press('Enter');
      await desk.getByText('04-项目档案/项目-02-运营项目/00-项目入口.md', { exact: true }).press('Enter');
      await desk.getByText(/## 关联任务\s+- \[合成任务\]/u).waitFor();
      await desk.getByText('04-项目档案/项目-02-运营项目/04-需求与验收.md', { exact: true }).press('Enter');
      await desk.getByText(/# 需求与验收\s+读者能按三步完成发布/u).waitFor();
      expect(await desk.evaluate(() => window.createdArchive)).toBeUndefined();
      await desk.clock.install();
      await desk.evaluate(() => { window.holdPersonalArchiveReceipt = true; window.personalArchiveStatus = 'pending'; });
      await create.click();
      await expect.poll(() => desk.evaluate(() => window.archiveCreateRequests?.length)).toBe(1);
      await desk.clock.fastForward(15_010);
      await desk.getByRole('alert').filter({ hasText: '未收到建档结果。' }).waitFor();
      const checkSave = desk.getByRole('button', { name: '核对保存结果', exact: true });
      await checkSave.and(desk.locator(':focus')).waitFor();
      expect(await create.count()).toBe(0);
      const projectName = projectToRename.getByRole('textbox', { name: /^项目名称/u });
      expect(await projectName.inputValue()).toBe('运营项目');
      await checkSave.press('Enter');
      await desk.getByRole('alert').filter({ hasText: '建档仍在进行，请稍后再核对。' }).waitFor();
      await desk.evaluate(() => { window.personalArchiveStatus = 'saved'; });
      await checkSave.press('Enter');
      await desk.getByText('协作档案已新建并绑定。', { exact: true }).waitFor();
      await input.and(desk.locator(':focus')).waitFor();
      expect(await desk.evaluate(() => window.archiveCreateRequests.length === 1
        && window.archiveReceiptReads.length === 2
        && window.archiveReceiptReads.every(id => id === window.archiveCreateRequests[0]))).toBe(true);
      expect(await desk.evaluate(() => window.createdArchive)).toEqual({ ...multiDraft,
        projects: [multiDraft.projects[0], { ...multiDraft.projects[1], acceptance: '读者能按三步完成发布' }],
        tasks: [{ ...multiDraft.tasks[0], projectIndex: 2 }],
      });
      expect(await desk.getByRole('region', { name: '协作档案提示' }).count()).toBe(0);
      const more = desk.locator('details.assignment-utilities > summary');
      await more.press('Enter');
      await desk.getByRole('button', { name: '去同步项目', exact: true }).press('Enter');
      await desk.getByRole('button', { name: '同步到总览', exact: true }).and(desk.locator(':focus')).press('Enter');
      await desk.getByRole('status').filter({ hasText: '已同步到总览。新增 1 张卡片' }).waitFor();
      await desk.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await input.and(desk.locator(':focus')).waitFor();
      await more.press('Enter');
      expect(await desk.getByRole('button', { name: '去同步项目', exact: true }).count()).toBe(0);
      await openProjectOverview(desk);
      await desk.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
      await desk.locator('.workspace-business-card').getByRole('button', { name: '运营项目', exact: true }).press('Enter');
      const projectStatusButton = desk.getByRole('button', { name: '查看项目当前状态', exact: true });
      await projectStatusButton.press('Enter');
      await desk.getByLabel('Markdown 原文').getByText(/运营项目：待整理发布说明/).waitFor();
      await desk.getByRole('heading', { name: '02-项目当前状态.md', exact: true }).and(desk.locator(':focus')).waitFor();
      await desk.getByRole('button', { name: '返回原卡片', exact: true }).press('Enter');
      await projectStatusButton.and(desk.locator(':focus')).waitFor();
      await desk.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: '交办', exact: true }).press('Enter');
      await more.press('Enter');
      await desk.getByRole('button', { name: '关系画布', exact: true }).first().click();
      await deskNav.getByRole('button', { name: '关系画布', exact: true }).and(desk.locator('[aria-current="page"]')).waitFor();
      await desk.getByRole('button', { name: '交办', exact: true }).click();
      await more.press('Enter');
      await desk.getByRole('button', { name: '手动交办', exact: true }).click();
      await desk.getByRole('button', { name: /^任务/u }).and(desk.locator('[aria-current="page"]')).waitFor();
      await desk.getByRole('textbox', { name: '交办目标' }).waitFor();
    } finally { await desk.close(); }
  }, 50_000);

  it('restores the same task when returning to a refreshed desk', async () => {
    const returningDesk = await browser.newPage({ viewport: { width: 540, height: 660 }, serviceWorkers: 'block' });
    try {
      returningDesk.setDefaultTimeout(3500);
      await returningDesk.route('**/*', route => route.abort());
      await returningDesk.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
      await returningDesk.evaluate(() => { window.assignmentDesk = true; window.compactTodo = true; window.deskQueueScenario = 'active'; });
      await returningDesk.addScriptTag({ content: bundle });
      await returningDesk.evaluate(() => window.mount());
      const tasks = returningDesk.getByRole('region', { name: '我的任务', exact: true });
      const ongoing = tasks.getByRole('button', { name: /^进行中 \d+/u });
      const completed = tasks.getByRole('button', { name: /^已完成 \d+/u });
      const active = tasks.getByRole('button', { name: /合成正在复核.*复核人正在复核/u });
      const refresh = returningDesk.getByRole('button', { name: '刷新工作台', exact: true });
      const refreshSuccess = returningDesk.getByText('已从 DSH 刷新工作台数据', { exact: true });
      await active.waitFor();
      expect(await ongoing.getAttribute('aria-pressed')).toBe('true');
      await returningDesk.evaluate(() => { window.deskQueueScenario = 'done'; });
      await refresh.press('Enter');
      await refreshSuccess.waitFor();
      expect(await completed.getAttribute('aria-pressed'), await tasks.textContent()).toBe('true');
      await tasks.locator('button[data-desk-handoff-id="desk-completed-0"]').waitFor();

      await ongoing.press('Enter');
      await tasks.getByText('当前没有进行中的任务。', { exact: true }).waitFor();
      await returningDesk.evaluate(() => { window.deskQueueScenario = null; });
      await refresh.press('Enter');
      await refreshSuccess.waitFor();
      await active.waitFor();
      expect(await ongoing.getAttribute('aria-pressed')).toBe('true');
      await tasks.getByRole('button', { name: /^待我处理 \d+/u }).press('Enter');
      await tasks.getByRole('button', { name: /较早的合成目标/u }).waitFor();
    } finally { await returningDesk.close(); }
  }, 18_000);

  it('restores the current archive disclosure when opening the original task immediately', async () => {
    const desk = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
    try {
      const fixtureUrl = 'https://archive-fixture.test/return';
      await desk.route('**/*', route => route.request().url() === fixtureUrl
        ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
      await desk.goto(fixtureUrl);
      for (const file of ['workbench.css', 'interface.css', 'assignment-desk.css']) {
        await desk.addStyleTag({ content: fs.readFileSync(path.join(client, file), 'utf8') });
      }
      await desk.evaluate(() => { window.assignmentDesk = true; window.longArchiveList = true; });
      await desk.addScriptTag({ content: bundle });
      await desk.evaluate(() => window.mount());
      await desk.getByText('查看通用协作档案', { exact: true }).press('Enter');
      await desk.getByRole('combobox', { name: '档案文件' }).selectOption('02-任务档案/accepted-hash.md');
      const source = desk.locator('summary').filter({ hasText: /^查看档案原文$/u });
      const original = desk.getByRole('button', { name: '打开原任务', exact: true });
      const content = desk.getByLabel('档案文件正文');
      await source.waitFor();
      for (const open of [true, false]) {
        await source.evaluate((summary, action) => {
          summary.click();
          action.click();
        }, await original.elementHandle());
        await desk.getByRole('button', { name: '返回任务档案', exact: true }).press('Enter');
        await original.and(desk.locator(':focus')).waitFor();
        await content.waitFor({ state: open ? 'visible' : 'hidden', timeout: 1500 });
      }
    } finally { await desk.close(); }
  });

  it('keeps a task archive open when the bound task cannot be read', async () => {
    const archiveScope = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
    try {
      archiveScope.setDefaultTimeout(3500);
      await archiveScope.route('**/*', route => route.abort());
      await archiveScope.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
      for (const file of ['workbench.css', 'interface.css', 'assignment-desk.css']) {
        await archiveScope.addStyleTag({ content: fs.readFileSync(path.join(client, file), 'utf8') });
      }
      await archiveScope.evaluate(() => {
        window.assignmentDesk = true; window.compactTodo = true; window.archiveScoped = true;
        window.binding = { root: 'D:\\样例目录\\' + '已有协作档案'.repeat(8), bindingId: 'existing-archive', identityValid: true };
      });
      await archiveScope.addScriptTag({ content: bundle });
      await archiveScope.evaluate(() => window.mount());
      await archiveScope.locator('details.assignment-utilities > summary').press('Enter');
      await archiveScope.setViewportSize({ width: 540, height: 620 });
      const draft = archiveScope.getByRole('textbox', { name: '交办目标' });
      await draft.fill('查看详情时保留的目标草稿');
      const deskTaskList = archiveScope.getByRole('region', { name: '我的任务', exact: true });
      await deskTaskList.getByRole('button', { name: /^已完成 \d+/u }).press('Enter');
      const deskTask = archiveScope.getByRole('button', { name: /^合成已完成任务 8\s+已完成$/u });
      const rowNotice = deskTaskList.getByRole('listitem').filter({ has: deskTask }).getByRole('region', { name: '任务详情读取' });
      await archiveScope.evaluate(() => { window.holdDeskTaskRead = true; });
      await deskTask.press('Enter');
      await archiveScope.getByRole('region', { name: '任务详情读取' }).waitFor();
      await rowNotice.getByRole('status').filter({ hasText: /正在读取任务详情/u }).waitFor();
      const stopRead = rowNotice.getByRole('button', { name: '停止等待读取' });
      await stopRead.and(archiveScope.locator(':focus')).press('Enter');
      await deskTask.and(archiveScope.locator(':focus')).waitFor();
      await archiveScope.evaluate(() => { window.finishDeskTaskRead(); window.failArchiveTaskRead = true; });
      await deskTask.press('Enter');
      await rowNotice.getByText('暂时无法读取这条交办。可以在此重试，当前筛选会保留。', { exact: true }).waitFor();
      const retryRead = rowNotice.getByRole('button', { name: '重试读取任务' });
      await retryRead.and(archiveScope.locator(':focus')).waitFor();
      expect(await rowNotice.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
      expect(await draft.inputValue()).toBe('查看详情时保留的目标草稿');
      await archiveScope.evaluate(() => { window.failArchiveTaskRead = false; });
      await retryRead.press('Enter');
      await archiveScope.getByRole('heading', { name: '合成已完成任务 8', exact: true }).waitFor();
      await archiveScope.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await deskTask.and(archiveScope.locator(':focus')).waitFor();
      expect(await draft.inputValue()).toBe('查看详情时保留的目标草稿');
      await archiveScope.getByText('查看通用档案历史', { exact: true }).press('Enter');
      const fileSelect = archiveScope.getByRole('combobox', { name: '档案文件' });
      await fileSelect.selectOption('02-任务档案/completed-hash.md');
      const openOriginal = archiveScope.getByRole('button', { name: '打开原任务', exact: true });
      const reviewSection = archiveScope.locator('#task-diagnostic-review-desk-completed-0');
      const returnToDesk = archiveScope.getByRole('button', { name: '返回任务档案', exact: true });
      for (const [status, label] of [['pending_user', '待用户决策'], ['pending_review', '待独立复核'], ['accepted', '已记录接受']]) {
        await archiveScope.evaluate(status => { window.archiveReviewStatus = status; }, status);
        await openOriginal.press('Enter');
        await reviewSection.and(archiveScope.locator(':focus')).waitFor();
        await reviewSection.getByText(label, { exact: true }).waitFor();
        await returnToDesk.press('Enter');
        await openOriginal.and(archiveScope.locator(':focus')).waitFor();
        expect(await fileSelect.inputValue()).toBe('02-任务档案/completed-hash.md');
      }
      await archiveScope.evaluate(() => { window.archiveReviewStale = true; });
      await openOriginal.press('Enter');
      await archiveScope.locator('details.task-deliverables[open] > summary').and(archiveScope.locator(':focus')).waitFor();
      await returnToDesk.press('Enter');
      await openOriginal.and(archiveScope.locator(':focus')).waitFor();
      await archiveScope.evaluate(() => { window.failArchiveTaskRead = true; });
      await openOriginal.press('Enter');
      const readNotice = archiveScope.getByRole('region', { name: '任务详情读取', exact: true });
      await readNotice.getByText('暂时无法读取原任务。可以重试，当前档案会保留。', { exact: true }).waitFor();
      expect(await fileSelect.inputValue()).toBe('02-任务档案/completed-hash.md');
      await archiveScope.evaluate(() => { window.failArchiveTaskRead = false; window.archiveReviewStale = false; });
      await readNotice.getByRole('button', { name: '重试读取任务' }).press('Enter');
      await reviewSection.and(archiveScope.locator(':focus')).waitFor();
    } finally { await archiveScope.close(); }
  }, 20_000);

  it('refreshes the task list without losing the draft or current search', async () => {
    const refreshPage = await browser.newPage({ viewport: { width: 720, height: 500 }, serviceWorkers: 'block' });
    try {
      refreshPage.setDefaultTimeout(5000);
      await refreshPage.route('**/*', route => route.abort());
      await refreshPage.setContent('<div id="root"></div>');
      await refreshPage.clock.install({ time: new Date('2026-11-24T01:00:00Z') });
      await refreshPage.evaluate(() => { window.compactTodo = true; window.refreshFixture = true; });
      await refreshPage.addScriptTag({ content: bundle });
      await refreshPage.evaluate(() => window.mount());
      const refresh = refreshPage.getByRole('button', { name: '刷新工作台', exact: true });
      await refreshPage.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
      const taskList = refreshPage.getByRole('region', { name: '任务筛选结果' });
      await taskList.getByText('合成交办', { exact: true }).waitFor();
      const search = refreshPage.getByRole('searchbox', { name: '搜索任务' });
      await search.fill('合成交办');
      const feedback = refreshPage.locator('.workspace-refresh-feedback[role="status"]');

      await refreshPage.evaluate(() => { window.holdManualRefresh = true; });
      await refresh.press('Enter');
      await feedback.getByText(/正在刷新工作台/).waitFor();
      const firstRead = await feedback.locator('time').getAttribute('datetime');
      expect(new Date(firstRead).toISOString()).toBe(firstRead);
      expect(await refresh.isDisabled()).toBe(true);
      expect(await refresh.evaluate(button => button === document.activeElement)).toBe(true);
      const requestCount = await refreshPage.evaluate(() => window.todoReads.overview.length);
      await refreshPage.keyboard.press('Enter');
      expect(await refreshPage.evaluate(() => window.todoReads.overview.length)).toBe(requestCount);
      await refreshPage.clock.runFor(500);
      expect(await feedback.textContent()).toContain('正在刷新工作台');
      await refreshPage.clock.runFor(4500);
      await feedback.getByText(/仍在从 DSH 读取/).waitFor();
      expect(await taskList.getByText('合成交办', { exact: true }).isVisible()).toBe(true);
      await refreshPage.clock.runFor(10_000);
      await feedback.getByText(/本次刷新失败/).waitFor();
      expect(await feedback.locator('time').getAttribute('datetime')).toBe(firstRead);
      expect(await refresh.isEnabled()).toBe(true);
      expect(await refresh.evaluate(button => button === document.activeElement)).toBe(true);
      await refreshPage.getByText('查看刷新错误', { exact: true }).press('Enter');
      await refreshPage.getByText('读取超过 15 秒', { exact: true }).waitFor();
      expect(await search.inputValue()).toBe('合成交办');

      await refreshPage.evaluate(() => { window.failManualRefresh = true; });
      await refresh.press('Enter');
      await feedback.getByText(/本次刷新失败/).waitFor();
      expect(await feedback.locator('time').getAttribute('datetime')).toBe(firstRead);
      const refreshError = refreshPage.getByText('查看刷新错误', { exact: true });
      if ((await refreshError.locator('..').getAttribute('open')) === null) await refreshError.press('Enter');
      await refreshPage.getByText('合成宿主离线', { exact: true }).waitFor();
      await refresh.press('Enter');
      await refreshPage.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
      expect(await feedback.textContent()).toBe('');
      await refreshPage.evaluate(() => window.finishLateRefresh());
      await refreshPage.clock.runFor(1000);
      expect(await taskList.getByText('合成交办', { exact: true }).isVisible()).toBe(true);
      expect(await search.inputValue()).toBe('合成交办');

      await refreshPage.evaluate(() => { window.partialManualRefresh = true; });
      await refresh.press('Enter');
      await feedback.getByText(/本次刷新失败/).waitFor();
      expect(Date.parse(await feedback.locator('time').getAttribute('datetime'))).toBeGreaterThan(Date.parse(firstRead));
      expect(await taskList.getByText('合成交办', { exact: true }).isVisible()).toBe(true);
      expect(await search.inputValue()).toBe('合成交办');
    } finally { await refreshPage.close(); }
  }, 20_000);

  it('recovers a timed-out startup and disregards the old read', async () => {
    const timeoutPage = await browser.newPage({ serviceWorkers: 'block' });
    try {
      await timeoutPage.route('**/*', route => route.abort());
      await timeoutPage.setContent('<div id="root"></div>');
      await timeoutPage.addScriptTag({ content: bundle });
      await timeoutPage.clock.install({ time: new Date('2026-11-24T01:00:00Z') });
      await timeoutPage.evaluate(() => {
        window.holdInitialOverview = true;
        window.lateInitialOverviewEmpty = true;
        window.mount();
      });
      await timeoutPage.waitForFunction(() => typeof window.finishInitialOverview === 'function');
      const bootRetry = timeoutPage.getByRole('button', { name: '重新读取工作台' });
      await timeoutPage.getByRole('status').getByText('正在读取工作台…').waitFor();
      await timeoutPage.clock.runFor(5000);
      await bootRetry.focus();
      await timeoutPage.clock.runFor(10_000);
      await timeoutPage.getByRole('alert').getByText('读取工作台超时。请确认 DSH 已就绪，再重试。').waitFor({ timeout: 1000 });
      expect(await bootRetry.evaluate((button) => document.activeElement === button)).toBe(true);
      expect(await timeoutPage.getByRole('button', { name: '创建第一张业务卡片' }).count()).toBe(0);
      expect(await timeoutPage.evaluate(() => window.reads.archive)).toBe(0);

      await bootRetry.press('Enter');
      await timeoutPage.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
      const openCard = timeoutPage.getByRole('button', { name: '合成业务卡', exact: true });
      await openCard.press('Enter');
      const sources = timeoutPage.locator('.card-archive-sources');
      await sources.locator('summary').press('Enter');
      await sources.getByRole('status').getByText('正在检查协作档案位置…').waitFor();
      await timeoutPage.clock.runFor(15_000);
      await sources.getByRole('alert').getByText('检查协作档案位置超时。请到协作档案设置重新读取。').waitFor({ timeout: 1000 });
      await sources.getByRole('button', { name: '查看协作档案设置' }).waitFor();

      await timeoutPage.evaluate(() => {
        window.finishInitialOverview();
        window['finish-first']('expired-binding');
      });
      await timeoutPage.clock.runFor(100);
      expect(await openCard.count()).toBe(1);
      expect(await sources.getByText('合成档案来源', { exact: true }).count()).toBe(0);
      expect(await timeoutPage.evaluate(() => window.reads.sources)).toEqual([]);
    } finally { await timeoutPage.close(); }
  }, 18_000);

  it('loads task tools and archive sources on demand and disregards old reads', async ({ onTestFinished }) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
    onTestFinished(() => page.close());
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.abort());
    await page.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: bundle });
    await page.evaluate(() => { window.holdInitialOverview = true; window.mount(); });

    await page.getByText('正在读取工作台…', { exact: true }).waitFor();
    const canvas = page.getByRole('region', { name: 'Agent 与业务关系画布' });
    expect(await canvas.count()).toBe(0);
    expect(await page.getByText('CEO 日报', { exact: true }).count()).toBe(0);
    await page.waitForFunction(() => typeof window.finishInitialOverview === 'function');
    await page.evaluate(() => window.finishInitialOverview());
    await canvas.waitFor();

    await page.getByLabel('1 项待处理').waitFor();
    expect(await page.evaluate(() => window.reads)).toEqual({ full: 0, archive: 1, sources: [] });
    const nav = page.getByRole('navigation', { name: '工作台主导航' });
    await nav.getByRole('button', { name: /^任务/u }).click();
    await page.locator('#todo-task-results').getByText('合成交办').waitFor();
    expect(await page.evaluate(() => window.reads.full)).toBe(1);
    expect(await page.evaluate(() => window.modelTrialReads.length)).toBe(0);
    const trial = page.locator('details.todo-model-trial-fold');
    const trialSummary = trial.locator(':scope > summary');
    const toolsSummary = page.locator('details.todo-tools > summary');
    expect(await trialSummary.isVisible()).toBe(false);
    await toolsSummary.click();
    expect(await page.evaluate(() => window.modelTrialReads.length)).toBe(0);
    await trialSummary.click();
    await trial.getByRole('status').filter({ hasText: '正在读取测试请求记录' }).waitFor();
    await page.waitForFunction(() => window.modelTrialReads.length === 1);
    await trialSummary.click();
    await trialSummary.click();
    await page.waitForFunction(() => window.modelTrialReads.length === 2);
    await page.evaluate(() => window.modelTrialReads[1].reject(new Error('合成读取失败')));
    await trial.getByRole('alert').filter({ hasText: '测试条件读取失败' }).waitFor();
    await trial.getByRole('button', { name: '重新读取测试条件' }).press('Enter');
    await trial.getByRole('status').filter({ hasText: '正在读取测试请求记录' }).waitFor();
    expect(await trialSummary.evaluate((summary) => summary === document.activeElement && summary.parentElement.open)).toBe(true);
    await page.waitForFunction(() => window.modelTrialReads.length === 3);
    await page.evaluate(() => {
      const state = { modelTrialPreparations: [], modelTrialAttempts: [], modelTrialRunAvailable: false };
      window.modelTrialReads[0].resolve({ ...state, modelTrialRunAvailable: true });
      window.modelTrialReads[2].resolve(state);
    });
    await trial.getByText(/当前环境暂不支持安全测试请求/).waitFor();
    await toolsSummary.click();
    expect(await trialSummary.isVisible()).toBe(false);
    await toolsSummary.click();
    await page.waitForFunction(() => window.modelTrialReads.length === 4);
    await page.evaluate(() => window.modelTrialReads[3].resolve({
      modelTrialPreparations: [], modelTrialAttempts: [], modelTrialRunAvailable: false,
    }));
    await trial.getByText(/当前环境暂不支持安全测试请求/).waitFor();
    await trialSummary.click();
    await openProjectOverview(page);
    await page.getByRole('button', { name: '卡片列表', exact: true }).click();
    await page.evaluate(() => { window.holdCardLinks = true; window.rejectCardSources = true; });
    await page.getByRole('button', { name: /合成业务卡/ }).first().click();
    const links = page.locator('.card-links');
    const linksSummary = links.locator('summary');
    await linksSummary.click();
    await links.getByRole('status').filter({ hasText: '正在读取关联卡片…' }).waitFor();
    expect(await linksSummary.textContent()).toContain('读取中');
    expect(await linksSummary.textContent()).not.toContain('0 条');
    await page.evaluate(() => window.failCardLinks());
    await links.getByRole('alert').waitFor();
    expect(await linksSummary.textContent()).toContain('读取失败');
    await page.evaluate(() => {
      const setTimer = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => setTimer(callback, delay === 15_000 ? 120 : delay, ...args);
      window.restoreCardTimer = () => { window.setTimeout = setTimer; };
      window.holdCardLinks = true;
    });
    await links.getByRole('button', { name: '重新读取关联卡片' }).press('Enter');
    await links.getByRole('alert').filter({ hasText: '读取关联卡片超时' }).waitFor();
    await page.evaluate(() => window.restoreCardTimer());
    await links.getByRole('button', { name: '重新读取关联卡片' }).press('Enter');
    await links.getByText('暂无关联卡片。', { exact: true }).waitFor();
    await page.evaluate(() => window.finishCardLinks({ links: [{ cardId: 'card', relatedCardId: 'obsolete' }] }));
    expect(await linksSummary.textContent()).toContain('0 条');
    expect(await linksSummary.evaluate(el => el === document.activeElement)).toBe(true);
    const source = page.locator('.card-archive-sources');
    const sourceSummary = source.locator('summary');
    await sourceSummary.click();
    await source.getByRole('status').filter({ hasText: '正在检查协作档案位置…' }).waitFor();
    expect(await sourceSummary.textContent()).not.toContain('0 项');
    await page.evaluate(() => window['finish-first']('first-binding'));
    await source.getByRole('alert').waitFor();
    expect(await sourceSummary.textContent()).toContain('读取失败');
    await source.getByRole('button', { name: '重新读取档案来源' }).press('Enter');
    await source.getByText('合成档案来源').waitFor();
    expect(await sourceSummary.textContent()).toContain('1 项');
    expect(await sourceSummary.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await page.evaluate(() => window.reads.sources)).toEqual([['first', 'card'], ['first', 'card']]);

    await page.evaluate(() => window.mount(1));
    await page.waitForFunction(() => typeof window['finish-second'] === 'function');
    await source.getByRole('status').filter({ hasText: '正在检查协作档案位置…' }).waitFor();
    await page.evaluate(() => window.mount());
    await page.waitForFunction(() => window.reads.archive === 3);
    const priorSources = await page.evaluate(() => window.reads.sources);
    await page.evaluate(() => {
      window['finish-first'](null);
      window['finish-second']('obsolete-binding');
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await source.getByText('未绑定协作档案。', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.reads.sources)).toEqual(priorSources);
    expect(errors).toEqual([]);

  }, 20_000);

  it('loads compact tasks and restores search after a task detail read', async ({ onTestFinished }) => {
    const todo = await browser.newPage({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
    onTestFinished(() => todo.close());
    todo.setDefaultTimeout(6000);
    const todoErrors = [];
    todo.on('pageerror', error => todoErrors.push(error.message));
    await todo.route('**/*', route => route.abort());
    await todo.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
    await todo.evaluate(() => { window.compactTodo = true; window.reportReviews = true; });
    await todo.addScriptTag({ content: bundle });
    await todo.evaluate(() => window.mount());
    await todo.getByLabel('1 项待处理').waitFor();
    expect(await todo.locator('.overview-card-list, .overview-project-list').count()).toBe(0);
    await openProjectOverview(todo);
    const view = todo.locator('.overview-view-switch');
    await view.getByRole('button', { name: '卡片列表', exact: true }).click();
    await todo.getByRole('searchbox', { name: '查找卡片' }).fill('合成');
    await todo.locator('.overview-card-list').getByText('合成业务卡', { exact: true }).waitFor();
    const nav = todo.getByRole('navigation', { name: '工作台主导航' });
    await nav.getByRole('button', { name: '项目总览', exact: true }).click();
    await todo.locator('.overview-project-list').getByText('合成项目', { exact: true }).first().waitFor();
    await nav.getByRole('button', { name: '关系画布', exact: true }).click();
    expect(await todo.locator('.overview-card-list').count()).toBe(0);
    expect(await todo.locator('.overview-project-list').count()).toBe(1);
    await view.getByRole('button', { name: '卡片列表', exact: true }).click();
    expect(await todo.getByRole('searchbox', { name: '查找卡片' }).inputValue()).toBe('合成');
    await nav.getByRole('button', { name: '关系画布', exact: true }).click();
    const report = todo.locator('details.daily-report');
    expect(await report.locator('.workspace-task-row').count()).toBe(0);
    expect(await report.locator('.review-queue-row').count()).toBe(0);
    await report.locator(':scope > summary').press('Enter');
    await report.getByText(/^当前待跟进 ·/).press('Enter');
    await report.getByText(/^验收队列 ·/).press('Enter');
    await report.locator('.workspace-task-row').getByText('合成交办', { exact: true }).waitFor();
    await report.locator('.review-queue-row').getByText('成果摘要：合成独立复核', { exact: true }).waitFor();
    await report.getByRole('heading', { name: /1 条待独立复核/ }).waitFor();
    await report.getByText('队列不随日报日期切换；任务待跟进与失败诊断分别显示。', { exact: true }).waitFor();
    const history = report.locator('.daily-review-queues > section').filter({
      has: todo.getByRole('heading', { name: /历史验收记录/ }),
    });
    await history.getByText('成果摘要：已失效的合成回执', { exact: true }).waitFor();
    await report.locator(':scope > summary').press('Enter');
    await report.locator('.workspace-task-row').waitFor({ state: 'detached' });
    expect(await report.locator('.review-queue-row').count()).toBe(0);
    await report.locator(':scope > summary').press('Enter');
    await report.getByText(/^验收队列 ·/).press('Enter');
    await report.locator('.review-queue-row').getByText('成果摘要：合成独立复核', { exact: true }).waitFor();
    await report.locator(':scope > summary').press('Enter');
    const initialOverviewReads = await todo.evaluate(() => window.todoReads.overview.length);
    await todo.getByRole('button', { name: '刷新工作台', exact: true }).click();
    await todo.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
    expect((await todo.evaluate(offset => window.todoReads.overview.slice(offset), initialOverviewReads)).at(-1)).toBeNull();
    expect(await todo.evaluate(() => window.reads.full)).toBe(0);
    await todo.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
    const taskList = todo.getByRole('region', { name: '任务筛选结果' });
    await taskList.getByText('合成交办', { exact: true }).waitFor();
    expect(await todo.evaluate(() => window.reads.full)).toBe(0);
    const search = todo.getByRole('searchbox', { name: '搜索任务' });
    await search.fill('合成 Agent');
    await taskList.getByText('合成交办', { exact: true }).waitFor();
    await openProjectOverview(todo);
    await todo.locator('details.workbench-first-use > summary').press('Enter');
    await todo.getByRole('button', { name: '按编号查找任务', exact: true }).press('Enter');
    await search.and(todo.locator(':focus')).waitFor();
    expect(await search.inputValue()).toBe('合成 Agent');
    await taskList.getByText('合成交办', { exact: true }).waitFor();
    await todo.waitForFunction(() => window.todoReads.overview.includes('fixture-overview'));
    expect(await todo.evaluate(() => window.todoReads.fullRefresh)).toEqual([]);
    await todo.evaluate(() => { window.returnOnlySummary = true; });
    const open = taskList.getByRole('button', { name: '核对原会话：合成交办', exact: true });
    expect(await open.getAttribute('aria-describedby')).toBeTruthy();
    await open.click();
    await todo.getByText('当前任务详情不可用。', { exact: true }).waitFor();
    expect(await todo.evaluate(() => window.reads.full)).toBe(0);
    const readNotice = todo.getByRole('region', { name: '任务详情读取' });
    await readNotice.getByRole('alert').filter({ hasText: '无法打开任务详情 · 合成交办' }).waitFor();
    await todo.evaluate(() => { window.returnOnlySummary = false; window.holdTaskDetail = true; });
    await readNotice.getByRole('button', { name: '重试读取任务' }).press('Enter');
    await readNotice.getByRole('status').filter({ hasText: '正在读取任务详情 · 合成交办' }).waitFor();
    expect(await search.inputValue()).toBe('合成 Agent');
    const stop = readNotice.getByRole('button', { name: '停止等待读取' });
    await stop.and(todo.locator(':focus')).waitFor();
    await stop.press('Enter');
    await readNotice.waitFor({ state: 'hidden' });
    await open.and(todo.locator(':focus')).waitFor();
    await todo.evaluate(() => {
      window.finishTaskDetail();
      const setTimer = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => setTimer(callback, delay === 15_000 ? 160 : delay, ...args);
      window.restoreTaskTimer = () => { window.setTimeout = setTimer; };
      window.holdTaskDetail = true;
    });
    await open.press('Enter');
    await readNotice.getByText('读取超过 15 秒', { exact: true }).waitFor();
    await taskList.getByText('合成交办', { exact: true }).waitFor();
    expect(await todo.getByRole('region', { name: '交办执行历史' }).count()).toBe(0);

    await todo.evaluate(() => {
      window.restoreTaskTimer();
      window.finishTaskDetail();
      window.failNextWorkspace = true;
    });
    await readNotice.getByRole('button', { name: '重试读取任务' }).press('Enter');
    await todo.getByRole('status').filter({ hasText: '完整任务记录读取失败' }).waitFor();
    await taskList.getByText('合成交办', { exact: true }).waitFor();
    expect(await search.inputValue()).toBe('合成 Agent');
    await todo.getByRole('button', { name: '重新读取', exact: true }).click();
    const snapshot = todo.getByRole('region', { name: '交办执行历史' }).locator('.current-task-record .task-card-snapshot');
    await snapshot.getByText('交办时的卡片资料', { exact: true }).press('Enter');
    await snapshot.getByText('合成冻结说明').waitFor();
    expect(await search.inputValue()).toBe('合成 Agent');
    expect(await todo.evaluate(() => window.todoReads.detail)).toEqual(['task', 'task', 'task', 'task']);
    expect(await todo.evaluate(() => window.reads.full)).toBe(2);
    await todo.getByRole('button', { name: '返回待办', exact: true }).click();
    const searchResult = await todo.getByRole('status').filter({ hasText: '匹配 1 条任务' }).elementHandle();
    await search.fill('合成不存在的任务');
    await todo.getByRole('status').filter({ hasText: '匹配 0 条任务' }).waitFor();
    expect(await searchResult.textContent()).toBe('匹配 0 条任务');
    await todo.getByRole('button', { name: '清除搜索', exact: true }).press('Enter');
    await todo.waitForFunction(element => element === document.activeElement, await search.elementHandle());
    await search.fill('合成 Agent');
    const count = await todo.evaluate(() => window.todoReads.overview.length);
    await todo.waitForFunction(previous => window.todoReads.overview.length > previous, count);
    expect(await todo.evaluate(() => window.todoReads.overview.at(-1))).toBeNull();
    await todo.getByRole('button', { name: '刷新工作台', exact: true }).click();
    await todo.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
    expect(await todo.evaluate(() => window.reads.full)).toBe(2);
    expect(await search.inputValue()).toBe('合成 Agent');
    await todo.getByRole('button', { name: '新建交办', exact: true }).click();
    await todo.waitForFunction(() => window.reads.full === 3);
    expect(await search.inputValue()).toBe('合成 Agent');
    expect(todoErrors).toEqual([]);

  }, 24_000);

  it('allows finding long goals without putting the full text in each task row', async () => {
    const longGoalPage = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
    try {
      longGoalPage.setDefaultTimeout(5000);
      await longGoalPage.route('**/*', route => route.abort());
      await longGoalPage.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
      const fullGoal = '合成交办标题\n' + '保留完整要求并核对原始记录。'.repeat(32) + '\n尾段唯一检索词';
      await longGoalPage.evaluate((goal) => { window.compactTodo = true; window.taskGoal = goal; }, fullGoal);
      await longGoalPage.addScriptTag({ content: bundle });
      await longGoalPage.evaluate(() => window.mount());
      await longGoalPage.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
      await longGoalPage.getByRole('searchbox', { name: '搜索任务' }).fill('尾段唯一检索词');
      const matches = longGoalPage.getByRole('region', { name: '任务筛选结果' });
      const task = matches.getByRole('article', { name: '合成交办标题…', exact: true });
      const action = task.getByRole('button', { name: '核对原会话：合成交办标题…', exact: true });
      await action.press('Enter');
      const detail = longGoalPage.getByRole('complementary', { name: '业务卡片详情' });
      await detail.getByRole('heading', { name: '合成交办标题…', exact: true }).waitFor();
      const goal = detail.locator('.task-goal-details');
      expect(await goal.locator('p').isVisible()).toBe(false);
      await goal.getByText('完整任务目标', { exact: true }).press('Enter');
      expect(await goal.locator('p').isVisible()).toBe(true);
      expect(await goal.locator('p').textContent()).toBe(fullGoal);
      await detail.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
      await longGoalPage.waitForFunction(element => element === document.activeElement, await action.elementHandle());
    } finally { await longGoalPage.close(); }
  }, 20_000);

  it('paginates compact task history and searches beyond the visible results', async ({ onTestFinished }) => {
    const large = await browser.newPage({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
    onTestFinished(() => large.close());
    large.setDefaultTimeout(6000);
    await large.route('**/*', route => route.abort());
    await large.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
    await large.evaluate(() => { window.compactTodo = true; window.largeTodo = true; });
    await large.addScriptTag({ content: bundle });
    await large.evaluate(() => window.mount());
    await large.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
    const results = large.getByRole('region', { name: '任务筛选结果' });
    const rows = results.locator('.workspace-task-row');
    await rows.first().waitFor();
    expect(await rows.count()).toBe(50);
    await large.getByText('匹配 121 条任务', { exact: true }).waitFor();
    await results.getByRole('button', { name: '加载更多中断待跟进任务，剩余 71 条', exact: true }).press('Enter');
    await large.waitForFunction(() => {
      const row = document.activeElement;
      return document.getElementById(row?.getAttribute('aria-labelledby'))?.textContent === '合成分页任务 050';
    });
    expect(await rows.count()).toBe(100);
    const pagedAction = results.getByRole('button', { name: '核对原会话：合成分页任务 051', exact: true });
    await pagedAction.press('Enter');
    await large.getByRole('heading', { name: '合成分页任务 051', exact: true }).waitFor();
    await large.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await pagedAction.and(large.locator(':focus')).waitFor();
    expect(await rows.count()).toBe(100);
    expect(await rows.nth(51).getByRole('button').getAttribute('aria-label')).toBe('核对原会话：合成分页任务 051');
    const firstAction = results.getByRole('button', { name: '核对原会话：合成分页任务 001', exact: true });
    const secondAction = results.getByRole('button', { name: '核对原会话：合成分页任务 002', exact: true });
    await firstAction.waitFor();
    await secondAction.waitFor();
    expect(await secondAction.evaluate(button => button.getAttribute('aria-describedby').split(' ')
      .map(id => document.getElementById(id)?.textContent).join(' ')))
      .toContain('中断，结果待核对 下一步 · 核对原会话和已保存结果');
    const searchLarge = large.getByRole('searchbox', { name: '搜索任务' });
    await searchLarge.fill('合成分页任务 120');
    await results.getByText('合成分页任务 120', { exact: true }).waitFor();
    expect(await rows.count()).toBe(1);
    const clearSearch = large.getByRole('button', { name: '清除搜索', exact: true });
    await clearSearch.press('Enter');
    await searchLarge.and(large.locator(':focus')).waitFor();
    expect(await searchLarge.inputValue()).toBe('');
    await searchLarge.fill('合成分页任务 120');
    const expandMatches = large.getByRole('button', { name: '查看全部 2 条匹配', exact: true });
    await expandMatches.press('Enter');
    await results.getByText('合成分页任务 120 · 已完成旧版本', { exact: true }).waitFor();
    expect(await searchLarge.inputValue()).toBe('合成分页任务 120');
    const filters = large.getByRole('navigation', { name: '常用任务筛选' });
    const allFilter = filters.getByRole('button', { name: /^全部任务/ });
    await allFilter.and(large.locator(':focus')).waitFor();
    expect(await allFilter.getAttribute('aria-pressed')).toBe('true');
    expect(await rows.count()).toBe(2);
    const followUp = filters.getByRole('button', { name: /^执行待跟进/ });
    await followUp.press('Enter');
    await searchLarge.fill('合成分页任务 120 · 已完成旧版本');
    await large.getByText('当前筛选没有匹配的任务', { exact: true }).waitFor();
    await large.getByRole('button', { name: '查看全部 1 条匹配', exact: true }).press('Enter');
    await results.getByText('合成分页任务 120 · 已完成旧版本', { exact: true }).waitFor();
    await followUp.press('Enter');
    await searchLarge.fill('任务编号：902deb22-e31d-48ce-9036-fc492c869ff2');
    await results.getByText('合成分页任务 120 · 已完成旧版本', { exact: true }).waitFor();
    await large.getByRole('status').filter({ hasText: '按编号查找 · 全部状态 · 匹配 1 条任务' }).waitFor();
    expect(await large.getByRole('button', { name: /查看全部 .* 条匹配/ }).count()).toBe(0);
    await clearSearch.press('Enter');
    await searchLarge.and(large.locator(':focus')).waitFor();
    await large.getByText('匹配 121 条任务', { exact: true }).waitFor();
    expect(await followUp.getAttribute('aria-pressed')).toBe('true');
    expect(await rows.count()).toBe(50);
    expect(await large.evaluate(() => window.reads.full)).toBe(0);
  }, 22_000);

});

it('takes the first goal from an empty desktop through dispatch, review, and acceptance', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = await buildDesktopBootstrapFixture(client);
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const firstGoal = await browser.newPage({ viewport: { width: 540, height: 660 }, serviceWorkers: 'block' });
    try {
      firstGoal.setDefaultTimeout(3500);
      const fixtureUrl = 'https://archive-fixture.test/first-goal';
      await firstGoal.route('**/*', route => route.request().url() === fixtureUrl
        ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
      await firstGoal.goto(fixtureUrl);
      for (const file of ['workbench.css', 'interface.css', 'assignment-desk.css']) {
        await firstGoal.addStyleTag({ content: fs.readFileSync(path.join(client, file), 'utf8') });
      }
      await firstGoal.evaluate(() => { window.assignmentDesk = true; window.compactTodo = true; window.noDeskCards = true; });
      await firstGoal.addScriptTag({ content: bundle });
      await firstGoal.evaluate(() => window.mount());
      const goal = '整理第一份交付清单';
      const goalInput = firstGoal.getByRole('textbox', { name: '交办目标', exact: true });
      const tasks = firstGoal.getByRole('region', { name: '我的任务', exact: true });
      const filters = tasks.getByRole('group', { name: '筛选任务状态', exact: true });
      await tasks.getByText('交办后在这里跟进进度和验收成果。', { exact: true }).waitFor();
      const nav = firstGoal.getByRole('navigation', { name: '工作台主导航' });
      const openArchiveSettings = async () => {
        await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
        const guide = firstGoal.locator('details.workbench-first-use');
        if (!(await guide.evaluate(node => node.open))) await guide.locator(':scope > summary').press('Enter');
        await guide.getByRole('button', { name: '查看协作档案设置', exact: true }).press('Enter');
        await firstGoal.getByRole('heading', { name: '协作档案', exact: true }).waitFor();
      };
      await nav.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
      const guide = firstGoal.locator('details.workbench-first-use');
      await guide.locator(':scope > summary').press('Enter');
      const writeGoal = guide.getByRole('button', { name: '写一句目标', exact: true });
      await guide.getByText(/在「任务」跟进进度，到「验收」确认成果/).waitFor();
      await writeGoal.waitFor();
      expect(await writeGoal.evaluate(node => node.classList.contains('button-primary'))).toBe(true);
      const others = guide.getByRole('group', { name: '其他入口', exact: true });
      await others.getByRole('button', { name: '手动交办', exact: true }).waitFor();
      expect(await guide.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await writeGoal.press('Enter');
      await goalInput.and(firstGoal.locator(':focus')).waitFor();
      expect(await goalInput.inputValue()).toBe('');
      expect(await filters.count()).toBe(0);
      const shortcuts = firstGoal.getByRole('group', { name: '交办台快捷入口', exact: true });
      const more = firstGoal.locator('details.assignment-utilities > summary');
      expect(await shortcuts.isVisible()).toBe(false);
      await more.press('Enter');
      const directManualHandoff = firstGoal.getByRole('region', { name: '交办目标' })
        .getByRole('button', { name: '手动交办', exact: true });
      await directManualHandoff.waitFor();
      expect(await shortcuts.getByRole('button', { name: '手动交办', exact: true }).count()).toBe(0);
      await more.press('Enter');
      await goalInput.fill(goal);
      expect(await firstGoal.getByRole('button', { name: '保存并安排', exact: true }).evaluate(node => node.classList.contains('button-primary'))).toBe(true);
      expect(await firstGoal.getByRole('button', { name: '创建个人档案', exact: true }).evaluate(node => node.classList.contains('button-primary'))).toBe(false);
      await firstGoal.getByRole('button', { name: '保存并安排', exact: true }).press('Enter');
      await tasks.locator('[data-desk-target-id]').filter({ hasText: goal }).press('Enter');
      const guided = firstGoal.getByRole('region', { name: '安排当前任务', exact: true });
      const newCard = guided.getByRole('button', { name: '新建业务卡片', exact: true });
      await newCard.and(firstGoal.locator(':focus')).waitFor();
      await guided.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await filters.getByRole('button', { name: '待我处理 1', exact: true }).waitFor();
      const resumeGoal = tasks.getByRole('button', { name: `${goal} 目标已保存 待新建业务卡片`, exact: true });
      await resumeGoal.and(firstGoal.locator(':focus')).waitFor();
      await filters.getByRole('button', { name: '进行中 0', exact: true }).press('Enter');
      await tasks.getByText('当前没有进行中的任务。', { exact: true }).waitFor();
      await filters.getByRole('button', { name: '待我处理 1', exact: true }).press('Enter');
      await resumeGoal.press('Enter');
      await newCard.and(firstGoal.locator(':focus')).waitFor();
      expect(await guided.getByRole('combobox').count()).toBe(0);
      await newCard.press('Enter');
      const cardEditor = firstGoal.getByRole('region', { name: '卡片编辑' });
      await cardEditor.getByLabel('卡片标题').fill('交付工作卡');
      await cardEditor.getByLabel('归属项目').waitFor();
      await cardEditor.locator('[data-card-editor-owner]').waitFor();
      const settings = cardEditor.locator('.guided-card-settings > summary');
      const metricSettings = cardEditor.locator('summary').filter({ hasText: /^指标编辑与记录/ });
      const agentSettings = cardEditor.locator('summary[data-inline-agent-section]');
      await settings.waitFor();
      expect(await metricSettings.isVisible()).toBe(false);
      expect(await agentSettings.isVisible()).toBe(false);
      await settings.press('Enter');
      await cardEditor.getByLabel('卡片分组').fill('发布交付');
      await agentSettings.press('Enter');
      await cardEditor.getByRole('heading', { name: '新增 Agent', exact: true }).waitFor();
      await agentSettings.press('Enter');
      await metricSettings.press('Enter');
      const metricName = cardEditor.getByLabel('指标名称');
      await metricName.fill('发布说明篇数');
      await settings.press('Enter');
      expect(await metricName.isVisible()).toBe(false);
      const saveCard = cardEditor.getByRole('button', { name: '保存卡片', exact: true });
      expect((await saveCard.boundingBox()).y).toBeLessThan((await settings.boundingBox()).y);
      await saveCard.press('Enter');
      await metricName.and(firstGoal.locator(':focus')).waitFor();
      expect(await metricName.inputValue()).toBe('发布说明篇数');
      expect(await cardEditor.getByLabel('卡片分组').inputValue()).toBe('发布交付');
      await cardEditor.getByRole('button', { name: '取消指标编辑', exact: true }).press('Enter');
      await cardEditor.getByRole('button', { name: '完成编辑', exact: true }).press('Enter');
      const confirm = guided.getByRole('button', { name: '确认业务卡片', exact: true });
      await confirm.and(firstGoal.locator(':focus')).waitFor();
      expect(await firstGoal.evaluate(() => window.targetAssociation)).toBeUndefined();
      await confirm.press('Enter');
      await guided.getByRole('status').filter({ hasText: '已选好业务卡片。请先确认卡片负责人。' }).waitFor();
      await guided.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      await filters.getByRole('button', { name: '待我处理 1', exact: true }).press('Enter');
      await tasks.getByRole('button', { name: `${goal} 目标已保存 待设置负责人`, exact: true }).waitFor();
      await firstGoal.getByText('查看通用协作档案', { exact: true }).press('Enter');
      const savedGoalInArchive = firstGoal.getByRole('button', { name: `继续安排：${goal}`, exact: true });
      await savedGoalInArchive.getByText('待设置负责人', { exact: true }).waitFor();
      await savedGoalInArchive.press('Enter');
      await guided.getByRole('button', { name: '设置卡片负责人', exact: true }).and(firstGoal.locator(':focus')).press('Enter');
      const ownerEditor = firstGoal.getByRole('region', { name: '卡片编辑' });
      await ownerEditor.getByLabel('负责 Agent').selectOption('desk-owner');
      await ownerEditor.getByRole('button', { name: '保存负责人并返回交办', exact: true }).press('Enter');
      const createPlan = guided.getByRole('button', { name: '创建交办并打开分工', exact: true });
      await createPlan.and(firstGoal.locator(':focus')).waitFor();
      await guided.getByRole('button', { name: '返回协作档案', exact: true }).press('Enter');
      await savedGoalInArchive.getByText('待创建交办', { exact: true }).waitFor();
      await savedGoalInArchive.press('Enter');
      await createPlan.and(firstGoal.locator(':focus')).press('Enter');
      await firstGoal.getByRole('heading', { name: goal, exact: true }).waitFor();
      const firstStepTitle = firstGoal.getByRole('textbox', { name: '任务标题', exact: true });
      await firstStepTitle.and(firstGoal.locator(':focus')).waitFor();
      expect(await firstStepTitle.inputValue()).toBe(goal);
      await firstGoal.getByText('第一步已沿用交办目标。确认标题并填写验收标准，保存后可选人派发。', { exact: true }).waitFor();
      expect(await firstGoal.evaluate(() => window.guidedCreates)).toEqual(['desk-target-0']);
      const acceptance = firstGoal.getByRole('textbox', { name: '验收标准', exact: true });
      expect(await acceptance.inputValue()).toBe('');
      await expect.poll(() => acceptance.evaluate(field => {
        const bounds = field.getBoundingClientRect();
        const panel = field.closest('.detail-panel');
        return bounds.bottom <= Math.min(innerHeight, panel.getBoundingClientRect().bottom);
      })).toBe(true);
      await firstGoal.getByRole('button', { name: '返回协作档案', exact: true }).press('Enter');
      await firstGoal.getByRole('combobox', { name: '档案文件', exact: true }).and(firstGoal.locator(':focus')).waitFor();
      await filters.getByRole('button', { name: '待我处理 1', exact: true }).press('Enter');
      await tasks.getByRole('button', { name: `${goal} 待安排分工`, exact: true }).press('Enter');
      await firstGoal.getByRole('textbox', { name: '任务标题', exact: true }).and(firstGoal.locator(':focus')).waitFor();
      await firstGoal.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      const firstGoalNav = firstGoal.getByRole('navigation', { name: '工作台主导航' });
      await firstGoalNav.getByRole('button', { name: /^任务/u }).press('Enter');
      const openPlan = firstGoal.getByRole('region', { name: '任务筛选结果' }).getByRole('button', { name: `安排分工：${goal}`, exact: true });
      await openPlan.press('Enter');
      await firstGoal.getByRole('textbox', { name: '任务标题', exact: true }).and(firstGoal.locator(':focus')).waitFor();
      await firstGoal.getByRole('region', { name: '当前任务进展' }).getByRole('status').filter({ hasText: '待安排分工' }).waitFor();
      await firstGoal.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
      await openPlan.and(firstGoal.locator(':focus')).waitFor();
      await openPlan.press('Enter');
      await firstGoal.getByRole('textbox', { name: '任务标题', exact: true }).fill('编写交付清单');
      await acceptance.fill('清单包含交付物名称和验收方式');
      await firstGoal.getByRole('button', { name: '保存工作流计划', exact: true }).press('Enter');
      const workflow = firstGoal.getByRole('region', { name: '目标工作流', exact: true });
      await workflow.getByText('状态：待派发', { exact: true }).waitFor();
      const dispatchControls = workflow.getByRole('region', { name: '手动派发 · 步骤 1', exact: true });
      const dispatch = dispatchControls.getByRole('button', { name: '派发子任务', exact: true });
      await dispatch.and(firstGoal.locator(':focus')).waitFor();
      await dispatchControls.getByText('执行人 · 合成负责人', { exact: true }).waitFor();
      expect(await dispatchControls.getByRole('combobox').count()).toBe(0);
      expect(await firstGoal.evaluate(() => typeof window.finishDeskChild)).toBe('undefined');
      expect(await firstGoal.getByRole('region', { name: '成果与验收', exact: true }).count()).toBe(0);
      await firstGoal.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
      const planned = firstGoal.getByRole('region', { name: '任务筛选结果' }).getByRole('button', { name: `查看待派发步骤：${goal}`, exact: true });
      await firstGoal.setViewportSize({ width: 1160, height: 690 });
      await planned.press('Enter');
      await dispatch.and(firstGoal.locator(':focus')).waitFor();
      const taskRecord = firstGoal.locator('details.current-task-record');
      expect(await taskRecord.getByText('暂不可启动：', { exact: true }).count()).toBe(0);
      expect(await taskRecord.getByText(/受控 Native 任务需先签发未过期授权/u).count()).toBe(0);
      await firstGoal.getByRole('region', { name: '当前任务进展' })
        .getByText(/核对验收标准和执行人，再派发这一步/u).waitFor();
      await expect.poll(() => dispatch.evaluate(control => {
        const panel = control.closest('.detail-panel');
        const step = control.closest('[data-workflow-step]');
        const header = panel.querySelector(':scope > .todo-sticky-detail-head');
        const panelRect = panel.getBoundingClientRect();
        const top = Math.max(0, panelRect.top, header?.getBoundingClientRect().bottom ?? 0);
        const bottom = Math.min(innerHeight, panelRect.bottom);
        const isInView = element => {
          const { top: start, bottom: end } = element.getBoundingClientRect();
          return start >= top && end <= bottom;
        };
        return { heading: isInView(step.querySelector('h5')), criterion: isInView(step.querySelector('.workflow-step-criteria p')),
          dispatch: isInView(control) };
      })).toEqual({ heading: true, criterion: true, dispatch: true });
      expect(await dispatch.isEnabled()).toBe(true);
      const refreshRoster = firstGoal.getByRole('button', { name: '刷新工作台', exact: true });
      await firstGoal.evaluate(() => window.setDeskOwnerStatus('retired'));
      await refreshRoster.press('Enter');
      const configureExecutor = workflow.getByRole('button', { name: '前往 Agent 设置', exact: true });
      await configureExecutor.waitFor();
      expect(await dispatch.count()).toBe(0);
      await configureExecutor.press('Enter');
      const returnToStep = firstGoal.getByRole('button', { name: '返回原步骤', exact: true });
      await returnToStep.waitFor();
      await returnToStep.press('Enter');
      await configureExecutor.and(firstGoal.locator(':focus')).waitFor();
      await configureExecutor.press('Enter');
      await returnToStep.waitFor();
      await firstGoal.evaluate(() => window.setDeskOwnerStatus('enabled'));
      await refreshRoster.press('Enter');
      await firstGoal.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
      await returnToStep.press('Enter');
      await dispatch.and(firstGoal.locator(':focus')).waitFor();
      await dispatchControls.getByText('执行人 · 合成负责人', { exact: true }).waitFor();
      expect(await firstGoal.evaluate(() => typeof window.finishDeskChild)).toBe('undefined');
      const coordination = firstGoal.getByRole('button', { name: '查看协调任务授权', exact: true });
      await coordination.press('Enter');
      await taskRecord.locator('details.native-text-authorization-panel[open] > summary')
        .filter({ hasText: '未授权' }).and(firstGoal.locator(':focus')).waitFor();
      await taskRecord.getByRole('button', { name: '从授权回到任务概况', exact: true }).press('Enter');
      await coordination.and(firstGoal.locator(':focus')).waitFor();
      await firstGoal.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
      await firstGoal.setViewportSize({ width: 540, height: 660 });
      await firstGoalNav.getByRole('button', { name: '交办', exact: true }).press('Enter');
      const deskPlanned = tasks.getByRole('button', { name: `${goal} 编写交付清单 步骤待派发`, exact: true });
      await deskPlanned.press('Enter');
      await dispatch.and(firstGoal.locator(':focus')).waitFor();
      await firstGoal.getByRole('button', { name: '返回交办台', exact: true }).press('Enter');
      const newGoalDraft = firstGoal.getByRole('textbox', { name: '交办目标', exact: true });
      await newGoalDraft.fill('导入前已写好的交办草稿');
      await firstGoal.getByRole('button', { name: '稍后再说', exact: true }).press('Enter');
      const archiveDisclosure = firstGoal.getByText('查看通用协作档案', { exact: true });
      await archiveDisclosure.and(firstGoal.locator(':focus')).waitFor();
      await archiveDisclosure.press('Enter');
      await firstGoal.getByRole('combobox', { name: '档案文件', exact: true }).waitFor();
      expect(await firstGoal.getByRole('button', { name: '继续安排：' + goal, exact: true }).count()).toBe(0);
      await firstGoal.getByRole('region', { name: '协作档案', exact: true }).getByRole('button', { name: '导入已有档案', exact: true }).press('Enter');
      const archivePath = firstGoal.getByRole('textbox', { name: '档案目录', exact: true });
      await archivePath.and(firstGoal.locator(':focus')).fill('/fixture/imported');
      await firstGoal.clock.install();
      await firstGoal.evaluate(() => { window.holdImportReceipt = true; });
      const bindArchive = firstGoal.getByRole('button', { name: '绑定此档案位置', exact: true });
      await bindArchive.press('Enter');
      await expect.poll(() => firstGoal.evaluate(() => window.importRequests?.length)).toBe(1);
      await firstGoal.clock.fastForward(15_010);
      const checkBinding = firstGoal.getByRole('button', { name: '核对绑定结果', exact: true });
      await checkBinding.waitFor();
      expect(await firstGoal.getByRole('button', { name: '重新读取档案', exact: true }).count()).toBe(0);
      expect(await bindArchive.isEnabled()).toBe(false);
      expect(await archivePath.inputValue()).toBe('/fixture/imported');
      await checkBinding.press('Enter');
      await firstGoal.getByRole('status').filter({ hasText: '已核对，当前使用的是所选档案。' }).waitFor();
      expect(await firstGoal.evaluate(() => window.syncRequests ?? [])).toEqual([]);
      const backToDesk = firstGoal.getByRole('button', { name: '返回交办台', exact: true });
      await backToDesk.press('Enter');
      await newGoalDraft.and(firstGoal.locator(':focus')).waitFor();
      expect(await newGoalDraft.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= window.innerHeight;
      })).toBe(true);
      expect(await newGoalDraft.inputValue()).toBe('导入前已写好的交办草稿');
      expect(await firstGoal.evaluate(() => window.importRequests)).toEqual([
        { root: '/fixture/imported', options: { movedArchive: false, switchArchive: false } },
      ]);
      expect(await firstGoal.getByRole('region', { name: '协作档案提示' }).count()).toBe(0);
      const archiveHistory = firstGoal.getByText('查看通用档案历史', { exact: true });
      await archiveHistory.press('Enter');
      await firstGoal.getByRole('combobox', { name: '档案文件', exact: true }).waitFor();
      await openArchiveSettings();
      await firstGoal.getByRole('heading', { name: '协作档案', exact: true }).waitFor();
      await firstGoal.locator('details.archive-settings > summary').and(firstGoal.locator(':focus')).waitFor();
      await firstGoal.getByText('/fixture/imported', { exact: true }).first().waitFor();
      await firstGoal.evaluate(() => {
        window.holdImportReceipt = false;
        window.replaceBindingAfterReceipt = true;
      });
      await bindArchive.press('Enter');
      await firstGoal.getByRole('status').filter({ hasText: '当前绑定与本次选择不一致' }).waitFor();
      expect(await firstGoal.evaluate(() => window.syncRequests ?? [])).toEqual([]);
      await firstGoal.getByRole('button', { name: '恢复原位置', exact: true }).press('Enter');
      await firstGoalNav.getByRole('button', { name: '交办', exact: true }).press('Enter');
      await newGoalDraft.waitFor();
      expect(await newGoalDraft.inputValue()).toBe('导入前已写好的交办草稿');
      await firstGoal.evaluate(() => {
        window.binding = { ...window.binding, identityValid: false, unavailableReason: 'missing' };
      });
      await openArchiveSettings();
      await firstGoal.getByRole('alert').filter({ hasText: '找不到原档案目录' }).waitFor();
      await firstGoalNav.getByRole('button', { name: '交办', exact: true }).press('Enter');
      await firstGoal.getByText(/原档案暂时无法读取/u).waitFor();
      await newGoalDraft.waitFor();
      expect(await firstGoal.getByRole('button', { name: /^打开已绑定档案/u }).count()).toBe(0);

      await firstGoal.setViewportSize({ width: 1160, height: 690 });
      await firstGoalNav.getByRole('button', { name: /^任务/u }).press('Enter');
      await planned.press('Enter');
      await dispatch.press('Enter');
      const childStart = workflow.getByRole('button', { name: '查看子任务启动条件', exact: true });
      await childStart.and(firstGoal.locator(':focus')).press('Enter');
      await firstGoal.getByRole('heading', { name: '编写交付清单', exact: true }).waitFor();
      const childTaskProgress = firstGoal.getByRole('region', { name: '当前任务进展', exact: true });
      await firstGoal.getByText(/^工作流子任务/u).waitFor({ state: 'attached' });
      expect(await childTaskProgress.getByRole('button', { name: '查看分工计划', exact: true }).count()).toBe(0);
      const backToParent = firstGoal.getByRole('button', { name: '返回上一个任务：' + goal, exact: true });
      await backToParent.press('Enter');
      await childStart.and(firstGoal.locator(':focus')).waitFor();

      await firstGoal.evaluate(() => window.finishDeskChild());
      await refreshRoster.press('Enter');
      const viewResult = workflow.getByRole('button', { name: '查看本轮成果', exact: true });
      await expect.poll(() => viewResult.isEnabled()).toBe(true);
      await viewResult.press('Enter');
      await firstGoal.getByRole('heading', { name: '编写交付清单', exact: true }).waitFor();
      const result = '合成交付清单：发布说明，按清单逐项核对。';
      const output = firstGoal.getByRole('region', { name: '任务成果摘要' });
      await output.getByText('结果摘要 · ' + result, { exact: true }).waitFor();
      await firstGoalNav.getByRole('button', { name: /^任务/u }).press('Enter');
      await firstGoal.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /^全部任务/u }).press('Enter');
      const childRow = firstGoal.getByRole('region', { name: '任务筛选结果' }).getByRole('button', { name: /^查看结果：编写交付清单/u });
      await childRow.press('Enter');
      expect(await backToParent.count()).toBe(0);
      await output.getByText('结果摘要 · ' + result, { exact: true }).waitFor();
      await output.getByRole('button', { name: '查看所属交付步骤', exact: true }).waitFor();
      expect(await childTaskProgress.getByRole('button', { name: '发起成果验收', exact: true }).count()).toBe(0);
      await output.getByRole('button', { name: '查看所属交付步骤', exact: true }).press('Enter');
      const submit = workflow.getByRole('button', { name: '提交原成果供复核', exact: true });
      expect(await workflow.getByText('第 1 轮成果已提交，等待复核。', { exact: true }).count()).toBe(0);
      await submit.and(firstGoal.locator(':focus')).press('Enter');
      await workflow.getByText('第 1 轮成果已提交，等待复核。', { exact: true }).waitFor();

      const ownerReview = workflow.locator('details.workflow-owner-review');
      const selfReview = ownerReview.getByText('自行复核', { exact: true });
      await selfReview.and(firstGoal.locator(':focus')).waitFor();
      const independentReview = workflow.getByText('安排独立复核', { exact: true });
      const setupReviewer = independentReview.locator('..').getByRole('button', { name: '前往 Agent 设置', exact: true });
      expect(await setupReviewer.isVisible()).toBe(false);
      await independentReview.press('Enter');
      await setupReviewer.waitFor();
      await independentReview.press('Enter');
      if (!await ownerReview.evaluate(element => element.open)) await selfReview.press('Enter');
      await ownerReview.getByRole('combobox', { name: /^结果/u }).selectOption('passed');
      await ownerReview.getByLabel('证据或待核验原因', { exact: true }).fill('交付清单列出发布说明与逐项核对方式。');
      await ownerReview.getByLabel('复核说明', { exact: true }).fill('按验收标准核对通过。');
      await ownerReview.getByRole('button', { name: '记录复核通过', exact: true }).press('Enter');
      await workflow.getByText('第 1 轮复核已通过。请核对成果并确认验收。', { exact: true }).waitFor();
      expect(await firstGoal.evaluate(() => window.deskAccepted)).toBeUndefined();

      const taskTab = firstGoalNav.getByRole('button', { name: /^任务/u });
      const acceptanceTab = firstGoalNav.getByRole('button', { name: '验收', exact: true });
      await taskTab.press('Enter');
      const search = firstGoal.getByRole('searchbox', { name: '搜索任务', exact: true });
      const taskFilter = firstGoal.getByRole('combobox', { name: '其他状态', exact: true });
      await taskFilter.selectOption('completed');
      await search.fill('与这次交付无关的关键词');
      await acceptanceTab.press('Enter');
      const awaitingAcceptance = firstGoal.getByRole('region', { name: '待验收成果', exact: true })
        .getByRole('button', { name: new RegExp('^查看待终验任务：' + goal, 'u') });
      const acceptedHistory = firstGoal.getByRole('region', { name: '交付验收记录', exact: true });
      expect(await acceptedHistory.count()).toBe(0);
      await awaitingAcceptance.press('Enter');
      await firstGoal.getByRole('button', { name: '返回验收', exact: true }).press('Enter');
      await awaitingAcceptance.and(firstGoal.locator(':focus')).waitFor();
      await taskTab.press('Enter');
      expect(await search.inputValue()).toBe('与这次交付无关的关键词');
      expect(await taskFilter.inputValue()).toBe('completed');
      await firstGoalNav.getByRole('button', { name: '交办', exact: true }).press('Enter');
      await taskTab.press('Enter');
      expect(await search.inputValue()).toBe('与这次交付无关的关键词');
      expect(await taskFilter.inputValue()).toBe('completed');
      await acceptanceTab.press('Enter');
      await awaitingAcceptance.press('Enter');
      await workflow.getByRole('button', { name: '接受此版本', exact: true }).press('Enter');
      await workflow.getByRole('region', { name: '终验回执', exact: true }).getByText(/已确认第 1 轮交付/u).waitFor();
      expect(await firstGoal.evaluate(() => window.deskAccepted)).toMatchObject({
        handoffId: 'guided-task', stepId: 'saved-step-0', attempt: 1, resultDigest: 'a'.repeat(64),
      });
      await firstGoal.getByRole('button', { name: '返回验收', exact: true }).press('Enter');
      await firstGoal.getByText('暂无待验收成果', { exact: true }).waitFor();
      await firstGoal.getByRole('region', { name: '待验收成果', exact: true }).and(firstGoal.locator(':focus')).waitFor();
      const reopenReceipt = acceptedHistory.getByRole('button', { name: new RegExp('^查看验收回执：' + goal, 'u') });
      await reopenReceipt.press('Enter');
      await workflow.getByRole('region', { name: '终验回执', exact: true })
        .locator('[id^="workflow-delivery-acceptance-"]:focus').waitFor();
      await firstGoal.getByRole('button', { name: '返回验收', exact: true }).press('Enter');
      await reopenReceipt.and(firstGoal.locator(':focus')).waitFor();
    } finally { await firstGoal.close(); }
  } finally { await browser.close(); }
}, 30_000);

it('loads the local document library on first disclosure and keeps a preview across collapse', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = (await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { ArchiveWorkspace } from './ArchiveWorkspace.jsx';

      const stamp = '2026-11-20T00:00:00Z';
      const item = {
        id: 'synthetic-doc', name: '合成资料.txt', sourceModifiedAt: stamp,
        size: 24, sha256: 'a'.repeat(64), extraction: 'plain-text',
      };
      window.reads = { archive: 0, settings: 0, list: 0, preview: 0, confirmed: 0, cancelled: [] };
      let cancelPending;
      const adapter = {
        getArchiveLocation: async () => ({ root: null, defaultLocation: 'F:/synthetic-archive' }),
        getArchiveOverview: async () => {
          window.reads.archive++;
          return { suggestedLocation: null, sections: [] };
        },
        getImportedDocumentLibrary: async () => {
          window.reads.settings++;
          return { path: 'F:/synthetic-library', ocrLanguage: 'chi_sim', tessdataDir: 'F:/synthetic-ocr' };
        },
        listImportedDocuments: () => {
          window.reads.list++;
          return new Promise((resolve) => { window.finishList = () => resolve([item]); });
        },
        configureImportedDocumentOcr: async () => { throw Error('fixture-unexpected-ocr-write'); },
        previewImportedDocument: ({ name, operationId }) => {
          window.reads.preview++;
          if (window.reads.preview > 1) return new Promise((_, reject) => {
            cancelPending = () => reject(Error('import-preview-cancelled'));
            window.operationId = operationId;
          });
          return Promise.resolve({ ...item, name, token: 'synthetic-preview', text: '合成文本。' });
        },
        cancelImportedDocumentPreview: async (id) => {
          window.reads.cancelled.push(id);
          if (id !== window.operationId) throw Error('unexpected operation');
          cancelPending();
          return true;
        },
        confirmImportedDocument: async () => { window.reads.confirmed++; throw Error('fixture-unexpected-confirmation'); },
      };
      createRoot(document.getElementById('root')).render(React.createElement(ArchiveWorkspace, {
        adapter, onPathDirtyChange: (dirty) => { window.archiveDirty = dirty; },
      }));
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"test"' }, loader: { '.css': 'empty' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => route.request().url() === 'https://archive-fixture.test/'
      ? route.fulfill({ contentType: 'text/html', body: '<html lang="zh"><body><main id="root"></main></body></html>' })
      : route.abort());
    await page.goto('https://archive-fixture.test/');
    await page.addScriptTag({ content: bundle });
    await page.waitForFunction(() => window.reads?.archive === 1);
    const disclosure = page.locator('.archive-import-panel');
    const summary = disclosure.locator(':scope > summary');
    expect(await page.evaluate(() => ({ settings: window.reads.settings, list: window.reads.list }))).toEqual({ settings: 0, list: 0 });
    expect(await disclosure.locator('.archive-import-body').count()).toBe(0);
    await summary.press('Enter');
    await disclosure.getByText('正在读取本机资料库…').waitFor();
    await page.waitForFunction(() => window.reads.list === 1);
    await page.evaluate(() => window.finishList());
    await disclosure.getByRole('button', { name: /合成资料\.txt/ }).waitFor();
    const technical = disclosure.getByText('资料位置与识别设置', { exact: true });
    expect(await disclosure.getByLabel('本机 OCR 语言').isVisible()).toBe(false);
    await technical.click();
    expect(await disclosure.getByLabel('本机 OCR 语言').inputValue()).toBe('chi_sim');
    await technical.click();
    expect(await disclosure.getByLabel('PDF识别方式').inputValue()).toBe('auto');
    await disclosure.getByText(/不会自动开放给 Agent/).waitFor();
    const file = { name: '合成预览.txt', mimeType: 'text/plain', buffer: Buffer.from('合成文本。') };
    await disclosure.locator('input[type=file]').setInputFiles(file);
    await disclosure.getByText('待确认：合成预览.txt').waitFor();
    await page.waitForFunction(() => window.archiveDirty === true);
    await summary.press('Enter');
    await summary.press('Enter');
    await disclosure.getByText('待确认：合成预览.txt').waitFor();
    await disclosure.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForFunction(() => window.archiveDirty === false);
    await disclosure.locator('input[type=file]').setInputFiles(file);
    await disclosure.getByRole('button', { name: '取消预览', exact: true }).click();
    await disclosure.getByText('已取消本机预览，未保存资料。').waitFor();
    await page.waitForFunction(() => window.archiveDirty === false);
    const evidence = await page.evaluate(() => ({ reads: window.reads, operationId: window.operationId }));
    expect(evidence.reads).toEqual({ archive: 1, settings: 1, list: 1, preview: 2, confirmed: 0, cancelled: [evidence.operationId] });
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 30_000);
