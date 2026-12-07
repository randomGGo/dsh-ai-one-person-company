import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { cardsForSearch, agentBranchIds, attributionHistoryIds, canInspectTaskContinuation, describeTodoActivity, filterTodoGroups, pendingUserDecisionRequests, pendingWorkflowDecisions, readOverviewView, savedGoalAttributionIds, saveOverviewView, rootHandoffForWorkflowDecision, taskGoalPreview, tasksForGroups, todoActionMatchesTask, todoBadgeCount, todoCount, workflowActionChildIds, workflowDecisionAppliesToTask, WORKSPACE_TABS, WORKSPACE_TAB_HINTS, workspaceTabChangeBlocked } from '../src/client/workspace-navigation.mjs';
import { AiWorkspacePage, TodoPage } from '../src/client/WorkspacePages.jsx';
import { ArchiveWorkspace } from '../src/client/ArchiveWorkspace.jsx';

describe('workspace navigation data views', () => {
  it('counts the current step action once and keeps the worker and reviewer in task history', () => {
    const parent = { id: 'parent', goal: '主交付', cardId: 'card', execution: { status: 'completed' } };
    const worker = { id: 'worker', goal: '执行步骤', cardId: 'card', execution: { status: 'pending' } };
    const reviewer = { id: 'reviewer', goal: '审核步骤', cardId: 'card', execution: { status: 'completed' } };
    const handoffs = [parent, worker, reviewer];
    const relations = [
      { handoffId: worker.id, parentHandoffId: parent.id, stepId: 'step', role: 'executor', attempt: 2 },
      { handoffId: reviewer.id, parentHandoffId: parent.id, stepId: 'step', role: 'reviewer', attempt: 1, reviewRound: 1 },
    ];
    const step = { stepId: 'step', title: '整理并审核', status: 'dispatched', attempt: 2, executionProgress: { status: 'pending' } };
    const activeWorkflowByTask = new Map([[parent.id, step]]);
    const count = () => {
      const children = workflowActionChildIds(handoffs, relations, activeWorkflowByTask);
      return { children, badge: todoBadgeCount(handoffs, [], [], [], undefined, activeWorkflowByTask, children) };
    };
    const { children, badge } = count();
    expect([...children]).toEqual([worker.id]);
    expect(badge).toBe(1);
    const props = { handoffs, cards: [{ id: 'card', title: '交付卡' }], workflowTaskRelations: relations, pendingCount: badge,
      workflowActionChildren: children, activeWorkflowByTask, executionStatus: status => status, formatDate: () => '合成日期' };
    const followUp = renderToStaticMarkup(React.createElement(TodoPage, props));
    expect(followUp).toContain('执行待跟进，1 条任务');
    expect(followUp).toContain('待我处理 · 1 项');
    expect(followUp).toContain('子任务待启动');
    expect(followUp).toContain('执行步骤');
    const history = renderToStaticMarkup(React.createElement(TodoPage, { ...props, searchState: { filter: 'all', query: '' } }));
    expect(history).toContain('审核步骤');
    worker.execution.status = step.executionProgress.status = 'running';
    expect(count().badge).toBe(0);
    reviewer.execution.status = 'pending';
    activeWorkflowByTask.set(parent.id, { ...step, status: 'submitted', attempt: 1, reviewProgress: { status: 'pending', reviewRound: 1 } });
    expect([...count().children]).toEqual([reviewer.id]);
    expect(count().badge).toBe(1);
    reviewer.execution.status = 'running';
    activeWorkflowByTask.get(parent.id).reviewProgress.status = 'running';
    expect(count().badge).toBe(0);
    reviewer.execution.status = 'failed';
    activeWorkflowByTask.get(parent.id).reviewProgress.status = 'failed';
    expect(count().badge).toBe(1);
  });

  it('groups linked execution and review tasks under their main delivery and keeps search and filters direct', () => {
    const parent = { id: '11111111-1111-4111-8111-111111111111', cardId: 'card', goal: '主交付', execution: { status: 'completed' } };
    const executor = { id: '22222222-2222-4222-8222-222222222222', cardId: 'card', goal: '执行步骤', execution: { status: 'running' } };
    const reviewer = { id: '33333333-3333-4333-8333-333333333333', cardId: 'card', goal: '审核步骤', execution: { status: 'completed' } };
    const legacy = { id: '44444444-4444-4444-8444-444444444444', cardId: 'card', goal: '旧任务', execution: { status: 'pending' } };
    const props = { handoffs: [parent, executor, reviewer, legacy], cards: [{ id: 'card', title: '交付卡' }],
      workflowTaskRelations: [
        { handoffId: executor.id, parentHandoffId: parent.id, stepId: 'execute', role: 'executor', attempt: 1 },
        { handoffId: reviewer.id, parentHandoffId: parent.id, stepId: 'review', role: 'reviewer', attempt: 1, reviewRound: 1 },
      ], executionStatus: status => status, formatDate: () => '合成日期' };
    const render = (searchState = { filter: 'all', query: '' }) => renderToStaticMarkup(React.createElement(TodoPage, { ...props, searchState }));
    const grouped = render();
    expect(grouped).toContain('<details class="todo-workflow-child-group" open=""><summary>执行与审核子任务 <span>2</span></summary>');
    expect(grouped.indexOf('主交付')).toBeLessThan(grouped.indexOf('执行步骤'));
    expect(grouped.indexOf('主交付')).toBeLessThan(grouped.indexOf('审核步骤'));
    expect(grouped).toContain('旧任务');
    const numberMatch = render({ filter: 'all', query: executor.id });
    expect(numberMatch).toContain('执行步骤');
    expect(numberMatch).not.toContain('todo-workflow-child-group');
    expect(render({ filter: 'active', query: '' })).toContain('执行步骤');
    expect(render({ filter: 'active', query: '' })).not.toContain('todo-workflow-child-group');
    const searchMatch = render({ filter: 'all', query: '审核步骤' });
    expect(searchMatch).toContain('审核步骤');
    expect(searchMatch).not.toContain('todo-workflow-child-group');
  });

  it('keeps short task titles and bounds a single long line without splitting a surrogate pair', () => {
    const exactLimit = '目'.repeat(63) + '🔍';
    expect(taskGoalPreview(exactLimit)).toBe(exactLimit);
    expect(taskGoalPreview(exactLimit + '附加要求')).toBe(exactLimit + '…');
  });

  it('searches within the latest eight tasks, preserving the time fallback and ties', () => {
    const tasks = Array.from({ length: 10 }, (_, index) => ({
      id: String(index), goal: `合成任务 ${index}`, createdAt: `2028-01-${String(index + 1).padStart(2, '0')}`,
      execution: { status: 'pending' },
    }));
    tasks[1].execution = { status: 'running', startedAt: '2028-01-11' };
    tasks[2].execution = { status: 'completed', startedAt: '2028-01-11', completedAt: '2028-01-12' };
    tasks[3].execution = { status: 'completed', completedAt: '2028-01-12' };

    expect(filterTodoGroups(tasks, [], 'recent')[0].items.map(({ id }) => id))
      .toEqual(['2', '3', '1', '9', '8', '7', '6', '5']);
    expect(filterTodoGroups(tasks, [], 'recent', '合成任务 0')).toEqual([]);
    expect(filterTodoGroups(tasks, [], 'recent', '任务编号：0')[0].items).toEqual([tasks[0]]);
  });

  it('bounds the task result preview while searching its complete saved summary', () => {
    const tail = '附件复核标记';
    const summary = `已核对合成成果。${'复核记录包含文件版本和确认日期。'.repeat(12)}\n${tail}`;
    const goalTail = '处理方案附注';
    const task = { id: 'release-result', cardId: 'card', goal: `核对发布说明\n${goalTail}`,
      execution: { status: 'completed', result: { summary } } };
    const props = { handoffs: [task], cards: [{ id: 'card', title: '合成卡片' }],
      searchState: { filter: 'all', query: '' }, executionStatus: status => status, formatDate: () => '合成日期' };
    const render = (query) => renderToStaticMarkup(React.createElement(TodoPage, {
      ...props, searchState: { ...props.searchState, query },
    }));

    const list = render('');
    expect(list).toContain('成果摘要：已核对合成成果。');
    expect(list).not.toContain(tail);
    expect(list.indexOf('验收 · 当前成果尚未记录验收')).toBeLessThan(list.indexOf('成果摘要：'));
    expect(filterTodoGroups([task], props.cards, 'failed', tail)).toEqual([]);
    expect(filterTodoGroups([task], props.cards, 'completed', tail)[0].items).toEqual([task]);
    const resultMatch = render(tail);
    expect(resultMatch).toMatch(/成果摘要匹配：…[^<]{0,20}附件复核标记</u);
    expect(resultMatch).not.toContain('成果摘要匹配：已核对合成成果。');
    expect(resultMatch).toContain('aria-label="查看结果：核对发布说明…"');
    expect(resultMatch).toMatch(/aria-describedby="[^"]*-result-match /u);
    expect(render(goalTail)).toContain('目标匹配：核对发布说明 处理方案附注');
    expect(render(goalTail)).toMatch(/aria-describedby="[^"]*-match /u);
    expect(task.execution.result.summary).toBe(summary);
  });

  it('associates the task card and record time with the row action', () => {
    const item = { id: 'task-with-context', cardId: 'card', goal: '核对文件', execution: { status: 'pending' } };
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [item], cards: [{ id: 'card', title: '合成交付卡片' }],
      executionStatus: status => status, formatDate: () => '合成日期',
    }));
    const action = markup.match(/<button[^>]+aria-label="[^"]+：核对文件"[^>]+aria-describedby="([^"]+)"/u);
    expect(action?.[1]).toMatch(/-context .*?-time$/u);
    expect(markup).toMatch(/id="[^"]+-context">合成交付卡片/u);
    expect(markup).toMatch(/id="[^"]+-time">最近记录 合成日期/u);
  });

  it('identifies the task before the result in the pending review queue', () => {
    const resultSummary = '已提交供验收的摘要。' + '合成正文'.repeat(50) + '待决定摘要末尾';
    const task = { id: 'awaiting-review', cardId: 'card', goal: '核对合成任务', execution: { status: 'completed' } };
    const request = { id: 'review', handoffId: task.id, status: 'pending_user', risk: 'ordinary', resultSummary };
    const props = { handoffs: [task], cards: [{ id: 'card', title: '合成卡片', projectName: '合成项目' }], reviewRequests: [request],
      executionStatus: status => status, formatDate: () => '合成日期' };
    const markup = renderToStaticMarkup(React.createElement(TodoPage, props));
    expect(markup).toContain('<b>核对合成任务</b>');
    expect(markup).toContain('成果摘要：已提交供验收的摘要。');
    expect(markup).not.toContain('待决定摘要末尾');
    expect(markup).toContain('aria-label="查看任务并决定：核对合成任务 · 合成卡片 · 合成项目 · 任务编号末尾 g-review"');

    const missingCard = renderToStaticMarkup(React.createElement(TodoPage, { ...props, cards: [] }));
    expect(missingCard).toContain('待决定摘要末尾');
    expect(missingCard).toContain('当前无法打开并处理此决定');
  });

  it('distinguishes same-goal final acceptance entries by task and round', () => {
    const handoffs = ['first-00000001', 'second-00000002'].map(id => ({
      id, cardId: 'card', goal: '核对同名交付', execution: { status: 'completed' },
    }));
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs, cards: [{ id: 'card', title: '合成卡片', projectName: '合成项目' }],
      pendingDeliveryAcceptances: handoffs.map((task, index) => ({
        handoffId: task.id, stepId: 'delivery', stepTitle: '文件交付', attempt: index + 1,
      })), executionStatus: status => status, formatDate: () => '合成日期',
    }));
    for (const index of [1, 2]) {
      expect(markup).toContain(`aria-label="查看待终验任务：核对同名交付 · 合成卡片 · 合成项目 · 任务编号末尾 0000000${index} · 文件交付 · 第 ${index} 轮"`);
      expect(markup).toContain(`文件交付 · 第 ${index} 轮审核通过，等你确认`);
    }
  });

  it('keeps the local import workflow available behind a closed library disclosure', () => {
    const markup = renderToStaticMarkup(React.createElement(ArchiveWorkspace, {
      adapter: { getImportedDocumentLibrary() {}, configureImportedDocumentOcr() {} },
    }));
    expect(markup).toContain('<details class="archive-import-panel" aria-label="本机资料导入"><summary>');
    expect(markup).toContain('本机资料库');
    expect(markup).not.toContain('archive-import-body');
  });
  it('remembers only a valid local overview view and keeps the graph fallback', () => {
    let stored = 'invalid';
    const storage = { getItem: () => stored, setItem: (_, value) => { stored = value; } };
    expect(readOverviewView(storage)).toBe('graph');
    saveOverviewView('projects', storage);
    expect(readOverviewView(storage)).toBe('projects');
    saveOverviewView('invalid', storage);
    expect(readOverviewView(storage)).toBe('projects');
    expect(readOverviewView({ getItem() { throw new Error('blocked'); } })).toBe('graph');
  });

  it('puts daily work before configuration pages', () => {
    expect(WORKSPACE_TABS).toEqual([
      { id: 'overview', label: '总览' },
      { id: 'todo', label: '待办' },
      { id: 'agentSettings', label: 'Agent 设置' },
      { id: 'aiWork', label: '工作台设置' },
    ]);
    expect(WORKSPACE_TABS.every((tab) => typeof WORKSPACE_TAB_HINTS[tab.id] === 'string')).toBe(true);
  });

  it('keeps all three workbench settings destinations visible and labeled', () => {
    const markup = renderToStaticMarkup(React.createElement(AiWorkspacePage, {
      adapter: {}, preview: true, executionSettings: { maxConcurrent: 1 },
    }));
    expect(markup).toContain('协作档案');
    expect(markup).toContain('任务调度');
    expect(markup).toContain('版本与更新');
    expect(markup).toContain('aria-controls="ai-workspace-archive"');
    expect(markup).toContain('aria-controls="ai-workspace-execution"');
    expect(markup).toContain('aria-controls="ai-workspace-release"');
    expect(markup).toContain('aria-labelledby="ai-workspace-tab-archive"');
    expect(markup).toContain('aria-labelledby="ai-workspace-tab-execution"');
    expect(markup).toContain('aria-labelledby="ai-workspace-tab-release"');
  });

  it('counts person-action states and keeps system queue out of the follow-up count', () => {
    const handoffs = ['pending', 'queued', 'queued_paused', 'interrupted', 'failed', 'completed']
      .map((status, index) => ({ id: String(index), execution: { status } }));
    const groups = tasksForGroups(handoffs);
    expect(todoCount(handoffs)).toBe(4);
    expect(groups.find((group) => group.id === 'failed').items.map((item) => item.id)).toEqual(['4']);
    expect(groups.find((group) => group.id === 'completed').items.map((item) => item.id)).toEqual(['5']);
  });

  it('deduplicates the top badge across follow-up tasks and live user decisions only', () => {
    const handoffs = [
      { id: 'follow-a', execution: { status: 'pending' } },
      { id: 'follow-b', execution: { status: 'interrupted' } },
      { id: 'done', execution: { status: 'completed' } },
    ];
    const reviews = [
      { id: 'decision-a1', handoffId: 'follow-a', status: 'pending_user', resultBinding: 'current', createdAt: '2026-11-10T10:00:00Z' },
      { id: 'decision-a2', handoffId: 'follow-a', status: 'pending_user', resultBinding: 'current', createdAt: '2026-11-10T11:00:00Z' },
      { id: 'decision-done', handoffId: 'done', status: 'pending_user', resultBinding: 'current', createdAt: '2026-11-10T12:00:00Z' },
      { id: 'decision-stale', handoffId: 'stale', status: 'pending_user', resultBinding: 'stale', createdAt: '2026-11-10T13:00:00Z' },
      { id: 'decision-review', handoffId: 'review', status: 'pending_review', resultBinding: 'current', createdAt: '2026-11-10T14:00:00Z' },
    ];
    expect(todoCount(handoffs)).toBe(2);
    expect(todoBadgeCount(handoffs, reviews)).toBe(3);
    expect(pendingUserDecisionRequests(reviews).map((item) => item.id)).toEqual(['decision-done', 'decision-a2']);
  });

  it('counts pending workflow decisions once per root task and ignores answered or stale cards', () => {
    const handoffs = [{ id: 'root-a', execution: { status: 'completed' } }, { id: 'root-b', execution: { status: 'pending' } }];
    const decisions = [
      { decisionId: 'a-v1', rootHandoffId: 'root-a', status: 'pending_user' },
      { decisionId: 'a-v2', rootHandoffId: 'root-a', status: 'pending_user' },
      { decisionId: 'b', rootHandoffId: 'root-b', status: 'pending_user' },
      { decisionId: 'answered', rootHandoffId: 'root-c', status: 'answered', controlledWaitSourceValid: true },
      { decisionId: 'answered-ordinary', rootHandoffId: 'root-c', status: 'answered' },
      { decisionId: 'stale', rootHandoffId: 'root-d', status: 'stale' },
    ];
    expect(pendingWorkflowDecisions(decisions).map((item) => item.decisionId)).toEqual(['a-v1', 'a-v2', 'b', 'answered']);
    expect(todoBadgeCount(handoffs, [], decisions)).toBe(3);
    expect(rootHandoffForWorkflowDecision({ rootHandoffId: 'root-a', handoffId: 'child-a' }, [
      { id: 'child-a' }, { id: 'root-a', goal: '原工作流根任务' },
    ])).toEqual({ id: 'root-a', goal: '原工作流根任务' });
  });

  it('opens the existing B07 panel only for interrupted work or a validated controlled-wait source', () => {
    const source = { id: 'source', execution: { status: 'failed' } };
    expect(canInspectTaskContinuation(source, [])).toBe(false);
    expect(canInspectTaskContinuation(source, [{ handoffId: 'source', controlledWaitSourceValid: false }])).toBe(false);
    expect(canInspectTaskContinuation(source, [{ handoffId: 'other', controlledWaitSourceValid: true }])).toBe(false);
    expect(canInspectTaskContinuation(source, [{ handoffId: 'source', controlledWaitSourceValid: true }])).toBe(true);
    expect(canInspectTaskContinuation({ id: 'other', execution: { status: 'interrupted' } })).toBe(true);
  });

  it('routes a workflow answer to its root and a result check to the exact source request', () => {
    const source = { id: 'child', execution: { status: 'completed', requestId: 'request-1', sessionId: 'session-1' } };
    const decision = { rootHandoffId: 'root', handoffId: source.id, requestId: 'request-1', sessionId: 'session-1',
      answerReady: true, waitState: 'waiting-external', question: '接通设备了吗', blockedReason: '采集设备未就绪' };
    expect(describeTodoActivity(source, { decision })).toMatchObject({ waiting: true, label: '等待外部条件', responsible: '你',
      reason: '采集设备未就绪 · 接通设备了吗', nextAction: { handoffId: 'root', section: 'workflow' } });
    const blocked = { ...decision, waitState: 'waiting-user', answerReady: false };
    const check = describeTodoActivity(source, { decision: blocked });
    expect(check).toMatchObject({ label: '结果待核对', nextAction: { handoffId: source.id, section: 'recovery' } });
    const newerSource = { ...source, execution: { ...source.execution, requestId: 'request-2' } };
    expect(workflowDecisionAppliesToTask(blocked, source)).toBe(true);
    expect(workflowDecisionAppliesToTask(blocked, newerSource)).toBe(false);
    expect(todoActionMatchesTask(check.nextAction, source)).toBe(true);
    expect(todoActionMatchesTask(check.nextAction, newerSource)).toBe(false);
    expect(todoActionMatchesTask(check.nextAction, null)).toBe(false);
    const recent = describeTodoActivity(source, { decision: { ...decision, waitState: 'waiting-finalization' } });
    expect(recent).toMatchObject({ label: '本轮正在收尾', responsible: 'Host', nextAction: { handoffId: source.id } });
  });

  it('shows pending permission records in the waiting queue without promoting completed or granted tasks', () => {
    const [pending, granted, completed] = ['pending', 'pending', 'completed'].map((status, index) => ({
      id: String(index), goal: `permission-task-${index}`, cardId: 'card', execution: { status },
    }));
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [pending, granted, completed], cards: [{ id: 'card', title: '项目卡片' }],
      executionPermissionRequests: [pending, granted, completed].map((handoff) => ({ handoffId: handoff.id,
        status: 'recorded_unverified', ...(handoff === granted ? { grant: { status: 'active' } } : {}) })),
      busy: false, onViewHandoff() {}, executionStatus: String, formatDate: String,
    }));
    expect(markup).toContain('等待处理（1）');
    expect(markup).toContain('待核对执行权限');
    expect(markup).toContain('查看权限范围');
    expect(markup).toContain('接下来由 你 处理');
    expect(describeTodoActivity({ ...pending, execution: { status: 'queued_paused', queue: { pauseReason: '需明确继续' } } })).toMatchObject({
      label: '排队已暂停', reason: '需明确继续', nextAction: { handoffId: pending.id, label: '查看暂停队列' },
    });
    for (const pauseReason of ['RATE_LIMIT', '模型请求频率超限；需用户明确继续']) {
      expect(describeTodoActivity({ ...pending, execution: { status: 'queued_paused', queue: { pauseReason } } }))
        .toMatchObject({ label: '排队已暂停', reason: '模型请求频率超限。', next: '核对暂停原因和可用操作。' });
    }
    expect(describeTodoActivity(pending, { authorization: { status: 'active', expiresAt: 1 } }))
      .toMatchObject({ label: '待启动', reason: '执行授权已过期。', next: '核对任务范围并重新授权后，才能启动。' });
  });

  it('offers planning for a saved assignment while preserving the execution permission and workflow steps', () => {
    const handoff = { id: 'saved-assignment', execution: { status: 'pending' } };
    const planning = { arrangeSavedAssignment: true };
    expect(describeTodoActivity(handoff, planning)).toMatchObject({
      label: '待安排分工', nextAction: { handoffId: handoff.id, label: '安排分工', section: 'workflow' },
    });
    expect(describeTodoActivity(handoff)).toMatchObject({ label: '待启动', next: '查看启动条件和授权' });
    expect(describeTodoActivity(handoff, { ...planning, permission: { status: 'recorded_unverified' } }))
      .toMatchObject({ label: '待核对执行权限', nextAction: { section: 'permissions' } });
    expect(describeTodoActivity(handoff, { ...planning, activeStep: { stepId: 'step-1', status: 'planned' } }))
      .toMatchObject({ label: '步骤待派发', nextAction: { stepId: 'step-1' } });
    expect(describeTodoActivity({ ...handoff, execution: { status: 'running' } }, planning))
      .toMatchObject({ label: '正在执行' });
  });

  it.each([
    ['ceoWorkspaceRequired', '待工作区授权', '查看工作区授权'],
    ['ceoBudgetRequired', '待追加执行授权', '查看追加授权'],
  ])('opens the original task authorization by number when %s', (flag, status, action) => {
    const handoff = { id: '3200f547-cb6f-438f-a2fb-a1f352c27e3b', goal: '原代码交办',
      cardId: 'card', execution: { status: 'pending' } };
    const activeStep = { stepId: 'step-1', status: 'planned' };
    const ceoTarget = { handoffId: handoff.id, [flag]: true };
    expect(describeTodoActivity(handoff, { activeStep, ceoTarget })).toMatchObject({
      label: status, waiting: true, nextAction: { handoffId: handoff.id, label: action, section: 'workflow' },
    });
    expect(describeTodoActivity(handoff, { activeStep, ceoTarget: { ...ceoTarget, handoffId: 'other' } }))
      .toMatchObject({ label: '步骤待派发' });
    expect(describeTodoActivity(handoff, { activeStep, ceoTarget: { ...ceoTarget, ceoContinuationIssued: true } }))
      .toMatchObject({ label: '步骤待派发' });
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [handoff], cards: [{ id: 'card', title: '合成卡片' }], activeWorkflowByTask: new Map([[handoff.id, activeStep]]),
      ceoTargetsByHandoff: new Map([[handoff.id, ceoTarget]]), searchState: { filter: 'all', query: handoff.id },
      onViewHandoff() {}, executionStatus: String, formatDate: String,
    }));
    expect(markup).toContain(status);
    expect(markup).toContain(`aria-label="${action}：${handoff.goal}"`);
  });

  it('groups only idle CEO helpers with their saved goals while keeping them searchable', () => {
    const id = '3200f547-cb6f-438f-a2fb-a1f352c27e3b';
    const goal = 'CEO 判断归属 · 样例安装指南';
    const handoffs = [
      { id, goal, execution: { status: 'pending' } },
      { id: 'protected', goal: '需要决定的归属', execution: { status: 'pending' } },
      { id: 'attempted', goal: '已尝试启动的归属', execution: { status: 'pending', requestId: 'original-request' } },
      { id: 'parked', goal: '名额暂停的归属', execution: { status: 'pending', slotPark: {} } },
      { id: 'running', goal: '进行中的归属', execution: { status: 'running' } },
    ];
    const targets = [{ attributionHandoffId: id, attributionHandoffIds: ['protected', 'attempted', 'parked', 'running'] }];
    const savedGoalAttribution = savedGoalAttributionIds(handoffs, targets, new Set(['protected']));
    expect([...savedGoalAttribution]).toEqual([id]);
    const render = (filter, query = '') => renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs, cards: [], savedGoalAttribution, pendingGoals: React.createElement('span', null, '已保存目标'),
      searchState: { filter, query }, onViewHandoff() {}, executionStatus: String, formatDate: String,
    }));
    expect(render('followUp')).toContain('已保存目标');
    expect(render('all')).not.toContain(goal);
    expect(render('all')).toContain('进行中的归属');
    expect(render('followUp')).toContain('需要决定的归属');
    expect(render('recent')).not.toContain(goal);
    expect(render('followUp', '样例安装指南')).toContain(goal);
    expect(render('followUp', id)).toContain(goal);
  });

  it('keeps resolved, unstarted attribution records searchable outside default follow-up', () => {
    const id = '3200f547-cb6f-438f-a2fb-a1f352c27e3b';
    const goal = 'CEO 判断归属 · 归属历史样例';
    const handoffs = [id, 'protected', 'running', 'attempted', 'unresolved'].map(item => ({
      id: item, goal: '任务 ' + item, cardId: 'card',
      execution: item === 'running' ? { status: 'running' } : item === 'attempted'
        ? { status: 'pending', requestId: 'original-request' } : { status: 'pending' },
    }));
    const cards = [{ id: 'card', title: '样例业务卡' }];
    const targets = [
      { cardId: 'card', attributionHandoffIds: [id, 'protected', 'running'], attributionHandoffId: 'attempted' },
      { cardId: 'removed-card', attributionHandoffId: 'unresolved' },
    ];
    const attributionHistory = attributionHistoryIds(handoffs, targets, cards, new Set(['protected']));
    expect([...attributionHistory]).toEqual([id]);
    const render = (filter, query = '') => renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs, cards, displayGoals: new Map([[id, goal]]), attributionHistory,
      searchState: { filter, query }, onViewHandoff() {}, executionStatus: String, formatDate: String,
    }));
    expect(render('followUp')).not.toContain(goal);
    expect(render('waiting')).not.toContain(goal);
    expect(render('followUp')).toContain('任务 protected');
    expect(render('all')).toContain('归属判断记录');
    expect(render('all')).toContain('目标已有业务卡片');
    expect(render('followUp', '归属历史样例')).toContain(goal);
    expect(render('followUp', '任务编号：' + id)).toContain(goal);
  });

  it('renders only current user decisions and opens the existing task detail when available', () => {
    const handoff = { id: 'handoff-1', goal: '检查钓鱼视频脚本', cardId: 'card-1', snapshot: { card: { title: '钓鱼视频' } }, execution: { status: 'completed' } };
    const reviewRequests = [
      { id: 'review-old', handoffId: handoff.id, status: 'pending_user', risk: 'outside_scope', resultBinding: 'current', resultSummary: '批准脚本试做', rationale: '原始提议', escalationReason: '需要确认公开发布范围', createdAt: '2026-11-10T10:00:00.000Z', escalatedAt: '2026-11-10T10:30:00.000Z' },
      { id: 'review-new', handoffId: handoff.id, status: 'pending_user', risk: 'important', resultBinding: 'current', resultSummary: '最新验收提议', rationale: '更新后理由', createdAt: '2026-11-10T11:00:00.000Z' },
      { id: 'review-stale', handoffId: 'stale', status: 'pending_user', resultBinding: 'stale', resultSummary: '旧结果', createdAt: '2026-11-10T12:00:00.000Z' },
      { id: 'review-orphan', handoffId: 'missing', status: 'pending_user', resultBinding: 'current', risk: 'ordinary', rationale: '关联任务已丢失', createdAt: '2026-11-10T13:00:00.000Z' },
    ];
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [handoff], cards: [{ id: 'card-1', title: '钓鱼视频' }], reviewRequests, busy: false,
      onViewHandoff() {}, executionStatus: (status) => status, formatDate: (value) => `时间 ${value}`,
    }));
    expect(markup).toContain('需要你决定');
    expect(markup).toContain('最新验收提议');
    expect(markup).toContain('更新后理由');
    expect(markup).toContain('重要');
    expect(markup).toContain('时间 2026-11-10T11:00:00.000Z');
    expect(markup).not.toContain('旧结果');
    expect(markup).not.toContain('批准脚本试做');
    expect(markup).toContain('查看任务并决定');
    expect(markup).toContain('关联任务或卡片不可用，当前无法打开并处理此决定。');
    expect(markup).toContain('待跟进（0）');
  });

  it('routes an unresolved stale decision to the original workflow while leaving historical confirmations out of Todo', () => {
    const handoff = { id: 'root', goal: '合成工作流', cardId: 'card', execution: { status: 'completed' } };
    const unresolved = { decisionId: 'unresolved', rootHandoffId: handoff.id, handoffId: 'source', status: 'stale',
      needsBindingReview: true, waitState: 'binding-review', answerReady: false, attempt: 2, version: 1, question: '需核对的本轮确认',
      recommendedOptionId: 'proceed', options: [{ id: 'proceed', label: '旧选项', effect: 'continue' }] };
    const history = { ...unresolved, decisionId: 'history', needsBindingReview: undefined, question: '以前的历史确认' };
    expect(pendingWorkflowDecisions([history, unresolved])).toEqual([unresolved]);
    expect(todoBadgeCount([handoff], [], [history, unresolved])).toBe(1);
    expect(describeTodoActivity(handoff, { decision: unresolved })).toMatchObject({
      label: '待核对原确认', nextAction: { handoffId: handoff.id, section: 'workflow', label: '打开工作流核对' },
    });
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [handoff], cards: [{ id: 'card', title: '合成卡片' }], workflowDecisions: [history, unresolved],
      goalWorkflowDecisionCapability: true, onViewHandoff() {}, executionStatus: (status) => status, formatDate: (value) => value,
    }));
    expect(markup).toContain('需要你处理');
    expect(markup).toContain('需核对的本轮确认');
    expect(markup).toContain('第 2 轮');
    expect(markup).toContain('打开工作流核对');
    expect(markup).not.toContain('以前的历史确认');
    expect(markup).not.toContain('旧选项');
  });

  it('surfaces decision and execution counts with quick filters on the todo page', () => {
    const handoffs = [
      { id: 'pending', goal: '需要开始的任务', cardId: 'card-a', snapshot: { card: { title: '项目卡片' }, agent: { name: '执行 Agent' } }, execution: { status: 'pending' } },
      { id: 'running', goal: '正在运行的任务', cardId: 'card-a', snapshot: { card: { title: '项目卡片' }, agent: { name: '执行 Agent' } }, execution: { status: 'running' } },
      { id: 'failed', goal: '失败任务', cardId: 'card-a', snapshot: { card: { title: '项目卡片' }, agent: { name: '执行 Agent' } }, execution: { status: 'failed' } },
    ];
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs,
      cards: [{ id: 'card-a', title: '项目卡片' }],
      reviewRequests: [{ id: 'decision-1', handoffId: 'running', status: 'pending_user', resultBinding: 'current', createdAt: '2026-11-15T10:00:00.000Z' }],
      workflowDecisions: [],
      busy: false,
      onViewHandoff() {},
      onCompose() {},
      executionStatus: (status) => status,
      formatDate: (value) => value,
    }));

    expect(markup).toContain('任务状态与常用筛选');
    expect(markup).not.toContain('todo-status-summary-item');
    expect(markup).toContain('全部任务<span>3</span>');
    expect(markup).not.toContain('条待跟进 · 共');
    expect(markup).toContain('aria-label="正在执行，1 条任务"');
    expect(markup).toContain('需要你决定');
    expect(markup).toContain('常用任务筛选');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain('新建交办');
    expect(markup).toContain('其他状态');
    expect((markup.match(/class="todo-quick-filter(?: is-current)?"/g) ?? []).length).toBe(5);
    expect(markup).toContain('aria-label="执行待跟进，2 条任务"');
    expect(markup).toContain('失败');
    expect(markup).toContain('系统排队');
    expect(markup).toContain('value="waiting"');
    expect(markup).not.toContain('value="failed"');
    expect(markup).not.toContain('value="queued"');
    expect(markup).not.toContain('value="active"');
    expect(markup).not.toContain('value="followUp"');
    expect(markup).not.toContain('value="all"');
  });

  it('gives task result buttons a task-specific accessible name', () => {
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [{ id: 'done', goal: '核对发布说明', execution: { status: 'completed', result: { summary: '已生成结果' } } }], cards: [],
      searchState: { filter: 'all', query: '' }, busy: false, onViewHandoff() {}, executionStatus: String, formatDate: String,
    }));
    expect(markup).toContain('aria-label="查看结果：核对发布说明"');
    expect(markup).toContain('>查看结果</button>');
  });

  it('distinguishes result controls whose task titles have the same preview', () => {
    const sharedTitle = '独立复核合成交付。'.repeat(8);
    const handoffs = ['review-10000001', 'review-10000002'].map((id, index) => ({
      id, goal: `${sharedTitle}补充要求 ${index}`, cardId: 'card',
      execution: { status: 'completed', result: { summary: '已生成结果' } },
    }));
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs, cards: [{ id: 'card', title: '合成交付卡片' }],
      searchState: { filter: 'completed', query: '' }, busy: false, onViewHandoff() {}, executionStatus: String, formatDate: String,
    }));
    const preview = taskGoalPreview(handoffs[0].goal);
    expect(preview).toBe(taskGoalPreview(handoffs[1].goal));
    for (const item of handoffs) {
      expect(markup).toContain(`aria-label="查看结果：${preview} · 合成交付卡片 · 任务编号末尾 ${item.id.slice(-8)}"`);
      expect(markup).toContain(`<span aria-hidden="true"> · 编号末尾 ${item.id.slice(-8)}</span>`);
    }
    expect(markup.match(/>查看结果<\/button>/gu)).toHaveLength(2);
  });

  it('lists completed workflows waiting for user acceptance without counting their root twice', () => {
    const handoff = { id: 'root', goal: '正式双轮交付', execution: { status: 'pending' } };
    const completedWorkflowIds = new Set([handoff.id]);
    const groups = tasksForGroups([handoff], undefined, completedWorkflowIds);
    expect(filterTodoGroups([handoff], [], 'followUp', '', undefined, groups)).toEqual([]);
    expect(filterTodoGroups([handoff], [], 'all', '双轮', undefined, groups)).toEqual([
      expect.objectContaining({ id: 'completed', items: [handoff] }),
    ]);
    expect(todoCount([handoff], completedWorkflowIds)).toBe(0);
    expect(todoBadgeCount([handoff], [], [], [], completedWorkflowIds)).toBe(0);
    expect(describeTodoActivity(handoff, { completedWorkflowIds })).toMatchObject({ label: '工作流已完成', displayStatus: 'completed' });
    const acceptedAt = '2026-11-21T00:00:00.000Z';
    const completedDelivery = { handoffId: handoff.id, attempt: 2, acceptedSteps: 1, totalSteps: 1, acceptedAt };
    expect(describeTodoActivity(handoff, { completedWorkflowIds, completedDelivery })).toMatchObject({
      label: '工作流已完成', acceptanceLabel: '已接受第 2 轮', recentAt: acceptedAt, location: '终验回执',
    });
    expect(describeTodoActivity(handoff, { completedWorkflowIds,
      completedDelivery: { ...completedDelivery, attempt: null, totalSteps: 2 },
    }).acceptanceLabel).toBe('已终验 1/2 个步骤');
    const starting = { ...handoff, execution: { status: 'pending', promptIntentAt: Date.now() } };
    expect(todoCount([starting], completedWorkflowIds)).toBe(1);
    expect(describeTodoActivity(starting, { completedWorkflowIds }).label).toBe('待启动');
    const delivery = { handoffId: handoff.id, stepId: 'files', stepTitle: '确认必交文件' };
    const activity = describeTodoActivity(handoff, { deliveries: [delivery], completedWorkflowIds });
    expect(activity).toMatchObject({ label: '待用户终验', waiting: true, reason: delivery.stepTitle,
      nextAction: { handoffId: handoff.id, section: 'workflow', deliveries: [delivery] } });
    expect(filterTodoGroups([handoff], [], 'waiting', '', new Map([[handoff.id, activity]]))[0].items).toEqual([handoff]);
    const deliveries = [delivery, { ...delivery, stepId: 'report', stepTitle: '确认运行报告' }];
    expect(describeTodoActivity(handoff, { deliveries })).toMatchObject({ reason: '2 个步骤待终验', nextAction: { deliveries } });
    expect(todoBadgeCount([handoff], [], [], deliveries, completedWorkflowIds)).toBe(1);
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [{ ...handoff, cardId: 'delivery-card' }],
      cards: [{ id: 'delivery-card', title: '交付卡片' }],
      pendingDeliveryAcceptances: [{ ...deliveries[0], attempt: 2 }], completedWorkflowIds,
      busy: false, onViewHandoff() {}, executionStatus: String, formatDate: String,
    }));
    expect(markup).toContain('需要你决定');
    expect(markup).toContain('第 2 轮审核通过，等你确认');
    expect(markup).toContain('aria-label="执行待跟进，0 条任务"');
    expect(markup).toContain('没有待跟进的执行任务');
    expect(markup).not.toContain('匹配 0 条任务');
    expect(describeTodoActivity(handoff, { completedWorkflowIds, completedDelivery, deliveries }).acceptanceLabel).toBeUndefined();
  });

  it('shows the current review state separately from execution completion', () => {
    const task = { id: 'completed', execution: { status: 'completed' } };
    expect(describeTodoActivity(task).acceptanceLabel).toBe('当前成果尚未记录验收');
    expect(describeTodoActivity(task, { review: { status: 'accepted' } }).acceptanceLabel).toBe('已记录接受');
    expect(describeTodoActivity(task, { review: { status: 'pending_review' } }).label).toBe('待独立复核');
    expect(describeTodoActivity(task, { review: { status: 'pending_user' } }).label).toBe('待用户决定');
    expect(describeTodoActivity({ ...task, snapshot: { purpose: 'query' } }).acceptanceLabel).toBeUndefined();
  });

  it('uses the latest valid activity time and keeps the first source when times match', () => {
    const reviewedAt = '2026-11-20T08:00:00+08:00';
    const handoff = { id: 'root', createdAt: '2026-11-18T00:00:00Z', execution: {
      status: 'completed', startedAt: 'invalid time', completedAt: '2026-11-20T00:00:00Z',
    } };
    expect(describeTodoActivity(handoff, { deliveries: [{ reviewedAt }] }).recentAt).toBe(reviewedAt);
    expect(describeTodoActivity({ id: 'empty', createdAt: 'unknown' }).recentAt).toBeNull();
  });

  it('names the assigned Agent as the next handler while a task is running', () => {
    expect(describeTodoActivity({ id: 'running', snapshot: { agent: { name: '执行Agent' } }, execution: { status: 'running' } }))
      .toMatchObject({ label: '正在执行', responsible: '执行Agent' });
  });

  it('shows the registered reviewer state and directs ended reviews back to the owner', () => {
    const handoff = { id: 'root', execution: { status: 'completed' } };
    const step = { stepId: 'step', title: '核对交付', status: 'submitted', attempt: 2,
      reviewProgress: { reviewerAgentId: 'reviewer', reviewerName: '复核Agent', reviewRound: 2, status: 'running' } };
    expect(describeTodoActivity(handoff, { activeStep: step })).toMatchObject({
      label: '复核人正在复核', responsible: '复核Agent', reason: '核对交付 · 第 2 轮交付 · 第 2 次复核',
      nextAction: { stepId: 'step', label: '查看待复核步骤', section: 'workflow' },
    });
    expect(describeTodoActivity(handoff, { activeStep: { ...step, reviewProgress: { ...step.reviewProgress, status: 'queued' } } }))
      .toMatchObject({ label: '复核已排队', responsible: '复核Agent' });
    expect(describeTodoActivity(handoff, { activeStep: { ...step, reviewProgress: { ...step.reviewProgress, status: 'starting' } } }))
      .toMatchObject({ label: '复核人正在启动', responsible: '复核Agent' });
    expect(describeTodoActivity(handoff, { activeStep: { ...step, reviewProgress: { ...step.reviewProgress, status: 'pending', reviewerName: undefined } } }))
      .toMatchObject({ label: '复核待启动', next: '打开复核任务核对授权并启动', responsible: '你' });
    expect(describeTodoActivity(handoff, { activeStep: { ...step, reviewProgress: { ...step.reviewProgress, status: 'completed' } } }))
      .toMatchObject({ label: '待负责人核对', responsible: '负责人' });
    expect(describeTodoActivity(handoff, { activeStep: { ...step, reviewProgress: { ...step.reviewProgress, status: 'failed' } } }))
      .toMatchObject({ label: '复核失败，待负责人核对', responsible: '负责人', waiting: true });
    expect(describeTodoActivity(handoff, { activeStep: { ...step, reviewProgress: { ...step.reviewProgress, status: 'failed', resultMissing: true } } }))
      .toMatchObject({ label: '复核回合已结束，未收到复核结论', next: '可打开本次复核的 DSH 会话核对，原交付仍可查看',
        nextAction: { stepId: 'step', label: '查看待复核步骤', section: 'workflow' } });
    expect(describeTodoActivity(handoff, { activeStep: { ...step, reviewProgress: { ...step.reviewProgress, status: 'queued_paused' } } }))
      .toMatchObject({ label: '复核已暂停，待负责人恢复', responsible: '负责人' });
    expect(describeTodoActivity(handoff, { activeStep: { ...step, reviewProgress: undefined } }))
      .toMatchObject({ label: '交付待复核', reason: '核对交付 · 第 2 轮' });
  });

  it('uses the current child execution without treating a finished child as an accepted delivery', () => {
    const handoff = { id: 'root', execution: { status: 'pending' } };
    const status = value => describeTodoActivity(handoff, { activeStep: {
      status: 'dispatched', stepId: 'step', title: '准备合成成果', attempt: 2, executionProgress: { status: value, assigneeName: '合成执行人' },
    } });
    expect(status('pending')).toMatchObject({ label: '子任务待启动', responsible: '你', waiting: true });
    expect(status('running')).toMatchObject({ label: '子任务执行中', responsible: '合成执行人', waiting: false });
    expect(status('completed')).toMatchObject({ label: '子任务已完成，待提交成果', responsible: '负责人', waiting: true,
      displayStatus: 'workflow_followup', nextAction: { stepId: 'step' } });
    expect(status('completed').acceptanceLabel).toBeUndefined();
  });

  it('shows a searchable recent handoff slice without duplicating the other task groups', () => {
    const handoffs = Array.from({ length: 10 }, (_, index) => ({ id: String(index), goal: index === 9 ? 'latest match' : `task ${index}`, createdAt: `2026-11-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`, execution: { status: 'completed' } }));
    expect(filterTodoGroups(handoffs, [], 'recent').flatMap((group) => group.items.map((item) => item.id))).toEqual(['9', '8', '7', '6', '5', '4', '3', '2']);
    expect(filterTodoGroups(handoffs, [], 'recent', 'latest').flatMap((group) => group.items.map((item) => item.id))).toEqual(['9']);
    expect(filterTodoGroups(handoffs, [], 'all').flatMap((group) => group.items)).toHaveLength(10);
  });

  it('keeps single pending distinct from follow-up and combines task search with status filters', () => {
    const handoffs = [
      { id: 'pending', goal: '整理今天的数据', cardId: 'card-a', snapshot: { card: { title: '内容观察', projectName: '短视频' }, agent: { name: '内容Agent' } }, execution: { status: 'pending' } },
      { id: 'queued', goal: '排队任务', cardId: 'card-a', snapshot: { card: { title: '内容观察' }, agent: { name: '内容Agent' } }, execution: { status: 'queued' } },
      { id: 'paused', goal: '暂停任务', cardId: 'card-a', snapshot: { card: { title: '内容观察' }, agent: { name: '内容Agent' } }, execution: { status: 'queued_paused' } },
      { id: 'interrupted', goal: '中断任务', cardId: 'card-a', snapshot: { card: { title: '内容观察' }, agent: { name: '内容Agent' } }, execution: { status: 'interrupted' } },
      { id: 'starting', goal: '创建会话', cardId: 'card-a', snapshot: { card: { title: '内容观察' }, agent: { name: '内容Agent' } }, execution: { status: 'starting' } },
      { id: 'running', goal: '执行任务', cardId: 'card-a', snapshot: { card: { title: '内容观察' }, agent: { name: '内容Agent' } }, execution: { status: 'running' } },
      { id: 'failed', goal: '失败任务', cardId: 'card-a', snapshot: { card: { title: '内容观察' }, agent: { name: '内容Agent' } }, execution: { status: 'failed' } },
    ];
    const ids = (filter, query = '') => filterTodoGroups(handoffs, [], filter, query).flatMap((group) => group.items.map((item) => item.id));

    expect(ids('pending')).toEqual(['pending']);
    expect(ids('followUp').sort()).toEqual(['failed', 'interrupted', 'paused', 'pending']);
    expect(ids('followUp', '内容Agent')).toEqual(['pending', 'paused', 'interrupted', 'failed']);
    expect(ids('queued')).toEqual(['queued']);
    expect(ids('all').sort()).toEqual(['failed', 'interrupted', 'paused', 'pending', 'queued', 'running', 'starting']);
    expect(ids('followUp', '今天')).toEqual(['pending']);
    expect(ids('failed', '今天')).toEqual([]);
    expect(ids('all', '不存在')).toEqual([]);
  });

  it('searches every existing business card by title, project, and responsible Agent', () => {
    const cards = [
      { id: 'unclassified', title: '每周规划', projectName: null, responsibleAgentId: 'a1' },
      { id: 'unassigned', title: '没有负责人的卡', projectName: '未归属范围', responsibleAgentId: null },
    ];
    const agents = [{ id: 'a1', name: '内容Agent' }];
    expect(cardsForSearch(cards, agents, '').map((card) => card.id)).toEqual(['unclassified', 'unassigned']);
    expect(cardsForSearch(cards, agents, '每周')).toEqual([cards[0]]);
    expect(cardsForSearch(cards, agents, '未归属范围')).toEqual([cards[1]]);
    expect(cardsForSearch(cards, agents, '未归属项目')).toEqual([cards[0]]);
    expect(cardsForSearch([...cards, { id: 'missing', responsibleAgentId: 'missing-agent' }], agents, '待分配')).toEqual([cards[1]]);
    expect(cardsForSearch(cards, agents, '内容Agent')).toEqual([cards[0]]);
    expect(cardsForSearch(cards, agents, '无匹配')).toEqual([]);
  });

  it('resolves a task number exactly across filters without substituting a related record', () => {
    const id = '154115f4-9a81-4130-abc9-553828011234';
    const target = { id, goal: '同名任务', execution: { status: 'completed' } };
    const tasks = [target, { id: 'older', goal: `同名任务 ${id}`, execution: { status: 'failed' } }];
    expect(filterTodoGroups(tasks, [], 'failed', `任务编号：${id.toUpperCase()}`)[0].items).toEqual([target]);
    expect(filterTodoGroups(tasks, [], 'recent', id)[0].items).toEqual([target]);
    expect(filterTodoGroups(tasks, [], 'queued', '任务编号: older')[0].items).toEqual([tasks[1]]);
    expect(filterTodoGroups(tasks, [], 'queued', '编号 older')[0].items).toEqual([tasks[1]]);
    expect(filterTodoGroups(tasks, [], 'queued', `编号：${id.toUpperCase()}`)[0].items).toEqual([target]);
    expect(filterTodoGroups(tasks, [], 'all', '任务编号：unknown')).toEqual([]);
    expect(filterTodoGroups(tasks, [], 'all', '任务编号：older\nunwanted')).toEqual([]);
    const sameSuffix = { id: 'second-28011234', goal: '同名任务', execution: { status: 'failed' } };
    expect(filterTodoGroups([...tasks, sameSuffix], [], 'queued', '编号末尾：28011234')).toEqual([
      { id: 'task-number', label: '按编号末尾匹配', items: [target, sameSuffix] },
    ]);
  });

  it('collects real manager descendants and blocks tab changes when drafts exist', () => {
    const agents = [{ id: 'ceo' }, { id: 'archive', managerId: 'ceo' }, { id: 'child', managerId: 'archive' }, { id: 'other' }];
    expect([...agentBranchIds('ceo', agents)]).toEqual(['ceo', 'archive', 'child']);
    expect(workspaceTabChangeBlocked(true)).toBe(true);
    expect(workspaceTabChangeBlocked(false)).toBe(false);
  });
});
