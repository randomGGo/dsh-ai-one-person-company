import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { ProjectCapabilityControls, ProjectChooser, useOperatingProjects } from './ProjectCatalog.jsx';
import { GitHubProjectRelease } from './GitHubUpgrade.jsx';
import { AgentManagement } from './AgentManagement.jsx';
import { AgentLocalTextModel } from './AgentLocalTextModel.jsx';
import { AgentDshModel } from './AgentDshModel.jsx';
import { AgentCreationAssistant } from './AgentCreationAssistant.jsx';
import { ArchiveWorkspace } from './ArchiveWorkspace.jsx';
import { LocalReleaseCenter } from './LocalReleaseCenter.jsx';
import { completedResultForHandoff, failedExecutionDetails, readableNativeSessionSettingsError } from './actions.mjs';
import { hasReviewableTaskResult } from './task-review-evidence.mjs';
import { WorkflowResultPreview } from './TaskDeliverablesPanel.jsx';
import { resultPreviewLayout } from './delivery-review-layout.mjs';
import { summarizeTaskFailure } from './task-failure-summary.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import { groupCardsByProject, groupCardsByLabel, indexOverviewHandoffsByCard, operatingProjectCard, overviewMetric, overviewTaskTime, projectCycle, projectTaskGroup } from './overview.mjs';
import { canAssignCardAgent, cardSelectionContexts, cardsForSearch, completedTaskSummaryExcerpt, createTodoSearchMatcher, describeCardAssignee, describeTodoActivity, filterTodoGroups, matchesTaskNumber, parseTaskNumberQuery, pendingUserDecisionRequests, pendingWorkflowDecisions, recentTodoTasks, RECENT_TODO_LIMIT, rootHandoffForWorkflowDecision, TASK_GROUPS, taskDisplayStatus, taskGoalPreview, taskGoalText, taskSearchMatchExcerpt, tasksForGroups, todoActionMatchesTask, todoFollowUpIds, workflowDecisionAppliesToTask } from './workspace-navigation.mjs';
import { currentDailyFollowUp, dailyReportDates, dailyReportEvents } from './daily-report.mjs';
import { formatLocalDateTime, localDateKey } from '../shared/local-dates.mjs';
import { emptyProjectProgress, PROJECT_BUSINESS_STATUS_LABELS, projectProgressKey, reviewProjectProgressEdit, sameProjectProgress } from '../shared/project-progress.mjs';
import { digestReviewResultInBrowser } from '../shared/review-result-binding.mjs';
import { displayCardDescription } from '../shared/default-organization.mjs';
import { EXECUTION_PERMISSION_SIDE_EFFECTS, EXECUTION_PERMISSION_TOOLS, isUnstartedHandoffExecution } from '../shared/execution-permissions.mjs';
import { explainExecutionPermissionDecision } from '../shared/execution-permission-explanation.mjs';
import { MODEL_TRIAL_PROMPT, MODEL_TRIAL_PROMPT_ID } from '../shared/model-trial.mjs';
import { PublicTopicSearchAuthorizationPanel } from './PublicTopicSearchAuthorizationPanel.jsx';
import { MobileSharingPreview } from './MobileSharingPreview.jsx';
import { workflowDecisionEffectLabel, workflowDecisionWaitMessage } from './GoalWorkflowContinuationPanel.jsx';
import './desktop-settings.css';
export { ManagedSessionChoicePanel, NativeTextAuthorizationPanel, nativeTextAuthorizationErrorMessage } from './NativeSessionPanels.jsx';

export function TaskReadScopePanel({ adapter, handoff, busy, archived = false }) {
  const [operation, setOperation] = useState('card');
  const [query, setQuery] = useState('');
  const [metricId, setMetricId] = useState('');
  const [relativePath, setRelativePath] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const eligible = !archived && handoff?.status === 'pending_execution_adapter' && ['pending', 'queued', 'queued_paused'].includes(handoff.execution?.status);
  const metrics = handoff?.snapshot?.card?.metrics ?? [];
  const check = async () => {
    if (!eligible || busy) return;
    setError(''); setResult(null);
    const request = operation === 'search' ? { operation, query }
      : operation === 'metricHistory' ? { operation, metricId }
        : operation === 'archive' ? { operation, relativePath }
          : { operation };
    try { setResult(await adapter.checkTaskReadScope({ handoffId: handoff.id, request })); }
    catch (cause) { setError(readableTaskReadError(cause.message)); }
  };
  return <details className="agent-management-info">
    <summary>当前任务读取范围检查</summary>
    {!adapter || typeof adapter.checkTaskReadScope !== 'function'
      ? <p className="note">当前环境未启用按任务读取范围检查。</p>
      : archived || !eligible
        ? <p className="note">历史记录仍可查看，当前任务状态无法校验读取范围。</p>
        : <>
          <p>查看这条交办能读取的信息。结果以当前资料和权限为准。</p>
    <label>读取范围<select value={operation} onChange={(event) => { setOperation(event.target.value); setResult(null); }}><option value="card">业务卡基本信息</option><option value="metrics">当前指标</option><option value="metricHistory">单项指标历史</option><option value="history">任务历史摘要</option><option value="search">卡片与指标内搜索</option><option value="archive">已授权并关联的档案原文</option></select></label>
    {operation === 'metricHistory' && <label>指标<select value={metricId} onChange={(event) => setMetricId(event.target.value)}><option value="">选择冻结快照中的指标</option>{metrics.map((metric) => <option key={metric.id} value={metric.id}>{metric.name}</option>)}</select></label>}
    {operation === 'search' && <label>搜索词<input maxLength={120} value={query} onChange={(event) => setQuery(event.target.value)} /></label>}
    {operation === 'archive' && <label>已链接 Markdown 相对路径<input maxLength={500} value={relativePath} onChange={(event) => setRelativePath(event.target.value)} placeholder="例如 02-项目档案/工作记录.md" /></label>}
    <button className="button" type="button" disabled={busy || operation === 'search' && !query.trim() || operation === 'metricHistory' && !metricId || operation === 'archive' && !relativePath.trim()} onClick={check}>验证并读取一次</button>
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    {result && <TaskReadResult result={result} />}
        </>}
  </details>;
}

function TaskReadResult({ result }) {
  if (result?.card) return <div className="task-read-scope-result"><b>{result.card.title || '业务卡片'}</b><p>项目：{result.card.projectName || '未归属项目'}</p><p>{displayCardDescription(result.card) || '暂无资料说明'}</p></div>;
  if (Array.isArray(result?.metrics)) return <div className="task-read-scope-result">{result.metrics.length ? result.metrics.map((metric) => <p key={metric.id}><b>{metric.name}</b>：{metric.value ?? '暂无数据'}{metric.unit ? ` ${metric.unit}` : ''} · {metric.period || '未标期间'}</p>) : <p>当前没有指标。</p>}</div>;
  if (Array.isArray(result?.metricHistory)) return <div className="task-read-scope-result">{result.metricHistory.length ? result.metricHistory.map((row, index) => <p key={`${row.name}-${row.capturedAt}-${index}`}><b>{row.name}</b>：{row.value ?? '暂无数据'}{row.unit ? ` ${row.unit}` : ''} · {row.period || '未标期间'}</p>) : <p>当前没有指标历史记录。</p>}</div>;
  if (result?.history) return <div className="task-read-scope-result"><p><b>{result.history.goal}</b> · {result.history.status}</p>{result.history.summary && <p>{result.history.summary}</p>}</div>;
  if (Array.isArray(result?.hits)) return <div className="task-read-scope-result">{result.hits.length ? result.hits.map((hit, index) => <p key={`${hit.type}-${index}`}>{hit.text}</p>) : <p>没有匹配内容。</p>}</div>;
  if (result?.document) return <div className="task-read-scope-result"><b>{result.document.relativePath}</b><pre>{result.document.text}</pre>{result.document.truncated && <small>内容已截断。</small>}</div>;
  return null;
}

function readableTaskReadError(message = '') {
  if (message.includes('archive-grant-required') || message.includes('archive-link-required')) return '档案权限或这张卡片的档案关联未满足，未读取原文。';
  if (message.includes('archive-unavailable')) return '档案读取能力当前不可用。';
  if (message.includes('handoff-not-live') || message.includes('snapshot-changed') || message.includes('assignment-changed')) return '任务或冻结信息已变化，当前无法校验读取范围。';
  if (message.includes('metric-not-assigned')) return '该指标不在此任务的冻结卡片范围内。';
  if (message.includes('operation-not-allowed')) return '此读取操作不在允许范围内。';
  return '读取校验失败，请确认任务仍有效且档案或指标属于当前任务范围。';
}

function WorkspaceSearch({ label, placeholder, query, onQueryChange, inputRef, resultsId }) {
  return <div className="overview-search-row">
    <label className="overview-card-search">{label}<input ref={inputRef} type="search" value={query} aria-controls={resultsId}
      onChange={(event) => onQueryChange(event.target.value)} placeholder={placeholder} /></label>
    {query && <button className="button" type="button" aria-controls={resultsId}
      onClick={() => { onQueryChange(''); inputRef.current?.focus(); }}>清除搜索</button>}
  </div>;
}

export function OverviewCardList({ cards, starterCardIds, agents, handoffs, displayGoals, busy, onSelectCard, onViewHandoff, executionStatus, statusForTask, query, onQueryChange, scope = '', onScopeChange, ownerId, onClearOwner, onBackToGraph, readFeedback, returnedTask, onDismissReturnedTask, archivedCards }) {
  const handoffByCard = useMemo(() => indexOverviewHandoffsByCard(handoffs, statusForTask), [handoffs, statusForTask]);
  const heading = useRef(null);
  const searchInput = useRef(null);
  const owner = ownerId ? agents.find((agent) => agent.id === ownerId) : null;
  const activeScope = ownerId ? '' : scope;
  let scopedCards = cards;
  if (ownerId) scopedCards = cards.filter((card) => card.responsibleAgentId === ownerId);
  else if (activeScope === 'unassigned') {
    const agentById = new Map(agents.map((agent) => [agent.id, agent]));
    scopedCards = cards.filter((card) => !canAssignCardAgent(agentById.get(card.responsibleAgentId), card.projectName));
  }
  else if (activeScope === 'unlinked') scopedCards = cards.filter((card) => !card.projectName);
  useEffect(() => {
    if (ownerId) heading.current?.focus({ preventScroll: true });
  }, [ownerId]);
  const matches = cardsForSearch(scopedCards, agents, query);
  const readFromReturnNotice = readFeedback?.source === 'overview-return';
  const feedbackCard = readFeedback && !readFromReturnNotice && matches.find((card) => card.id === readFeedback.cardId
    && handoffByCard.get(card.id)?.id === readFeedback.taskId);
  const count = query.trim() ? `匹配 ${matches.length} 张，共 ${scopedCards.length} 张` : `${scopedCards.length} 张`;
  const emptyTitle = scopedCards.length ? '没有匹配的卡片'
    : ownerId ? '此 Agent 暂无负责的业务卡片'
    : activeScope === 'unassigned' ? '暂无待分配卡片'
    : activeScope === 'unlinked' ? '暂无未归属项目的卡片' : '暂无业务卡片';
  const emptyHint = scopedCards.length ? '可调整关键词，或清除搜索查看当前范围的卡片。'
    : ownerId ? '清除负责人筛选后可以查看全部卡片。'
    : activeScope ? '切换为「全部卡片」可查看其他卡片。' : '可使用页面上方的“新建业务卡片”添加卡片。';
  const cardContexts = useMemo(() => cardSelectionContexts(cards, { showProject: true }), [cards]);
  const grouped = matches.some((card) => card.groupName?.trim());
  const renderCards = (items) => <div className="business-card-grid">{items.map((card) => <BusinessCard key={card.id} card={card} cardContext={cardContexts.get(card.id)} starter={starterCardIds?.has(card.id)} agents={agents} handoff={handoffByCard.get(card.id)} displayGoals={displayGoals} busy={busy} onSelect={onSelectCard} onViewHandoff={onViewHandoff} executionStatus={executionStatus} statusForTask={statusForTask} readNotice={card.id === feedbackCard?.id ? readFeedback.content : null} />)}</div>;
  return <section className="graph-overview overview-card-list">
    {onBackToGraph && <div className="overview-card-origin">
      <button className="button" type="button" onClick={onBackToGraph}><span aria-hidden="true">←</span>返回关系画布</button>
      <span>关系画布 <span aria-hidden="true">/</span> 卡片列表</span>
    </div>}
    <header className="graph-heading overview-card-heading"><div className="overview-card-title-block">
      <div className="overview-heading-summary"><h2 ref={heading} tabIndex={-1}>{ownerId ? `${owner?.name ?? '所选 Agent'}负责的业务卡` : activeScope ? '业务卡片' : '全部业务卡'}</h2><small role="status">{count}</small></div>
      {ownerId && <button className="text-link overview-card-clear-owner" type="button" onClick={() => { onClearOwner(); searchInput.current?.focus(); }}>清除负责人筛选</button>}</div>
      <div className="overview-card-filters">
        {!!cards.length && !ownerId && <label>卡片范围<select value={activeScope} onChange={(event) => onScopeChange(event.target.value)}>
          <option value="">全部卡片</option><option value="unassigned">待分配 Agent</option><option value="unlinked">未归属项目</option>
        </select></label>}
        <WorkspaceSearch label="查找卡片" placeholder="标题、项目、分组、负责人或卡片编号" query={query} onQueryChange={onQueryChange} inputRef={searchInput} />
      </div>
    </header>
    {archivedCards}
    {!feedbackCard && (!readFromReturnNotice || !returnedTask) && readFeedback?.content}
    {returnedTask && <OverviewTaskReturnNotice task={returnedTask} cards={cards} handoffs={handoffs} displayGoals={displayGoals} busy={busy} executionStatus={executionStatus}
      onViewHandoff={onViewHandoff} onDismiss={onDismissReturnedTask} searchInput={searchInput}
      readNotice={readFromReturnNotice ? readFeedback.content : null} />}
    {matches.length ? grouped ? <div className="overview-card-groups">{groupCardsByLabel(matches).map((group) => <section key={group.name === null ? 'ungrouped' : `group:${group.name}`} className="overview-card-group"><h3>{group.name ?? '未分组'} <small>{group.cards.length} 张</small></h3>{renderCards(group.cards)}</section>)}</div> : renderCards(matches)
      : <div className="workspace-empty"><b>{emptyTitle}</b><span>{emptyHint}</span></div>}
  </section>;
}

function useLocalToday() {
  const [today, setToday] = useState(() => localDateKey(new Date().toISOString()));
  useEffect(() => {
    let timer = null;
    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer);
      const now = new Date();
      const nextMidnight = new Date(now);
      nextMidnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(() => {
        setToday(localDateKey(new Date().toISOString()));
        schedule();
      }, Math.max(1, nextMidnight.getTime() - now.getTime()));
    };
    const sync = () => {
      setToday(localDateKey(new Date().toISOString()));
      schedule();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') sync();
    };
    schedule();
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);
  return today;
}

const PROJECT_PROGRESS_GROUP_LABELS = { checkDate: '检查日', lastProgressDate: '最近进展', businessStatus: '业务状态' };

function projectProgressGroupText(progress, field) {
  if (field === 'checkDate') return progress.checkDate ?? '未设置';
  if (field === 'lastProgressDate') return [progress.lastProgressDate, progress.lastProgressNote].filter(Boolean).join(' · ') || '未记录';
  return [PROJECT_BUSINESS_STATUS_LABELS[progress.businessStatus], progress.statusReason].filter(Boolean).join(' · ');
}

const PROJECT_ACTION_COUNTS = [
  ['executing', '执行中', 'is-executing'],
  ['queued', '系统排队', 'is-neutral'],
  ['followUp', '待跟进', 'is-follow-up'],
  ['awaitingAcceptance', '待终验', 'is-follow-up'],
  ['failed', '失败', 'is-failed'],
  ['completed', '已完成', 'is-completed'],
  ['other', '已撤回', 'is-neutral'],
  ['unknown', '未知', 'is-neutral'],
];
const PROJECT_ACTION_LABELS = Object.fromEntries(PROJECT_ACTION_COUNTS.map(([key, label]) => [key, label]));

function OverviewTaskReturnNotice({ task, cards, handoffs, displayGoals, busy, executionStatus, onViewHandoff, onDismiss, searchInput, readNotice }) {
  const heading = useRef(null);
  const headingId = useId();
  const statusId = useId();
  useEffect(() => { heading.current?.focus(); }, [task]);
  const handoff = cards.some(card => card.id === task.cardId)
    ? handoffs.find(item => item.id === task.taskId && item.cardId === task.cardId) : null;
  return <section className="notice project-task-return-notice" aria-labelledby={headingId}>
    <div className="project-task-return-copy">
      <h3 ref={heading} id={headingId} tabIndex={-1} aria-describedby={statusId}>
        {handoff ? '刚才的交办已移出原列表' : '刚才的交办当前不可用'}
      </h3>
      <p id={statusId} aria-live="polite">{taskGoalPreview(displayGoals?.get(task.taskId) ?? handoff?.goal ?? task.goal ?? '') || '未记录任务目标'}
        {handoff ? ` · 当前状态：${executionStatus(handoff.execution?.status, handoff)}` : ' · 当前工作台找不到这条交办'}
      </p>
    </div>
    <div className="project-progress-actions">
      {handoff && onViewHandoff && <button className="button" type="button" disabled={busy}
        data-overview-handoff-id={handoff.id} data-overview-card-id={handoff.cardId}
        onClick={event => onViewHandoff(handoff, { trigger: event.currentTarget, overviewTaskSource: task.section, overviewReturnShortcut: true })}>重新打开交办</button>}
      <button className="text-link" type="button" disabled={busy} onClick={() => {
        onDismiss();
        searchInput.current?.focus();
      }}>关闭提示</button>
    </div>
    {readNotice}
  </section>;
}

export function ProjectOverview({ adapter, githubUpgradeRevision, operatingFocus, onOperatingFocusHandled, onOperatingProjectSaved, onOperatingHandoff, renderOperatingProject, cards, starterCardIds, agents, handoffs, displayGoals, projectProgress = [], registeredProjectCardIds, activeWorkflowByTask, completedDeliveryByTask,
  pendingDeliveryAcceptances = EMPTY_TODO_RECORDS, reviewRequests = EMPTY_TODO_RECORDS, busy, onSelectCard, onViewHandoff, onSaveProjectProgress, onProjectProgressDraftDirtyChange = () => {},
  cycleViews = {}, onCycleViewChange, executionStatus, statusForTask = taskDisplayStatus, formatDate, query, onQueryChange, readFeedback, returnedTask, onDismissReturnedTask }) {
  const [editingProjectKey, setEditingProjectKey] = useState(null);
  const [confirmProjectDiscard, setConfirmProjectDiscard] = useState(false);
  const searchInput = useRef(null);
  const projectRoot = useRef(null);
  const projectResultsId = useId();
  const operating = useOperatingProjects(adapter);
  useEffect(() => {
    if (!operatingFocus || !projectRoot.current) return;
    const section = [...projectRoot.current.querySelectorAll('[data-operating-card]')].find(node => node.dataset.operatingCard === operatingFocus.cardId);
    if (section) {
      const source = [...section.querySelectorAll('[data-operating-source]')].find(node => node.dataset.operatingSource === operatingFocus.source);
      if (operatingFocus.openSource && !source && operating.loading) return;
      const issue = [...section.querySelectorAll('[data-issue-id]')].find(node => node.dataset.issueId === operatingFocus.issueId);
      const target = (operatingFocus.openSource ? source : issue?.querySelector('summary')) ?? source ?? section.querySelector('h3');
      if (target?.parentElement?.tagName === 'DETAILS') target.parentElement.open = true;
      target?.scrollIntoView({ block: 'nearest' });
      target?.focus({ preventScroll: true });
      onOperatingFocusHandled?.();
    }
  }, [operatingFocus, operating.loading, onOperatingFocusHandled]);
  const projectEditorFirst = useRef(null);
  const projectEditorOrigin = useRef(null);
  const projectDiscardContinue = useRef(null);
  const saveControl = useRef(null);
  const recoveryControl = useRef(null);
  const moveToRecovery = useRef(false);
  useEffect(() => { if (editingProjectKey) projectEditorFirst.current?.focus(); }, [editingProjectKey]);
  useEffect(() => { if (confirmProjectDiscard) projectDiscardContinue.current?.focus(); }, [confirmProjectDiscard]);
  const [projectDraft, setProjectDraft] = useState(null);
  const [projectBaseline, setProjectBaseline] = useState(null);
  const [projectSave, setProjectSave] = useState(null);
  const saveStatus = projectSave?.status;
  const recoveryAvailable = Boolean(saveStatus && !['saving', 'checking', 'rejected'].includes(saveStatus));
  const locked = busy || Boolean(saveStatus && saveStatus !== 'rejected');
  useEffect(() => {
    if (busy || !recoveryAvailable || !moveToRecovery.current) return;
    moveToRecovery.current = false;
    if (document.activeElement === saveControl.current || document.activeElement === document.body) recoveryControl.current?.focus();
  }, [busy, recoveryAvailable]);
  const today = useLocalToday();
  const handoffByCard = useMemo(() => indexOverviewHandoffsByCard(handoffs, statusForTask), [handoffs, statusForTask]);
  const cardContexts = useMemo(() => cardSelectionContexts(cards), [cards]);
  const anchors = useMemo(() => new Set(registeredProjectCardIds ?? operating.profiles.filter(item => item.registered).map(item => item.cardId)),
    [registeredProjectCardIds, operating.profiles]);
  const projects = useMemo(() => groupCardsByProject(cards, agents, handoffs, statusForTask, anchors), [cards, agents, handoffs, statusForTask, anchors]);
  const userReviewIds = useMemo(() => new Set(reviewRequests.filter(review => review.status === 'pending_user' && review.resultBinding !== 'stale')
    .map(review => review.handoffId)), [reviewRequests]);
  const activityEvidence = useMemo(() => ({ activeWorkflowByTask, completedDeliveryByTask, deliveriesByTask: groupPendingDeliveries(pendingDeliveryAcceptances) }),
    [activeWorkflowByTask, completedDeliveryByTask, pendingDeliveryAcceptances]);
  const progressByProject = new Map(projectProgress.map(item => [projectProgressKey(item), item]));
  const searching = Boolean(query.trim());
  const matchingCards = searching ? cardsForSearch(cards, agents, query) : cards;
  const matchingIds = searching ? new Set(matchingCards.map(card => card.id)) : null;
  const visible = projects.map(project => ({
    project,
    visibleCards: matchingIds ? project.cards.filter(({ card }) => matchingIds.has(card.id)) : project.cards,
  })).filter(({ visibleCards }) => visibleCards.length > 0);
  const readFromReturnNotice = readFeedback?.source === 'overview-return';
  const feedbackProject = readFeedback && !readFromReturnNotice && visible.find(({ project, visibleCards }) => readFeedback.source === 'card'
    ? visibleCards.some(({ card }) => card.id === readFeedback.cardId && handoffByCard.get(card.id)?.id === readFeedback.taskId)
    : project.name !== null && project.cards.some(({ card }) => card.id === readFeedback.cardId))?.project;
  const unassignedCount = visible.find(({ project }) => project.key === null)?.visibleCards.length ?? 0;
  const projectCount = visible.length - Number(unassignedCount > 0);
  const count = searching
    ? `匹配 ${projectCount} 个项目 · ${matchingCards.length} 张卡片${unassignedCount ? `（${unassignedCount} 张未归属）` : ''}`
    : `${projectCount} 个项目${unassignedCount ? ` · ${unassignedCount} 张未归属卡片` : ''}`;
  const projectDraftDirty = !sameProjectProgress(projectDraft, projectBaseline);
  const startProjectEdit = (project) => {
    if (editingProjectKey && projectDraftDirty) return;
    projectEditorOrigin.current = globalThis.document?.activeElement;
    const baseline = progressByProject.get(project.key) ?? emptyProjectProgress(project.name, project.anchorCardId);
    setEditingProjectKey(project.key);
    setProjectBaseline(baseline);
    setProjectDraft({ ...baseline });
    setProjectSave(null);
    onProjectProgressDraftDirtyChange(false);
  };
  const updateProjectDraft = (field, value) => {
    const changes = typeof field === 'string' ? { [field]: value } : field;
    const next = { ...projectDraft, ...changes };
    setProjectDraft(next);
    setProjectSave(null);
    onProjectProgressDraftDirtyChange(!sameProjectProgress(next, projectBaseline));
  };
  const closeProjectEdit = () => {
    setEditingProjectKey(null);
    setProjectDraft(null);
    setProjectBaseline(null);
    setProjectSave(null);
    moveToRecovery.current = false;
    setConfirmProjectDiscard(false);
    onProjectProgressDraftDirtyChange(false);
    const origin = projectEditorOrigin.current;
    projectEditorOrigin.current = null;
    requestAnimationFrame(() => (origin?.isConnected ? origin : searchInput.current)?.focus());
  };
  const cancelProjectEdit = () => {
    if (projectDraftDirty) {
      setConfirmProjectDiscard(true);
      return;
    }
    closeProjectEdit();
  };
  const continueProjectEdit = () => {
    setConfirmProjectDiscard(false);
    requestAnimationFrame(() => projectEditorFirst.current?.focus());
  };
  const saveProjectEdit = async (checking = false) => {
    const input = (saveStatus === 'rejected' ? null : projectSave?.input) ?? {
      projectName: projectDraft.projectName,
      ...(projectDraft.projectCardId ? { projectCardId: projectDraft.projectCardId } : {}),
      checkDate: projectDraft.checkDate,
      lastProgressDate: projectDraft.lastProgressDate,
      lastProgressNote: (projectDraft.lastProgressNote ?? '').trim(),
      businessStatus: projectDraft.businessStatus,
      statusReason: (projectDraft.statusReason ?? '').trim(),
      baseline: { checkDate: projectBaseline.checkDate, lastProgressDate: projectBaseline.lastProgressDate, lastProgressNote: projectBaseline.lastProgressNote, businessStatus: projectBaseline.businessStatus, statusReason: projectBaseline.statusReason },
    };
    const unconfirmed = Boolean(projectSave?.unconfirmed);
    moveToRecovery.current = !checking;
    setProjectSave({ input, status: checking ? 'checking' : 'saving', unconfirmed });
    const result = await onSaveProjectProgress(input, checking);
    if (result?.status === 'saved') closeProjectEdit();
    else if (result) setProjectSave({ input, ...result, unconfirmed: unconfirmed || result.status === 'unknown' });
    else setProjectSave(projectSave);
  };
  const continueWithCurrent = (keepConflicts) => {
    const { input, current } = projectSave;
    const { draft } = reviewProjectProgressEdit(input.baseline, current, input, keepConflicts);
    setProjectBaseline(current);
    setProjectDraft(draft);
    setProjectSave(null);
    onProjectProgressDraftDirtyChange(!sameProjectProgress(draft, current));
    requestAnimationFrame(() => projectEditorFirst.current?.focus());
  };
  return <section ref={projectRoot} className="graph-overview overview-project-list">
      <header className="graph-heading overview-card-heading">
      <div className="overview-heading-summary"><h2>项目总览</h2><small role="status">{count}</small></div>
      <WorkspaceSearch label="查找项目" placeholder="项目、卡片、分组、负责人或卡片编号" query={query} onQueryChange={onQueryChange} inputRef={searchInput} resultsId={projectResultsId} />
    </header>
    <ProjectChooser adapter={adapter} busy={busy} onSaved={saved => { operating.refresh(); onOperatingProjectSaved?.(saved); }} />
    {!feedbackProject && (!readFromReturnNotice || !returnedTask) && readFeedback?.content}
    {returnedTask && <OverviewTaskReturnNotice task={returnedTask} cards={cards} handoffs={handoffs} displayGoals={displayGoals} busy={busy} executionStatus={executionStatus}
      onViewHandoff={onViewHandoff} onDismiss={onDismissReturnedTask} searchInput={searchInput}
      readNotice={readFromReturnNotice ? readFeedback.content : null} />}
    {editingProjectKey && <section className="project-progress-editor" aria-label="编辑项目进展" onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || busy
        || event.target.closest('select')) return;
      event.preventDefault();
      event.stopPropagation();
      if (confirmProjectDiscard) continueProjectEdit();
      else cancelProjectEdit();
    }}>
      <header><div><p className="eyebrow">项目记录</p><h3>{projects.find(project => project.key === editingProjectKey)?.name ?? projectDraft.projectName}</h3></div><div className="project-progress-actions"><button ref={saveControl} className="button button-primary" disabled={locked || confirmProjectDiscard || !projectDraftDirty} type="button" onClick={() => { void saveProjectEdit(); }}>保存记录</button><button className="button" disabled={busy} type="button" aria-expanded={confirmProjectDiscard} onClick={confirmProjectDiscard ? continueProjectEdit : cancelProjectEdit}>取消编辑</button></div></header>
      {projectSave && <div className="notice project-progress-save-feedback">
        <p role="status">{{ saving: '正在保存项目记录…', checking: '正在读取此项目的当前进展…',
          unknown: '保存结果待核对，草稿已保留。', conflict: '此项目已有更新。本次未保存，草稿已保留。',
          'read-failed': '暂时无法读取此项目的进展。草稿已保留，可以重试。', unavailable: '此项目当前不可用，草稿已保留。可以重新读取。',
          retry: '当前记录尚未包含本次修改。可以再次核对，或重试原保存。',
          rejected: '保存未通过。请核对项目、日期和当前业务状态后再试。',
          resolve: '部分内容在另一处也改过。请选择带回表单的值。',
        }[saveStatus]}</p>
        {saveStatus === 'resolve' && <dl>{projectSave.conflicts.map((field) => <div key={field}>
          <dt>{PROJECT_PROGRESS_GROUP_LABELS[field]}</dt>
          <dd>当前 · {projectProgressGroupText(projectSave.current, field)}</dd>
          <dd>草稿 · {projectProgressGroupText(projectSave.input, field)}</dd>
        </div>)}</dl>}
        {(recoveryAvailable || saveStatus === 'checking') && <div className="project-progress-actions">
          <button ref={recoveryControl} className="button" type="button" aria-disabled={busy || confirmProjectDiscard || saveStatus === 'checking'}
            onClick={() => { if (!busy && !confirmProjectDiscard && saveStatus !== 'checking') saveStatus === 'resolve' ? continueWithCurrent(false) : void saveProjectEdit(true); }}>
            {saveStatus === 'resolve' ? '采用当前值' : saveStatus === 'conflict' || saveStatus === 'unavailable' ? '读取当前进展' : '核对保存结果'}
          </button>
          {saveStatus === 'resolve' && <button className="button" type="button" disabled={busy || confirmProjectDiscard} onClick={() => continueWithCurrent(true)}>保留草稿值</button>}
          {saveStatus === 'retry' && <button className="button" type="button" disabled={busy || confirmProjectDiscard} onClick={() => { void saveProjectEdit(); }}>重试原保存</button>}
        </div>}
      </div>}
      <div className="project-progress-fields">
        <label>检查日<input ref={projectEditorFirst} type="date" disabled={locked} value={projectDraft.checkDate ?? ''} onChange={(event) => updateProjectDraft('checkDate', event.target.value || null)} /></label>
        <button className="button" disabled={locked || !projectDraft.checkDate} type="button" onClick={() => updateProjectDraft('checkDate', null)}>清除检查日</button>
        <label>最近业务进展日期<input type="date" disabled={locked} value={projectDraft.lastProgressDate ?? ''} onChange={(event) => updateProjectDraft(event.target.value ? { lastProgressDate: event.target.value } : { lastProgressDate: null, lastProgressNote: '' })} /></label>
        <button className="button" disabled={locked || !projectDraft.lastProgressDate} type="button" onClick={() => updateProjectDraft({ lastProgressDate: null, lastProgressNote: '' })}>清除进展记录</button>
        <label className="project-progress-note">进展说明（可选）<input maxLength={240} disabled={locked || !projectDraft.lastProgressDate} value={projectDraft.lastProgressNote} onChange={(event) => updateProjectDraft('lastProgressNote', event.target.value)} placeholder="简短记录本次业务变化" /></label>
        <label>当前业务状态<select disabled={locked} value={projectDraft.businessStatus} onChange={(event) => updateProjectDraft({ businessStatus: event.target.value, ...(event.target.value === 'normal' ? { statusReason: '' } : {}) })}><option value="normal">正常</option><option value="paused">暂停</option><option value="blocked">阻塞</option><option value="waiting_input">等待输入</option></select></label>
        {projectDraft.businessStatus !== 'normal' && <label className="project-progress-note">状态原因（可选）<input maxLength={400} disabled={locked} value={projectDraft.statusReason} onChange={(event) => updateProjectDraft('statusReason', event.target.value)} placeholder="说明暂停、阻塞或等待输入的原因" /></label>}
      </div>
      {confirmProjectDiscard && <div className="notice project-progress-discard" role="group" aria-label="放弃未保存的项目进展">
        <p>{projectSave?.unconfirmed ? '保存结果仍待确认。放弃会清除本地草稿，已经发出的请求仍可能完成。' : '项目进展有未保存的修改。继续编辑可保留这些字段；放弃后将清除本次修改。'}</p>
        <div className="project-progress-actions"><button ref={projectDiscardContinue} className="button" disabled={busy} type="button" onClick={continueProjectEdit}>继续编辑</button><button className="button button-danger" disabled={busy} type="button" onClick={closeProjectEdit}>放弃未保存进展</button></div>
      </div>}
      {!projectSave && <p className="project-progress-hint">{projectDraftDirty ? '有未保存的进展。先保存记录或取消编辑，再切换视图。' : '日期按本地日历保存。清除操作会随“保存记录”一并写入。'}</p>}
    </section>}
    {visible.length ? <div className="overview-project-scroll" id={projectResultsId}>{visible.map(({ project, visibleCards }) => {
      const operatingCard = operatingProjectCard(project);
      const profile = operating.profiles.find(item => item.cardId === operatingCard?.id);
      const builtinGitHub = operatingCard?.id === 'dsh-workbench-default-card-v1-workbench';
      const progress = progressByProject.get(project.key);
      const showProjectId = project.anchorCardId && projects.some(item => item !== project && item.name === project.name);
      return <section className="overview-project" data-operating-card={operatingCard?.id} key={project.key ?? 'unassigned'}>
        <header><div><h3 tabIndex={-1}>{project.name ?? '未归属项目（卡片未填写归属）'}</h3><small>{visibleCards.length < project.cards.length
          ? `匹配 ${visibleCards.length} / 共 ${project.cards.length} 张卡片` : `${project.cards.length} 张卡片`}</small>
          {showProjectId && <small> · 编号 {project.anchorCardId}</small>}</div>
      </header>
      {project.name !== null && (registeredProjectCardIds || !operating.loading) && <ProjectProgressSummary projectName={project.name} today={today} progress={progress} editing={editingProjectKey === project.key} editBlocked={Boolean(editingProjectKey && projectDraftDirty && editingProjectKey !== project.key)} busy={busy} onEdit={() => startProjectEdit(project)} />}
      {project.name !== null && <ProjectBrief project={project} activityEvidence={activityEvidence} displayGoals={displayGoals}
        statusForTask={statusForTask} userReviewIds={userReviewIds} formatDate={formatDate} busy={busy} onViewHandoff={onViewHandoff} />}
      {project.name !== null && <ProjectCapabilityControls adapter={adapter} card={operatingCard} profile={profile} builtinGitHub={builtinGitHub}
        busy={busy} onChange={operating.refresh} onHandoff={onOperatingHandoff} />}
      {builtinGitHub && typeof adapter?.listGitHubUpgradeReleases === 'function' &&
        <GitHubProjectRelease adapter={adapter} revision={githubUpgradeRevision} formatDate={formatDate} busy={busy} onViewHandoff={onViewHandoff} />}
      {project.name !== null && renderOperatingProject?.({ card: operatingCard, profile, builtinGitHub, refreshCapabilities: operating.refresh })}
      <div className="overview-project-counts" role="group" aria-label="项目任务状态">
        <small>{visibleCards.length < project.cards.length ? '任务状态 · 全部卡片' : '任务状态'}</small>
        {PROJECT_ACTION_COUNTS.map(([key, label, style]) => {
          const total = project.counts[key];
          if (!total) return null;
          const pressed = cycleViews[project.key]?.open && cycleViews[project.key]?.status === key;
          return project.name === null || !onViewHandoff ? <span key={key} className={style}>{label} {total}</span>
            : <button key={key} className={`project-count-action ${style}`} type="button" disabled={busy}
              aria-label={`查看项目「${project.name}」的${label}交办（${total} 条）`} aria-pressed={Boolean(pressed)}
              onClick={event => {
                const section = event.currentTarget.closest('.overview-project');
                onCycleViewChange(project.key, { open: true, status: pressed ? null : key, statusLimit: PROJECT_CYCLE_PAGE_SIZE });
                requestAnimationFrame(() => section?.querySelector(pressed ? '.overview-project-cycle > summary' : '[data-project-action-heading]')?.focus());
              }}>{label} {total}<span aria-hidden="true">›</span></button>;
        })}
        {Object.values(project.counts).every((count) => count === 0) && <small>暂无交办</small>}
      </div>
      {project.name !== null && <ProjectCycleView project={project} today={today} progress={progress} displayGoals={displayGoals}
        view={cycleViews[project.key]} cardContexts={cardContexts} filteredCards={visibleCards.length < project.cards.length} activityEvidence={activityEvidence}
        onViewChange={changes => onCycleViewChange(project.key, changes)}
        readFeedback={project === feedbackProject && readFeedback.source === 'project' ? readFeedback : null}
        busy={busy} executionStatus={executionStatus} formatDate={formatDate} onViewHandoff={onViewHandoff} statusForTask={statusForTask} />}
      <div className="business-card-grid">{visibleCards.map(({ card }) => <BusinessCard key={card.id} card={card} cardContext={cardContexts.get(card.id)} starter={starterCardIds?.has(card.id)} agents={agents} handoff={handoffByCard.get(card.id)} displayGoals={displayGoals} busy={busy} onSelect={onSelectCard} onViewHandoff={onViewHandoff} executionStatus={executionStatus} statusForTask={statusForTask} inProject
        readNotice={project === feedbackProject && readFeedback.source === 'card' && card.id === readFeedback.cardId ? readFeedback.content : null} />)}</div>
    </section>;
    })}</div> : <div className="workspace-empty" id={projectResultsId}><b>{projects.length ? '没有匹配的项目或卡片' : '暂无项目卡片'}</b><span>{projects.length ? '可调整关键词，或清除搜索。' : '项目按已有业务卡片的归属信息显示。'}</span></div>}
  </section>;
}

function ProjectBrief({ project, activityEvidence, displayGoals, statusForTask, userReviewIds, formatDate, busy, onViewHandoff }) {
  const { activities } = projectCycle(project.handoffs, null, null, null, activityEvidence);
  const needsUserReview = handoff => userReviewIds.has(handoff.id) && hasReviewableTaskResult(handoff);
  const pendingGroups = ['userReview', 'awaitingAcceptance', 'failed', 'followUp'];
  const activityGroup = handoff => needsUserReview(handoff) ? 'userReview' : projectTaskGroup(statusForTask(handoff));
  const pending = activities.filter(({ handoff }) => pendingGroups.includes(activityGroup(handoff)));
  const next = pendingGroups.map(group => pending.find(({ handoff }) => activityGroup(handoff) === group)).find(Boolean);
  const nextLabel = next && (needsUserReview(next.handoff) ? '待你验收' : PROJECT_ACTION_LABELS[activityGroup(next.handoff)]);
  const resultText = handoff => completedResultForHandoff(handoff)?.summary;
  const latest = activities.find(({ handoff, date }) => date && (activityEvidence.completedDeliveryByTask?.has(handoff.id)
    || (typeof resultText(handoff) === 'string' && resultText(handoff).trim())));
  const latestSummary = latest && resultText(latest.handoff);
  if (!next && !latest) return null;
  const goal = handoff => taskGoalPreview(taskGoalText(handoff, displayGoals)) || '未记录任务目标';
  const evidenceOptions = !latest ? null : activityEvidence.completedDeliveryByTask?.has(latest.handoff.id)
    ? { openTaskSection: 'workflow', deliveryAcceptance: { latestReceipt: true } }
    : { openTaskSection: hasReviewableTaskResult(latest.handoff) ? 'review' : 'deliverables' };
  const action = (event, handoff, options) => onViewHandoff(handoff, {
    trigger: event.currentTarget, overviewTaskSource: 'project', ...options,
  });
  return <section className="overview-project-progress project-progress-actions" aria-label={`${project.name}项目简报`}>
    <div className="overview-project-progress-copy">
      {next && <span><strong>待处理 {pending.length} 项</strong> · {nextLabel} · {goal(next.handoff)}</span>}
      {latest && <span><strong>最近成果</strong> · {goal(latest.handoff)}{typeof latestSummary === 'string' && latestSummary.trim() && ` · ${taskGoalPreview(latestSummary)}`} · <time dateTime={latest.recordedAt}>{formatDate?.(latest.recordedAt) ?? latest.recordedAt}</time></span>}
    </div>
    {onViewHandoff && <div className="project-progress-actions">
      {next && <button className="button" type="button" disabled={busy} onClick={event => action(event, next.handoff, needsUserReview(next.handoff) ? { openTaskSection: 'review' } : undefined)}>打开待办</button>}
      {latest && <button className="button" type="button" disabled={busy} onClick={event => action(event, latest.handoff, evidenceOptions)}>查看成果证据</button>}
    </div>}
  </section>;
}

const PROJECT_CYCLE_PAGE_SIZE = 12;

function ProjectCycleView({ project, today, progress, view, cardContexts, filteredCards, activityEvidence, displayGoals, onViewChange, busy, executionStatus, statusForTask, formatDate, onViewHandoff, readFeedback }) {
  const cycleSummary = useRef(null);
  const cycleList = useRef(null);
  const nextFocusIndex = useRef(null);
  const { open = false, days = 7, limit: dateLimit = PROJECT_CYCLE_PAGE_SIZE, statusLimit = PROJECT_CYCLE_PAGE_SIZE, status = null } = view ?? {};
  const statusLabel = PROJECT_ACTION_LABELS[status];
  const limit = statusLabel ? statusLimit : dateLimit;
  useEffect(() => {
    if (nextFocusIndex.current === null) return;
    cycleList.current?.children[nextFocusIndex.current]?.querySelector('button')?.focus();
    nextFocusIndex.current = null;
  }, [limit]);
  const cycle = open ? projectCycle(statusLabel
    ? project.handoffs.filter(handoff => projectTaskGroup(statusForTask(handoff)) === status)
    : project.handoffs, progress, today, statusLabel ? null : days, activityEvidence) : null;
  const titles = new Map(project.cards.map(({ card }) => [card.id, [card.title, cardContexts.get(card.id)].filter(Boolean).join(' · ')]));
  const summaryCounts = new Map();
  const rows = (cycle?.activities ?? []).map(({ handoff, recordedAt, date, activityLabel }) => {
    const goal = taskGoalPreview(taskGoalText(handoff, displayGoals)) || '未记录任务目标';
    const card = titles.get(handoff.cardId) ?? handoff.snapshot?.card?.title ?? '业务卡片';
    const time = date ? (formatDate?.(recordedAt) ?? recordedAt) : '时间未记录';
    const summary = [goal, card, activityLabel, time].filter(Boolean).join(' · ');
    summaryCounts.set(summary, (summaryCounts.get(summary) ?? 0) + 1);
    return { handoff, goal, card, time, activityLabel, recordedAt: date ? recordedAt : null, summary };
  });
  const remaining = rows.length - limit;
  const visibleRows = rows.slice(0, limit);
  const feedbackInRows = readFeedback && visibleRows.some(({ handoff }) => handoff.id === readFeedback.taskId);
  return <><details className="overview-project-cycle" open={open} onToggle={(event) => {
    if (event.currentTarget.open !== open) onViewChange({ open: event.currentTarget.open });
  }}>
    <summary ref={cycleSummary} aria-label={`项目周期：${project.name}`}>项目周期</summary>
    {cycle && <div className="overview-project-cycle-body">
      {statusLabel ? <div className="project-cycle-status-view">
        <div><h4 tabIndex={-1} data-project-action-heading="">{statusLabel}交办 · {rows.length} 条</h4><small>不限日期</small></div>
        <button className="text-link" type="button" onClick={() => {
          cycleSummary.current?.focus();
          onViewChange({ status: null });
        }}>返回按日期查看</button>
      </div> : <>
        <label>记录范围<select value={days} onChange={(event) => onViewChange({ days: Number(event.target.value), limit: PROJECT_CYCLE_PAGE_SIZE })}>
          <option value={7}>最近 7 天</option><option value={30}>最近 30 天</option><option value={90}>最近 90 天</option>
        </select></label>
        <small>{cycle.startDate} 至 {today}{filteredCards && ' · 项目全部卡片'}</small>
        <p>{cycle.businessProgress
          ? <>业务进展 · {cycle.businessProgress.lastProgressDate}{cycle.businessProgress.lastProgressNote && ` · ${cycle.businessProgress.lastProgressNote}`}</>
          : '本周期无手工登记的业务进展。'}</p>
      </>}
      {rows.length === 0 ? <p className="empty" role="status">{statusLabel ? `此项目当前没有${statusLabel}的交办。` : '本周期无带时间的交办记录。'}</p> : <ul className="workspace-task-list" ref={cycleList}>
        {visibleRows.map(({ handoff, goal, card, time, activityLabel, recordedAt, summary }) => {
          const number = summaryCounts.get(summary) > 1 ? ` · 编号 ${handoff.id}` : '';
          const actionLabel = overviewTaskActionLabel(statusForTask(handoff));
          return <li key={handoff.id} className="workspace-task-row">
            <div className="workspace-task-copy"><div className="workspace-task-title">
              <b>{goal}</b>
              <span className="workspace-task-status">{executionStatus(handoff.execution?.status, handoff)}</span>
            </div><small>{card} · {activityLabel && `${activityLabel} · `}{recordedAt ? <time dateTime={recordedAt}>{time}</time> : time}{number}</small>
            {readFeedback?.taskId === handoff.id && readFeedback.content}</div>
            {onViewHandoff && <button className="button" type="button" disabled={busy} data-project-handoff-id={handoff.id} aria-label={`${actionLabel}：${summary}${number}`} onClick={(event) => onViewHandoff(handoff, { trigger: event.currentTarget, overviewTaskSource: 'project', overviewTaskFallback: cycleSummary.current })}>{actionLabel}</button>}
          </li>;
        })}
      </ul>}
      {remaining > 0 && <button className="button" type="button" disabled={busy} onClick={() => {
        if (onViewHandoff) nextFocusIndex.current = limit;
        onViewChange(statusLabel ? { statusLimit: limit + PROJECT_CYCLE_PAGE_SIZE } : { limit: limit + PROJECT_CYCLE_PAGE_SIZE });
      }}>显示更多交办（剩余 {remaining} 条）</button>}
    </div>}
  </details>{!feedbackInRows && readFeedback?.content}</>;
}

function ProjectProgressSummary({ projectName, today, progress, editing, editBlocked, busy, onEdit }) {
  const status = progress?.businessStatus;
  return <div className="overview-project-progress">
    <div className="overview-project-progress-copy">
      {progress?.lastProgressDate && <span className="project-progress-latest">最近进展 · {progress.lastProgressDate}{progress.lastProgressNote ? ` · ${progress.lastProgressNote}` : ''}</span>}
      {progress?.checkDate && <span className={progress.checkDate <= today ? 'project-progress-check is-overdue' : 'project-progress-check'}>{progress.checkDate <= today ? `到期需核对 · ${progress.checkDate}` : `检查日 · ${progress.checkDate}`}</span>}
      <span className={`project-state${status ? ` is-${status}` : ' is-unrecorded'}`}>业务状态：{status ? PROJECT_BUSINESS_STATUS_LABELS[status] : '未记录'}</span>
      {status && status !== 'normal' && progress?.statusReason && <small>{progress.statusReason}</small>}
    </div>
    <button className="button" aria-label={`编辑项目记录：${projectName}`} disabled={busy || editing || editBlocked} type="button" onClick={onEdit}>{editing ? '正在编辑' : '记录进展'}</button>
  </div>;
}

export function AgentSettingsPage({ adapter, hidden = false, initialTeamProposal, preview = false, companyHierarchyCapability = false, localTextExecutionCapability = false, dshAgentModelsCapability = false, agentAssistantCapability = false, archiveBindingId = null, onOpenArchiveSettings, onOpenAgentArchive, agents, teamProposalAgents = agents, cards, organizationCatalog, busy, retirementBlocked = false, onSelectCard, agentManagementDraft, modelDraftStatus, onModelDraftStatusChange, agentEditSaveStatus, agentEditConflictFields, onCheckAgentEdit, onAgentDraftChange, onStartAgentCreate, onStartAgentEdit, onCancelAgentDraft, onSaveAgentDraft, onPreviewAgentRetirement, onRetireAgent, onPreviewAgentReactivation, onReactivateAgent, onListAgentProfileVersions, onGetAgentProfileVersion, onOrganizationSuggestionEdit, onOrganizationSuggestionCreate, onOrganizationSuggestionTemporaryTask, onSavePosition, onSaveSkill, onCatalogDraftDirtyChange, canvasReturn, renderArchivedAgentHistory, onReturnToWorkflowStep, workflowReturnLabel = '返回原步骤' }) {
  const [archiveRead, setArchiveRead] = useState(null);
  const [archiveReadVersion, retryArchiveLocation] = useState(0);
  const locationRead = archiveRead?.adapter === adapter ? archiveRead : null;
  const canReadArchive = typeof adapter?.getArchiveLocation === 'function';
  const archiveReadStatus = locationRead?.status ?? (canReadArchive ? 'loading' : 'unavailable');
  const archiveLocation = locationRead?.location ?? null;
  const currentArchiveBindingId = archiveReadStatus === 'ready' ? archiveLocation?.bindingId ?? null : archiveBindingId;
  const canRetryArchive = canReadArchive && (archiveReadVersion > 0 || ['failed', 'timeout'].includes(archiveReadStatus));
  useEffect(() => {
    if (!canReadArchive) return;
    const controller = new AbortController();
    setArchiveRead({ adapter, status: 'loading' });
    readWithDeadline(() => adapter.getArchiveLocation(), controller).then((location) => {
      if (!controller.signal.aborted) setArchiveRead({ adapter, status: 'ready', location });
    }).catch((error) => {
      if (controller.signal.reason?.name !== 'AbortError') {
        setArchiveRead({ adapter, status: error?.name === 'TimeoutError' ? 'timeout' : 'failed' });
      }
    });
    return () => controller.abort();
  }, [adapter, archiveReadVersion, canReadArchive]);
  return <section className="workspace-page agent-settings-page wb-ui-surface" hidden={hidden}>
    <PageHeading title="Agent 设置" description="设置 AI 成员的职责、上级和所用模型。" />
    {onReturnToWorkflowStep && <div className="button-row"><button className="button" type="button" disabled={busy}
      onClick={onReturnToWorkflowStep}>{workflowReturnLabel}</button></div>}
    <AgentManagement canvasReturn={canvasReturn} renderArchivedAgentHistory={renderArchivedAgentHistory} onOpenAgentArchive={onOpenAgentArchive} agents={agents} teamProposalAgents={teamProposalAgents} initialTeamProposal={initialTeamProposal} cards={cards} organizationCatalog={organizationCatalog} draft={agentManagementDraft} modelDraftStatus={modelDraftStatus} busy={busy} retirementBlocked={retirementBlocked} previewHierarchy={preview || companyHierarchyCapability} archiveBindingId={currentArchiveBindingId} archiveLocation={archiveLocation} onOpenArchiveSettings={onOpenArchiveSettings} onSelectCard={onSelectCard} onDraftChange={onAgentDraftChange} onStartCreate={onStartAgentCreate} onStartEdit={onStartAgentEdit} onCancel={onCancelAgentDraft} onSave={onSaveAgentDraft} editSaveStatus={agentEditSaveStatus} editConflictFields={agentEditConflictFields} onCheckEdit={onCheckAgentEdit} onPreviewAgentRetirement={onPreviewAgentRetirement} onRetireAgent={onRetireAgent} onPreviewAgentReactivation={onPreviewAgentReactivation} onReactivateAgent={onReactivateAgent} onListAgentProfileVersions={onListAgentProfileVersions} onGetAgentProfileVersion={onGetAgentProfileVersion} onOrganizationSuggestionEdit={onOrganizationSuggestionEdit} onOrganizationSuggestionCreate={onOrganizationSuggestionCreate} onOrganizationSuggestionTemporaryTask={onOrganizationSuggestionTemporaryTask} onSavePosition={onSavePosition} onSaveSkill={onSaveSkill} onCatalogDraftDirtyChange={onCatalogDraftDirtyChange} agentTemplateApi={adapter} onListPublicSkillSources={adapter?.listPublicSkillSources} onPreviewPublicSkillSource={(url) => adapter?.previewPublicSkillSource?.(url)}
      archiveReadStatus={archiveReadStatus} onRetryArchiveLocation={canRetryArchive ? () => retryArchiveLocation(version => version + 1) : undefined}
      renderCreationAssistant={agentAssistantCapability || preview && adapter?.persistentPreview === true ? ({ onStartCreate, onStartEdit }) => <AgentCreationAssistant adapter={adapter} agents={agents} cards={cards} busy={busy} onUseDraft={onStartCreate} onStartEdit={(agent) => onStartEdit(agent)} /> : undefined}
      renderExistingAgentSettings={dshAgentModelsCapability || localTextExecutionCapability && (!preview || adapter?.persistentPreview === true) ? (draft) => <>
        {dshAgentModelsCapability && <AgentDshModel key={`dsh-${draft.id}`} adapter={adapter} agentId={draft.id} agentName={draft.name} busy={busy} onDraftStatusChange={onModelDraftStatusChange} />}
        {localTextExecutionCapability && (!preview || adapter?.persistentPreview === true) && <AgentLocalTextModel key={`local-${draft.id}`} adapter={adapter} agentId={draft.id} agentName={draft.name} busy={busy} onDraftStatusChange={onModelDraftStatusChange} hideWhenUnavailable={dshAgentModelsCapability} />}
      </> : undefined} />
  </section>;
}

const DAILY_REPORT_BATCH_SIZE = 20;

export function DailyReport({ handoffs, cards, displayGoals, reviewRequests = [], activeWorkflowByTask, pendingDeliveryAcceptances = EMPTY_TODO_RECORDS,
  busy, onViewHandoff, executionStatus, statusForTask, formatDate, ceoManualPatrol = null, ceoManualReviewHandoff = null, ceoScheduleAdapter = null, ceoScheduleIntake = null, runtimeDiagnostics = null, manualPatrolFeedback, onRunManualPatrol, onRefreshManualPatrol, onCreateCEOReview, onPrepareScheduleIntake, onCreateSchedule, onDisableSchedule, readFeedback }) {
  const [reportExpanded, setReportExpanded] = useState(false);
  const [reviewQueueExpanded, setReviewQueueExpanded] = useState(false);
  const [expandedTaskLists, setExpandedTaskLists] = useState({});
  const [selectedReportDate, setSelectedReportDate] = useState(null);
  const [reportPage, setReportPage] = useState(null);
  const [reportQuery, setReportQuery] = useState('');
  const [searchLimit, setSearchLimit] = useState(DAILY_REPORT_BATCH_SIZE);
  const reportDateControl = useRef(null);
  const reportSearchControl = useRef(null);
  const reportEvents = useRef(null);
  const nextEventIndex = useRef(null);
  const [scheduleCadence, setScheduleCadence] = useState('daily');
  const [scheduleTime, setScheduleTime] = useState('');
  const [scheduleTimeZone, setScheduleTimeZone] = useState('');
  const [scheduleInterval, setScheduleInterval] = useState('');
  const [scheduleMaxOccurrences, setScheduleMaxOccurrences] = useState('');
  const patrolButton = useRef(null);
  const returnFromPatrolRead = useRef(false);
  const today = useLocalToday();
  const { dates, undated, countEvents } = useMemo(() => dailyReportDates(handoffs), [handoffs, today]);
  const otherDates = dates.filter((date) => date !== today);
  const reportDate = selectedReportDate && dates.includes(selectedReportDate) ? selectedReportDate : today;
  const eventCount = countEvents(reportDate);
  const query = reportQuery.trim();
  const shortcutDate = !query && (reportDate !== today ? today : eventCount === 0 ? otherDates[0] : undefined);
  const changeReportQuery = (value) => {
    setReportQuery(value);
    setSearchLimit(DAILY_REPORT_BATCH_SIZE);
  };
  const chooseReportDate = (date) => {
    changeReportQuery('');
    setSelectedReportDate(date === today ? null : date);
    setReportPage(null);
  };
  useEffect(() => {
    if (selectedReportDate && selectedReportDate !== reportDate) setSelectedReportDate(null);
  }, [selectedReportDate, reportDate]);
  const cardsById = useMemo(() => new Map(cards.map(card => [card.id, card])), [cards]);
  const searchNeedle = query.toLocaleLowerCase();
  const events = useMemo(() => {
    if (!reportExpanded) return [];
    if (!query) return dailyReportEvents(handoffs, reportDate).reverse();
    const lookup = parseTaskNumberQuery(query);
    const matches = handoffs.filter((handoff) => {
      if (lookup) return matchesTaskNumber(lookup, handoff.id);
      const title = handoff.snapshot?.card?.title ?? cardsById.get(handoff.cardId)?.title;
      return [taskGoalText(handoff, displayGoals), title, handoff.id].some(text => text?.toLocaleLowerCase().includes(searchNeedle));
    });
    return dailyReportEvents(matches).reverse();
  }, [reportExpanded, handoffs, reportDate, query, searchNeedle, cardsById, displayGoals]);
  const eventLimit = query ? searchLimit : reportPage?.date === reportDate ? reportPage.limit : DAILY_REPORT_BATCH_SIZE;
  const cardContexts = useMemo(() => cardSelectionContexts(cards), [cards]);
  const { eventRows, eventLabelCounts } = useMemo(() => {
    const eventLabelCounts = new Map();
    const eventRows = events.map(({ handoff, kind, time }) => {
      const label = kind === 'created' ? '任务创建' : kind === 'started' ? '执行开始' : kind === 'interrupted' ? '中断记录' : '执行结束';
      const timestamp = formatDate(time);
      const displayGoal = taskGoalText(handoff, displayGoals);
      const preview = taskGoalPreview(displayGoal.trim() || '未记录任务目标');
      const excerpt = preview.toLocaleLowerCase().includes(searchNeedle) ? '' : taskSearchMatchExcerpt(displayGoal, searchNeedle);
      const goal = excerpt || preview;
      const cardTitle = handoff.snapshot?.card?.title ?? cardsById.get(handoff.cardId)?.title ?? '卡片已不存在';
      const card = [cardTitle, cardContexts.get(handoff.cardId)].filter(Boolean).join(' · ');
      const actionLabel = `${goal} · ${card} · ${label} · ${timestamp}`;
      eventLabelCounts.set(actionLabel, (eventLabelCounts.get(actionLabel) ?? 0) + 1);
      return { handoff, kind, label, timestamp, goal, card, actionLabel };
    });
    return { eventRows, eventLabelCounts };
  }, [events, formatDate, cardsById, cardContexts, searchNeedle, displayGoals]);
  const visibleEvents = eventRows.slice(0, eventLimit);
  const remainingEvents = events.length - visibleEvents.length;
  const feedbackOnEvent = readFeedback?.id && visibleEvents.some(({ handoff, kind }) => readFeedback.id === `${handoff.id}-${kind}`);
  const feedbackOnReview = reviewQueueExpanded && readFeedback?.reviewId && reviewRequests.some((request) =>
    request.id === readFeedback.reviewId && (request.resultBinding === 'stale' || ['pending_user', 'pending_review'].includes(request.status)));
  useLayoutEffect(() => {
    if (nextEventIndex.current === null) return;
    reportEvents.current?.querySelectorAll('article > button')[nextEventIndex.current]?.focus();
    nextEventIndex.current = null;
  }, [eventLimit]);
  const { followUp, awaitingAcceptance, failed } = currentDailyFollowUp(handoffs, statusForTask);
  const toggleTaskList = (event, group) => {
    if (event.target !== event.currentTarget) return;
    const open = event.currentTarget.open;
    setExpandedTaskLists(old => ({ ...old, [group]: open }));
  };
  const readGroup = readFeedback?.group;
  const feedbackOnTaskList = reportExpanded && expandedTaskLists[readGroup]
    && (readGroup !== 'awaiting-acceptance' || awaitingAcceptance.length > 0);
  const pendingUserReviews = pendingUserDecisionRequests(reviewRequests).length;
  const snapshotTasks = useMemo(() => ceoManualPatrol ? new Map(handoffs.map((item) => [item.id, item])) : null, [ceoManualPatrol, handoffs]);
  const { handoffById, activityById } = useMemo(() => {
    if (!reportExpanded || (!activeWorkflowByTask?.size && !pendingDeliveryAcceptances.length)) return {};
    const handoffById = new Map(handoffs.map(handoff => [handoff.id, handoff]));
    const activityById = new Map();
    const deliveryByTask = groupPendingDeliveries(pendingDeliveryAcceptances);
    for (const id of new Set([...(activeWorkflowByTask?.keys() ?? []), ...deliveryByTask.keys()])) {
      const handoff = handoffById.get(id);
      if (!handoff) continue;
      const activity = describeTodoActivity(handoff, { activeStep: activeWorkflowByTask?.get(id), deliveries: deliveryByTask.get(id) });
      if (activity.displayStatus) activityById.set(id, activity);
    }
    return { handoffById, activityById };
  }, [reportExpanded, handoffs, activeWorkflowByTask, pendingDeliveryAcceptances]);
  const openReportTask = (handoff, options = {}) => onViewHandoff(handoff, { ...options, overviewTaskSource: 'report' });
  const patrolNeedsRead = manualPatrolFeedback?.status === 'needs-read';
  const patrolRetryVisible = patrolNeedsRead || (manualPatrolFeedback?.status === 'reading' && manualPatrolFeedback.retried);
  useLayoutEffect(() => {
    if (manualPatrolFeedback?.status !== 'ready' || !returnFromPatrolRead.current) return;
    returnFromPatrolRead.current = false;
    if (document.activeElement === document.body) patrolButton.current?.focus();
  }, [manualPatrolFeedback]);
  const patrolMessage = !manualPatrolFeedback ? null : {
    saving: '正在保存巡查快照…',
    reading: manualPatrolFeedback.confirmed ? '快照已保存，正在更新巡查状态…' : '正在重新读取巡查状态…',
    'needs-read': manualPatrolFeedback.confirmed ? '快照已保存，巡查状态暂未刷新。'
      : manualPatrolFeedback.retried ? '仍无法读取巡查状态，本次巡查未确认。' : '未能确认本次巡查是否完成，请先重新读取巡查状态。',
    ready: manualPatrolFeedback.confirmed ? (manualPatrolFeedback.retried ? '巡查状态已更新。' : '巡查快照已保存。') : '最近巡查状态已读取，本次巡查仍未确认。',
  }[manualPatrolFeedback.status];
  return <><details className="daily-report wb-ui-surface" onToggle={(event) => {
    if (event.target !== event.currentTarget) return;
    setReportExpanded(event.currentTarget.open);
    if (!event.currentTarget.open) setReviewQueueExpanded(false);
  }}>
      <summary><span className="overview-support-copy"><b>CEO 日报</b>
        <small className="overview-report-counts">
          <span>{reportDate === today ? '今日' : reportDate} {eventCount} 条记录</span>{' '}
          {followUp.length > 0 && <span>待跟进 {followUp.length}</span>}{' '}
          {awaitingAcceptance.length > 0 && <span>待终验 {awaitingAcceptance.length}</span>}{' '}
          {pendingUserReviews > 0 && <span>待决策 {pendingUserReviews}</span>}
        </small>
      </span></summary>
      <div className="daily-report-body" role="region" aria-label="CEO 日报内容">
        {reportExpanded && !feedbackOnEvent && !feedbackOnReview && !feedbackOnTaskList && readFeedback?.content}
        {reportExpanded && <details className="daily-report-current" onToggle={(event) => {
          if (event.target === event.currentTarget) setReviewQueueExpanded(event.currentTarget.open);
        }}>
          <summary>验收队列 · {pendingUserReviews} 条待你决定</summary>
          <ReviewQueues reviewRequests={reviewRequests} handoffs={handoffs} cards={cards} displayGoals={displayGoals} busy={busy} onViewHandoff={openReportTask}
            readFeedback={feedbackOnReview ? readFeedback : null} />
          <p>验收记录不代表业务指标变化或正式业务审批。</p>
        </details>}
        <details className="daily-report-current" onToggle={event => toggleTaskList(event, 'follow-up')}><summary>当前待跟进 · {followUp.length} 条</summary>
          {reportExpanded && <TaskList items={followUp} cards={cards} busy={busy} onView={openReportTask} executionStatus={executionStatus} formatDate={formatDate}
            activityById={activityById} handoffById={handoffById} displayGoals={displayGoals} emptyText="当前没有待跟进任务。"
            readGroup="follow-up" readFeedback={feedbackOnTaskList ? readFeedback : null} />}
        </details>
        {awaitingAcceptance.length > 0 && <details className="daily-report-current" onToggle={event => toggleTaskList(event, 'awaiting-acceptance')}><summary>待用户终验 · {awaitingAcceptance.length} 项任务</summary>
          {reportExpanded && <TaskList items={awaitingAcceptance} cards={cards} busy={busy} onView={openReportTask} executionStatus={executionStatus} formatDate={formatDate}
            activityById={activityById} handoffById={handoffById} displayGoals={displayGoals} readGroup="awaiting-acceptance" readFeedback={feedbackOnTaskList ? readFeedback : null} />}
        </details>}
        <details className="daily-report-current" onToggle={event => toggleTaskList(event, 'failed')}><summary>失败诊断 · {failed.length} 条</summary>
          {reportExpanded && <TaskList items={failed} cards={cards} busy={busy} onView={openReportTask} executionStatus={executionStatus} formatDate={formatDate}
            displayGoals={displayGoals} emptyText="当前没有失败记录。" readGroup="failed" readFeedback={feedbackOnTaskList ? readFeedback : null} />}
        </details>
        <div className="daily-report-day" role="group" aria-label="日报记录">
          <div className="button-row">
            <label className="daily-report-date">日报日期<select ref={reportDateControl} value={reportDate} disabled={!otherDates.length}
              onChange={(event) => chooseReportDate(event.target.value)}>
              <option value={today}>{today}（今天，{countEvents(today)} 条记录）</option>
              {otherDates.map((date) => <option key={date} value={date}>{date} · {countEvents(date)} 条记录</option>)}
            </select></label>
            {shortcutDate && <button className="button" type="button" onClick={() => {
              reportDateControl.current?.focus();
              chooseReportDate(shortcutDate);
            }}>{reportDate === today ? '查看最近有记录的日期' : '回到今天'}</button>}
          </div>
          {(dates.length > 0 || reportQuery) && <div className="daily-report-search">
            <label>跨日期查找<input ref={reportSearchControl} type="text" maxLength={160} value={reportQuery}
              placeholder="任务目标、卡片名或任务编号" onChange={event => changeReportQuery(event.target.value)} /></label>
            {reportQuery && <button className="button" type="button" onClick={() => {
              changeReportQuery('');
              reportSearchControl.current?.focus();
            }}>清除日报查找</button>}
          </div>}
          {query ? <p className="daily-report-source" role="status">所有日期 · 找到 {events.length} 条匹配记录
            {remainingEvents > 0 && ` · 已显示 ${visibleEvents.length} 条`}</p>
            : <p className="daily-report-source">按本地日期汇总，最近的事件在前。</p>}
          {reportExpanded && (events.length ? <>
            <div className="daily-report-events" ref={reportEvents}>{visibleEvents.map(({ handoff, kind, label, timestamp, goal, card, actionLabel }) => {
              const result = kind === 'ended' && handoff.execution?.status === 'completed' ? completedResultForHandoff(handoff) : null;
              const number = query || eventLabelCounts.get(actionLabel) > 1 ? ` · 编号 ${handoff.id}` : '';
              const eventId = `${handoff.id}-${kind}`;
              return <article key={eventId}>
                <span>{label} · {timestamp}</span>
                <div><b>{goal}</b><small>{card} · {kind === 'ended' || kind === 'interrupted' ? executionStatus(handoff.execution?.status, handoff) : '任务记录'}{number}</small>
                  <TaskResultPreview summary={result?.summary} /></div>
                <button className="button" disabled={busy} type="button" aria-label={`查看任务：${actionLabel}${number}`}
                  onClick={(event) => openReportTask(handoff, { trigger: event.currentTarget, ceoReadLocation: { id: eventId } })}>查看任务</button>
                {readFeedback?.id === eventId && readFeedback.content}
              </article>;
            })}</div>
            {events.length > DAILY_REPORT_BATCH_SIZE && (!query || remainingEvents > 0) && <div className="button-row">
              {!query && <span className="daily-report-source" role="status">已显示 {visibleEvents.length} / {events.length} 条</span>}
              {remainingEvents > 0 && <button className="button" type="button" disabled={busy} onClick={() => {
                nextEventIndex.current = visibleEvents.length;
                if (query) setSearchLimit(eventLimit + DAILY_REPORT_BATCH_SIZE);
                else setReportPage({ date: reportDate, limit: eventLimit + DAILY_REPORT_BATCH_SIZE });
              }}>{query ? '显示更多匹配记录' : '显示更早记录'}（剩余 {remainingEvents} 条）</button>}
            </div>}
          </> : query ? <div className="workspace-empty daily-report-empty"><b>没有匹配的记录</b><span>可以换个关键词，或清除查找后按日期查看。</span></div>
          : <div className="workspace-empty daily-report-empty"><b>该日期暂无任务记录</b>
            {!otherDates.length && <span>创建任务后，这里会按日期显示任务记录。</span>}</div>)}
        </div>
        <section className="daily-report-current daily-report-manual" aria-label="手动状态巡查">
          <h4>CEO 手动巡查</h4>
          {typeof onRunManualPatrol === 'function' && <button className="button" type="button" ref={patrolButton} aria-disabled={busy || patrolNeedsRead}
            onClick={busy || patrolNeedsRead ? undefined : onRunManualPatrol}>立即巡查</button>}
          {patrolMessage && <div className="daily-report-patrol-feedback">
            <span role={patrolNeedsRead && !manualPatrolFeedback.confirmed ? 'alert' : 'status'}>{patrolMessage}</span>
            {patrolRetryVisible && <button className="button" type="button" aria-disabled={busy} onClick={(event) => {
              if (busy) return;
              returnFromPatrolRead.current = document.activeElement === event.currentTarget;
              void onRefreshManualPatrol();
            }}>重新读取巡查状态</button>}
          </div>}
          <p>保存状态快照并准备 CEO 分析任务。手动启动分析任务后才会调用模型。</p>
          {ceoManualReviewHandoff
            ? <p>CEO 分析任务 · {executionStatus(ceoManualReviewHandoff.execution?.status, ceoManualReviewHandoff)} <button className="button" type="button" disabled={busy} onClick={(event) => openReportTask(ceoManualReviewHandoff, { trigger: event.currentTarget })}>打开 CEO 分析任务</button></p>
            : ceoManualPatrol?.analysisHandoffId
              ? <p>已关联的 CEO 分析任务记录无法读取。</p>
              : ceoManualPatrol && typeof onCreateCEOReview === 'function' && <button className="button button-primary" type="button" disabled={busy || patrolNeedsRead} onClick={onCreateCEOReview}>创建 CEO 分析任务</button>}
          {ceoManualPatrol && <details className="daily-report-current"><summary>最近检查结果 · {ceoManualPatrol.items?.length ?? 0} 项待关注</summary><p>检查时间：{new Date(ceoManualPatrol.generatedAt).toLocaleString()} · {ceoManualPatrol.items?.length ?? 0} 项待关注 · 档案维护队列：{ceoManualPatrol.archiveMaintenance?.status === 'available' ? `发现 ${ceoManualPatrol.archiveMaintenance.scannedCount} 项${ceoManualPatrol.archiveMaintenance.mayBeTruncated ? '（最多显示100项）' : ''}` : '暂不可用'}。</p>
            {(ceoManualPatrol.items ?? []).map((item) => {
              const handoff = snapshotTasks?.get(item.handoffId);
              const snapshotGoal = displayGoals?.get(handoff?.id) || item.goal || handoff?.goal || item.taskId || item.handoffId || item.employeeId || '未记录任务目标';
              const goal = handoff ? taskGoalPreview(snapshotGoal) : snapshotGoal;
              return <p className="daily-report-snapshot-item" key={`${item.type}:${item.handoffId ?? item.targetId ?? item.taskId}`}>
                <span>{item.type === 'failed_handoff' ? '失败任务' : item.type === 'queued_paused' ? `暂停队列（${item.pauseReason ?? '原因未记录'}）` : item.type === 'parked_waiting_governance' ? '已安全让出执行槽，等待会话治理' : item.type === 'unknown_interruption' ? '中断状态待核实（仍占执行槽）' : item.type === 'pending_execution_permission' ? '待处理执行权限请求' : item.type === 'unassigned_target' ? '未归属目标' : item.type === 'active_session' ? '活动会话' : '工作项'}：{goal}</span>{' '}
                {handoff ? <button className="button" type="button" disabled={busy} aria-label={`查看任务：${goal}`}
                  onClick={(event) => openReportTask(handoff, { trigger: event.currentTarget })}>查看任务</button>
                  : item.handoffId && <small>关联任务暂不可查看。</small>}
              </p>;
            })}
          </details>}
        </section>
        <details className="daily-report-current">
          <summary>运行与效率</summary>
          {runtimeDiagnostics?.modelRequests
            ? <><p>模型请求：处理中 {runtimeDiagnostics.modelRequests.active} · 排队中 {runtimeDiagnostics.modelRequests.queued} · 并行上限 {runtimeDiagnostics.modelRequests.limit}（{runtimeDiagnostics.modelRequests.coverage}）。</p><p>最近排队耗时 {Number.isFinite(runtimeDiagnostics.lastQueueWaitMs) ? `${runtimeDiagnostics.lastQueueWaitMs} 毫秒` : '暂无记录'} · 占用并发名额时长 {Number.isFinite(runtimeDiagnostics.lastStreamSlotHeldMs) ? `${runtimeDiagnostics.lastStreamSlotHeldMs} 毫秒` : '暂无记录'}。模型生成耗时尚未记录。</p>
              <h5>各模型渠道的近期情况</h5>
              {runtimeDiagnostics.modelRequests.observationWindowLimit
                ? <small>统计最近 {runtimeDiagnostics.modelRequests.observationWindowLimit} 次请求的已记录时长。模型生成耗时和费用另计。</small>
                : <small>近期统计暂不可用。</small>}
              {(runtimeDiagnostics.modelRequests.modelRoutes ?? []).length
                ? <ul>{runtimeDiagnostics.modelRequests.modelRoutes.map((route) => <li key={JSON.stringify([route.provider, route.model])} style={{ overflowWrap: 'anywhere' }}>
                  <code>{route.provider}/{route.model}</code>：请求 {route.count} 次（完成 {route.outcomes.completed}、拒绝 {route.outcomes.rejected}、取消 {route.outcomes.cancelled}、失败 {route.outcomes.failed}）；等待中 {route.queued}、处理中 {route.active}；平均 / 最长等待 {route.queueWaitMs.average === null ? '—' : `${Math.round(route.queueWaitMs.average)} / ${Math.round(route.queueWaitMs.max)} 毫秒`}；平均 / 最长占用名额时长 {route.streamSlotHeldMs.average === null ? '—' : `${Math.round(route.streamSlotHeldMs.average)} / ${Math.round(route.streamSlotHeldMs.max)} 毫秒`}。
                </li>)}</ul>
                : <p>暂无可显示的模型渠道记录。</p>}
              {runtimeDiagnostics.modelRequests.unattributed && <p>未能识别渠道的请求 {runtimeDiagnostics.modelRequests.unattributed.count} 次 · 等待中 {runtimeDiagnostics.modelRequests.unattributed.queued} · 处理中 {runtimeDiagnostics.modelRequests.unattributed.active}。系统只按实际路由识别渠道。</p>}
            </>
            : <p>模型请求统计暂不可用，等待时间和生成时间也尚无记录。</p>}
          <p>任务并发与模型并发分别统计。</p>
        </details>
        {(ceoScheduleAdapter || ceoScheduleIntake || typeof onPrepareScheduleIntake === 'function' || typeof onCreateSchedule === 'function') && <details className="daily-report-current">
          <summary>定时巡查设置 · {ceoScheduleAdapter?.enabled ? '已启用' : ceoScheduleAdapter?.scheduleId ? '停用待核对' : '未启用'}</summary>
          <p>定时巡查：{ceoScheduleAdapter?.enabled ? '已开启' : ceoScheduleAdapter?.scheduleId ? '已关闭，关闭状态待确认' : '未开启'} · {ceoScheduleAdapter?.configured ? '规则已设置' : '尚未设置'}。接收会话：{ceoScheduleIntake?.registered ? '已就绪' : ceoScheduleIntake?.prepared ? '正在准备' : '尚未准备'}。开启后会创建 DSH 定时提醒并唤醒已绑定的会话。达到任务次数上限后，系统会尝试停止提醒。已送达的提醒可能再次唤醒会话，但不会重复创建巡查任务。</p>
          {typeof onPrepareScheduleIntake === 'function' && <button className="button" type="button" disabled={busy || ceoScheduleIntake?.registered} onClick={onPrepareScheduleIntake}>{ceoScheduleIntake?.prepared ? '重新注册收件工具' : '准备技术收件会话'}</button>}
          {ceoScheduleIntake?.sessionId && <small>收件 Session：{ceoScheduleIntake.sessionId}</small>}
          {!ceoScheduleAdapter?.configured && <>
            <label>巡查频率<select value={scheduleCadence} onChange={(event) => setScheduleCadence(event.target.value)} disabled={busy}><option value="daily">每天一次</option><option value="interval">固定间隔</option></select></label>
            {scheduleCadence === 'daily'
              ? <><label>当地时间（HH:MM:SS）<input value={scheduleTime} onChange={(event) => setScheduleTime(event.target.value)} placeholder="例如 08:30:00" /></label><label>时区<input value={scheduleTimeZone} onChange={(event) => setScheduleTimeZone(event.target.value)} placeholder="例如 Asia/Hong_Kong" /></label></>
              : <label>间隔秒数（至少 60）<input type="number" min="60" max="31536000" step="1" value={scheduleInterval} onChange={(event) => setScheduleInterval(event.target.value)} /></label>}
            <label>最多创建巡查任务数（1–1000）<input type="number" min="1" max="1000" step="1" value={scheduleMaxOccurrences} onChange={(event) => setScheduleMaxOccurrences(event.target.value)} /></label>
            {typeof onCreateSchedule === 'function' && <button className="button button-primary" type="button" disabled={busy || !ceoScheduleIntake?.registered
              || !Number.isInteger(Number(scheduleMaxOccurrences)) || Number(scheduleMaxOccurrences) < 1 || Number(scheduleMaxOccurrences) > 1000
              || scheduleCadence === 'daily' && (!scheduleTime.trim() || !scheduleTimeZone.trim())
              || scheduleCadence === 'interval' && (!Number.isInteger(Number(scheduleInterval)) || Number(scheduleInterval) < 60)}
              onClick={() => onCreateSchedule(scheduleCadence === 'daily'
                ? { daily: { time: scheduleTime.trim(), time_zone: scheduleTimeZone.trim() } }
                : { every_seconds: Number(scheduleInterval) }, Number(scheduleMaxOccurrences))}>创建并启用巡查 Schedule</button>}
          </>}
          {ceoScheduleAdapter?.configured && <p>频率：{ceoScheduleAdapter.selector?.daily ? `${ceoScheduleAdapter.selector.daily.time} ${ceoScheduleAdapter.selector.daily.time_zone} 每日` : ceoScheduleAdapter.selector?.every_seconds ? `每 ${ceoScheduleAdapter.selector.every_seconds} 秒` : '未知'} · 巡查任务上限 {ceoScheduleAdapter.maxOccurrences} · 已处理 {ceoScheduleAdapter.processedOccurrences ?? 0}</p>}
          {ceoScheduleAdapter?.scheduleId && typeof onDisableSchedule === 'function' && <button className="button" type="button" disabled={busy} onClick={onDisableSchedule}>{ceoScheduleAdapter.enabled ? '停用并删除 Schedule' : '重试停用 / 删除 Schedule'}</button>}
        </details>}
        {undated > 0 && <p className="daily-report-note">另有 {undated} 条任务记录缺少可用日期字段，无法归入日报；验收队列按持久记录汇总，不受日期切换影响。</p>}
      </div>
  </details>{!reportExpanded && readFeedback?.content}</>;
}

export function AiWorkspacePage({ adapter, preview = false, busy = false, executionSettings, onSetExecutionConcurrency, executionLimitDraft, onExecutionLimitDraftChange, executionSaveStatus, onRefreshExecutionSettings, archiveWorkspaceCapability = false, onArchiveBindingChanged = () => {}, onArchiveCardsSynced = async () => {}, canSyncArchiveCards = true, archiveOpenRequest = null, onArchiveOpenRequestHandled = () => {}, onArchivePathDirtyChange, onArchivePassageSaved, cards, rememberedSection, releaseOpenRequest = false, onReleaseOpenRequestHandled, onReleaseUpdateState, releaseDiscovery, globalUpdateDiscovery = false, archiveReturn, onOpenUpdateQueueTask, onOpenRecoveredTask }) {
  const [section, setSection] = useState(() => releaseOpenRequest ? 'release' : archiveOpenRequest ? 'archive' : rememberedSection?.current ?? 'archive');
  const [releaseMetadataRequest, requestReleaseMetadata] = useState(0);
  const content = useRef(null);
  const displayedSection = useRef(section);
  const scrollPositions = useRef(new Map());
  const activateSection = useCallback((next) => {
    if (next === displayedSection.current) return;
    if (content.current) scrollPositions.current.set(displayedSection.current, content.current.scrollTop);
    setSection(next);
  }, []);
  useLayoutEffect(() => {
    displayedSection.current = section;
    if (rememberedSection) rememberedSection.current = section;
    if (content.current) content.current.scrollTop = scrollPositions.current.get(section) ?? 0;
  }, [rememberedSection, section]);
  useEffect(() => {
    if (releaseOpenRequest) activateSection('release');
    else if (archiveOpenRequest) activateSection('archive');
  }, [activateSection, archiveOpenRequest, releaseOpenRequest]);
  useLayoutEffect(() => {
    if (section !== 'release' || !releaseOpenRequest) return;
    if (content.current) content.current.scrollTop = 0;
    content.current?.querySelector('#workbench-release-heading')?.focus({ preventScroll: true });
    if (releaseOpenRequest === 'check') requestReleaseMetadata((previous) => previous + 1);
    onReleaseOpenRequestHandled?.();
  }, [onReleaseOpenRequestHandled, releaseOpenRequest, section]);
  return <section className="workspace-page ai-page wb-ui-surface desktop-settings" aria-labelledby="desktop-settings-title">
    <header className="desktop-settings-heading">
      <h2 id="desktop-settings-title">工作台设置</h2>
    </header>
    <nav className="ai-workspace-sections" aria-label="工作台设置页面">
      <button id="ai-workspace-tab-archive" className={`ai-workspace-section is-archive${section === 'archive' ? ' is-current' : ''}`} type="button" aria-pressed={section === 'archive'} aria-controls="ai-workspace-archive" onClick={() => activateSection('archive')}>协作档案</button>
      <button id="ai-workspace-tab-execution" className={`ai-workspace-section is-execution${section === 'execution' ? ' is-current' : ''}`} type="button" aria-pressed={section === 'execution'} aria-controls="ai-workspace-execution" onClick={() => activateSection('execution')}>任务调度</button>
      <button id="ai-workspace-tab-mobile-sharing" className={`ai-workspace-section is-mobile-sharing${section === 'mobile-sharing' ? ' is-current' : ''}`} type="button" aria-pressed={section === 'mobile-sharing'} aria-controls="ai-workspace-mobile-sharing" onClick={() => activateSection('mobile-sharing')}>任务快照</button>
      <button id="ai-workspace-tab-release" className={`ai-workspace-section is-release${section === 'release' ? ' is-current' : ''}`} type="button" aria-pressed={section === 'release'} aria-controls="ai-workspace-release" onClick={() => activateSection('release')}>版本与更新</button>
    </nav>
    <div className="desktop-settings-content" ref={content}>
      <div className="desktop-settings-panel is-wide" id="ai-workspace-archive" hidden={section !== 'archive'} aria-labelledby="ai-workspace-tab-archive">
        {(archiveWorkspaceCapability || preview && adapter?.persistentPreview === true)
          ? <ArchiveWorkspace active={section === 'archive'} adapter={adapter} cards={cards} onBindingChanged={onArchiveBindingChanged} onCardsSynced={onArchiveCardsSynced} canSyncArchiveCards={canSyncArchiveCards} openRequest={archiveOpenRequest} onOpenRequestHandled={onArchiveOpenRequestHandled} onPathDirtyChange={onArchivePathDirtyChange} onPassageSaved={onArchivePassageSaved} archiveReturn={archiveReturn} onOpenRecoveredTask={onOpenRecoveredTask} />
          : <section className="desktop-settings-unavailable" aria-label="协作档案">
            <h3>协作档案</h3>
            <p className="note">{preview ? '此预览不连接协作档案。请到桌面 DSH 的工作台设置绑定或查看档案。' : '当前 DSH 没有提供协作档案接口，无法在此设置档案位置。请检查工作台插件是否已启用。'}</p>
          </section>}
      </div>
      <div className="desktop-settings-panel" id="ai-workspace-release" hidden={section !== 'release'} aria-labelledby="ai-workspace-tab-release">
        <LocalReleaseCenter active={section === 'release'} adapter={adapter} preview={preview} archiveWorkspaceCapability={archiveWorkspaceCapability} onUpdateState={onReleaseUpdateState} metadataRequest={releaseMetadataRequest} releaseDiscovery={releaseDiscovery} globalUpdateDiscovery={globalUpdateDiscovery} onOpenUpdateQueueTask={onOpenUpdateQueueTask} />
      </div>
      <div className="desktop-settings-panel" id="ai-workspace-execution" hidden={section !== 'execution'} aria-labelledby="ai-workspace-tab-execution">
        <ExecutionConcurrencySettings adapter={adapter} busy={busy} settings={executionSettings} draftValue={executionLimitDraft}
          onDraftChange={onExecutionLimitDraftChange} onSave={onSetExecutionConcurrency} saveStatus={executionSaveStatus} onRefresh={onRefreshExecutionSettings} />
      </div>
      <div className="desktop-settings-panel" id="ai-workspace-mobile-sharing" hidden={section !== 'mobile-sharing'} aria-labelledby="ai-workspace-tab-mobile-sharing">
        <MobileSharingPreview adapter={adapter} />
      </div>
    </div>
  </section>;
}

export function ExecutionConcurrencySettings({ adapter, busy = false, settings, draftValue, onDraftChange, onSave, saveStatus, onRefresh }) {
  const maxConcurrent = Number.isSafeInteger(settings?.maxConcurrent) && settings.maxConcurrent > 0 ? settings.maxConcurrent : null;
  const [localDraft, setLocalDraft] = useState(null);
  const limitControl = useRef(null);
  const currentDraft = typeof onDraftChange === 'function' ? draftValue : localDraft;
  const setDraft = typeof onDraftChange === 'function' ? onDraftChange : setLocalDraft;
  const draft = currentDraft ?? String(maxConcurrent ?? '');
  useEffect(() => {
    if (currentDraft != null && currentDraft.trim() && Number(currentDraft) === maxConcurrent) setDraft(null);
  }, [currentDraft, maxConcurrent, setDraft]);
  const parsed = draft.trim() ? Number(draft) : NaN;
  const valid = Number.isSafeInteger(parsed) && parsed > 0;
  const supportsControl = typeof adapter?.setExecutionConcurrency === 'function' && typeof onSave === 'function';
  const available = supportsControl && maxConcurrent !== null;
  const changed = valid && parsed !== maxConcurrent;
  const unconfirmed = saveStatus === 'unknown';
  const canSave = available && !busy && !unconfirmed && changed;
  const recheck = typeof onRefresh === 'function' && (unconfirmed || supportsControl && !available);
  const refreshSettings = async (event) => {
    if (busy) return;
    const control = event.currentTarget;
    if (await onRefresh() && (document.activeElement === control || !control.isConnected && document.activeElement === document.body)) {
      limitControl.current?.focus();
    }
  };
  return <section className="workspace-page desktop-settings-schedule" aria-label="工作台任务并发">
    <PageHeading title="任务调度" description="调整后续任务可同时使用的运行名额。" />
    {available ? <form onSubmit={(event) => { event.preventDefault(); if (canSave) onSave(parsed); }}>
      <label htmlFor="workbench-execution-concurrency">最多同时跑几个任务</label>
      <div className="execution-concurrency-actions">
        <input ref={limitControl} id="workbench-execution-concurrency" type="number" min="1" step="1" inputMode="numeric" value={draft} readOnly={busy} aria-invalid={!valid} onChange={(event) => setDraft(event.target.value)} />
        <button className="button button-primary" type="submit" aria-disabled={!canSave}>保存调度设置</button>
      </div>
      {!valid ? <p className="note" role="status">请输入大于 0 的整数。</p>
        : unconfirmed || saveStatus === 'saving' ? <p className="note">最近读回的上限：{maxConcurrent} 个。</p>
          : <p className="note">当前已保存：{maxConcurrent} 个。{changed ? '新上限尚未保存，只保留在当前工作台。' : '没有待保存的更改。'}</p>}
      <p className="note" role="status">{saveStatus === 'saving' ? '正在保存调度设置…'
        : saveStatus === 'saved' && valid && !changed ? '调度设置已保存。' : ''}</p>
    </form> : <p className="note">{supportsControl ? '当前没有可编辑的调度设置。尚未读取到已保存的任务数。' : '当前环境不支持更改任务调度。若在预览中，请到桌面 DSH 的工作台设置调整。'}</p>}
    {(unconfirmed || recheck) && <div className="desktop-settings-schedule-recovery">
      {unconfirmed && <p className="note" role="alert">暂未确认本次保存。请重新读取工作台，核对当前调度设置。</p>}
      {recheck && <button className="button" type="button" aria-disabled={busy} onClick={refreshSettings}>重新读取工作台</button>}
    </div>}
    {available && <p className="note">默认同时运行 1 个任务。改动只影响后续任务，已启动的任务不会中断。AI 每次仍只处理 1 个请求；这不是用量或费用上限。</p>}
    {settings && <section className="desktop-settings-schedule-state" aria-label="运行名额">
      <dl><div><dt>已占用名额</dt><dd>{Number.isSafeInteger(settings.activeCount) ? settings.activeCount : '未知'}</dd></div>
        <div><dt>已让出名额、待处理</dt><dd>{Number.isSafeInteger(settings.parkedCount) ? settings.parkedCount : '未知'}</dd></div></dl>
      <p className="note">中断后，未确认已停止且空闲的任务仍占名额。</p>
    </section>}
  </section>;
}

export function ModelTrialPanel({
  records = [],
  draft = {},
  onDraftChange = () => {},
  busy,
  onPrepare,
  preview = false,
  modelTrialRunAvailable = false,
  modelTrialReconcileAvailable = false,
  transportDiagnostics = [],
  attempts = [],
  uncertainPreparationIds = [],
  onRunPrepared = async () => null,
  onRecheck = async () => false,
  onReconcile = async () => null
}) {
  const [receipt, setReceipt] = useState(null);
  const [failure, setFailure] = useState("");
  const setField = field => event => {
    onDraftChange({
      ...draft,
      [field]: event.target.value
    });
    setReceipt(null);
    setFailure("");
  };
  const hasInput = Object.values(draft).some(Boolean);
  const canRun = !preview && modelTrialRunAvailable === true;
  const canReconcile = !preview && modelTrialReconcileAvailable === true;
  const submit = async event => {
    event.preventDefault();
    const input = {
      providerId: draft.providerId ?? "",
      modelId: draft.modelId ?? "",
      currency: draft.currency ?? "",
      amountCeiling: draft.amountCeiling ?? "",
      billingBasis: draft.billingBasis ?? ""
    };
    const saved = await onPrepare(input);
    if (!saved) {
      setFailure("条件已保留，但保存结果暂未确认。请查看工作台提示后再试。");
      return;
    }
    setFailure("");
    setReceipt(saved);
    onDraftChange({
      providerId: "",
      modelId: "",
      currency: "",
      amountCeiling: "",
      billingBasis: ""
    });
  };
  const clear = () => {
    onDraftChange({
      providerId: "",
      modelId: "",
      currency: "",
      amountCeiling: "",
      billingBasis: ""
    });
    setReceipt(null);
    setFailure("");
  };
  const runPrepared = async record2 => {
    if (!canRun || busy || attempts.some(item => item.preparationId === record2.id) || uncertainPreparationIds.includes(record2.id)) return;
    setFailure("");
    const result = await onRunPrepared(record2.id);
    if (result?.preparationId === record2.id && ["reserved", "transport_accepted", "outcome_unknown"].includes(result.status)) return;
    if (result?.message) {
      setFailure(result.message);
      return;
    }
    setFailure("测试请求状态暂未确认。为避免重复发送，此条件已锁定，请查询状态后再继续。");
  };
  const recheck = async record2 => {
    setFailure("");
    if (await onRecheck(record2.id)) setFailure("请求状态已更新，请按当前状态继续。");else setFailure("暂时无法查询请求状态。此条件仍已锁定，请勿重试。");
  };
  const reconcile = async record2 => {
    if (!canReconcile || busy || !attempts.some(item => item.preparationId === record2.id && ["reserved", "outcome_unknown"].includes(item.status))) return;
    setFailure("");
    const result = await onReconcile(record2.id);
    if (result?.message) {
      setFailure(result.message);
      return;
    }
    if (result?.preparationId !== record2.id || !["reserved", "transport_accepted", "outcome_unknown"].includes(result.status)) {
      setFailure("原请求状态仍无法确认。为避免重复请求，此条件继续锁定，请勿重试。");
    }
  };
  return <section className="model-trial" aria-label="模型服务测试条件">
  {<div className="model-trial-heading">
    {<div>
      {<p className="eyebrow">测试条件</p>}
      {<h3>模型服务测试</h3>}
    </div>}
    {<span className="status-pill">
      {records.length}
      {" 条记录"}
    </span>}
  </div>}
  {<p className="model-trial-note">
    {"填写服务商和模型标识、计费依据及预计金额上限。金额为 0 也不代表免费，计费依据尚未核实。请勿填写 API Key 或其他提示词。"}
    {preview ? "预览只在当前页面暂存条件，刷新后清除；不会连接模型服务或发送请求。" : "保存时会检查模型参数，可能查询已配置服务的可用能力；不会发送提示词或生成内容。"}
    {canRun ? "每次测试请求都要单独核对授权、报价、隔离和请求次数。当前环境支持此功能，本条仍需单独授权。" + (canReconcile ? "系统只会用匹配的成功结果确认原请求；支持查询不代表旧请求已有结果。" : "") : preview ? "预览中不能发送测试请求。" : "当前环境暂不支持安全测试请求。"}
  </p>}
  {<div className="model-trial-prompt">
    {<b>
      {"固定试用提示 · "}
      {MODEL_TRIAL_PROMPT_ID}
    </b>}
    {<code>{MODEL_TRIAL_PROMPT}</code>}
  </div>}
  {<form className="model-trial-form" onSubmit={event => {
      void submit(event);
    }}>
    {<label>
      {"Provider ID"}
      {<input required disabled={busy} maxLength={120} pattern={"[A-Za-z0-9][A-Za-z0-9._:\\x2f\\x2d]{0,119}"} value={draft.providerId ?? ""} onChange={setField("providerId")} placeholder="精确标识，不自动补全" />}
    </label>}
    {<label>
      {"Model ID"}
      {<input required disabled={busy} maxLength={160} pattern={"[A-Za-z0-9][A-Za-z0-9._:+\\x2f\\x2d]{0,159}"} value={draft.modelId ?? ""} onChange={setField("modelId")} placeholder="精确模型标识" />}
    </label>}
    {<label>意向金额上限{<input required disabled={busy} inputMode="decimal" maxLength={20} pattern={"(?:0|[1-9][0-9]{0,11})(?:\\.[0-9]{1,6})?"} value={draft.amountCeiling ?? ""} onChange={setField("amountCeiling")} placeholder="例如 0.25" />}</label>}
    {<label>
      {"币种代码（3 个大写字母）"}
      {<input required disabled={busy} maxLength={3} pattern="[A-Z]{3}" value={draft.currency ?? ""} onChange={setField("currency")} placeholder="USD" />}
    </label>}
    {<label className="model-trial-basis">
      {"计费依据 / 出处（人工填写，待核验）"}
      {<input required disabled={busy} maxLength={400} value={draft.billingBasis ?? ""} onChange={setField("billingBasis")} placeholder="例如官方价格表名称与版本；不要填写凭据" />}
    </label>}
    {<p className="model-trial-note">{"预计金额仅供参考，系统目前无法据此限制实际费用。保存后只登记一条测试请求，不代表已获批准或预留额度。"}</p>}
    {<div className="model-trial-actions">
    {<button className="button button-primary" type="submit" disabled={busy || !Object.values(draft).every(value => Boolean(value?.trim?.() ?? value))}>{"保存条件并检查模型"}</button>}
      {hasInput && <button className="button" type="button" disabled={busy} onClick={clear}>清除未保存条件</button>}
    </div>}
  </form>}
  {failure && <p className="model-trial-error" role="status">{failure}</p>}
  {receipt && <p className="model-trial-success" role="status">条件已记录（{receipt.id}）；{preview ? "模型参数尚未核对；未发送提示。" : receipt.controlsMaterialized === true ? "模型参数已核对；未发送固定提示或生成请求。" : "模型参数尚未核对；未发送请求。"}</p>}
  {records.length ? <div className="model-trial-records">{records.map(record2 => {
        const attempt = attempts.find(item => item.preparationId === record2.id) ?? null;
        const uncertain = uncertainPreparationIds.includes(record2.id) && !attempt;
        const transportDiagnostic = transportDiagnostics.find(item => item.preparationId === record2.id) ?? null;
        const recordCanRun = canRun && (!transportDiagnostic || transportDiagnostic.sendAvailable === true);
        return <ModelTrialReceipt key={record2.id} record={record2} transportDiagnostic={transportDiagnostic} attempt={attempt} uncertain={uncertain} busy={busy} canRun={recordCanRun} canReconcile={canReconcile} onRun={() => runPrepared(record2)} onRecheck={() => recheck(record2)} onReconcile={() => reconcile(record2)} />;
      })}</div> : <div className="workspace-empty daily-report-empty">
    {<b>尚未保存测试条件</b>}
    {<span>{"保存只登记测试条件。每次模型请求仍需单独核实并批准。"}</span>}
  </div>}
</section>;
}
function ModelTrialReceipt({
  record: record2,
  transportDiagnostic,
  attempt,
  uncertain,
  busy,
  canRun,
  canReconcile,
  onRun,
  onRecheck,
  onReconcile
}) {
  const statusText = {
    reserved: "已占用本次请求额度，结果待确认",
    transport_accepted: "发送服务已接收请求，服务商结果待确认",
    outcome_unknown: "结果暂时无法确认"
  };
  return <article className="model-trial-receipt">
  {<div>
    {<b>
      {record2.providerId}
      {" / "}
      {record2.modelId}
    </b>}
    {<span>
      {record2.currency}
      {" "}
      {record2.amountCeiling}
      {" · 意向上限 · 拟议请求次数 "}
      {record2.requestCount}
    </span>}
  </div>}
  {<span>计费依据：{record2.billingBasis}（尚未核实）</span>}
  {record2.controlsMaterialized === true && <span>本次模型设置：{record2.config?.reasoningEffort ?? "未指定推理强度"}；请求摘要 {record2.requestDigest?.slice(0, 12)}。</span>}
  {transportDiagnostic && <span>{transportDiagnostic.routeStatus === "registered" ? "已找到模型服务配置" : transportDiagnostic.routeStatus === "not_registered" ? "未找到模型服务配置" : "暂时无法确认模型服务配置"}；{transportDiagnostic.sendAvailable ? `已按本次请求核对本机计费规则 ${transportDiagnostic.costPolicyId} v${transportDiagnostic.costPolicyVersion}。` : "缺少适用的计费规则，暂不能发送请求。"}目前无法核实服务商实际账单。</span>}
  {<code>{record2.prompt}</code>}
  {<b>{"上次检查：暂不可用，尚未发送请求"}</b>}
  {record2.blockers.map(item => <span key={item.code}>{item.label}</span>)}
  {attempt && <div className="model-trial-attempt" role="status">
    {<b>测试请求：{statusText[attempt.status] ?? "状态无法识别"}{" · 请勿重试"}</b>}
    {attempt.status === "transport_accepted" && <span>{"请求已发送。此状态不能确认服务商已处理请求或是否产生费用。"}</span>}
    {attempt.status === "reserved" && <span>请求结果仍在确认中。请先查询本次状态。</span>}
    {attempt.status === "outcome_unknown" && <span>请求结果暂时无法确认。{canReconcile ? "可以查询原请求状态，系统不会重新发送或再次占用额度。" : "当前无法查询原请求状态，请稍后重试。"}</span>}
    {["reserved", "outcome_unknown"].includes(attempt.status) && canReconcile && <button className="button" type="button" disabled={busy} onClick={onReconcile}>查询原请求状态</button>}
    {attempt.createdAt && <span>请求时间：{attempt.createdAt}</span>}
  </div>}
  {uncertain && <div className="model-trial-attempt" role="status">
    {<b>请求结果暂未确认。为避免重复请求，此条件已锁定。</b>}
    {<button className="button" type="button" disabled={busy} onClick={onRecheck}>{"查询请求状态"}</button>}
  </div>}
  {!attempt && !uncertain && canRun && record2.status === "preflight_blocked" && record2.requestSent === false && <button className="button button-primary" type="button" disabled={busy} onClick={onRun}>{"发送一次测试请求（需单独批准）"}</button>}
</article>;
}
export function LongTermServiceContractPanel({
  draft = null,
  concurrencyAvailable = false,
  preview = false,
  busy,
  onSave = async () => null,
  preparations = [],
  attempts = [],
  confirmations = [],
  onConfirmPreparation = async () => null,
  onRevokeConfirmation = async () => null
}) {
  const empty = { supplierName: "", providerId: "", chargePolicy: "", retentionPolicy: "" };
  const formFor = (value) => value ? { supplierName: value.supplierName, providerId: value.providerId, chargePolicy: value.chargePolicy, retentionPolicy: value.retentionPolicy } : empty;
  const [form, setForm] = useState(() => formFor(draft));
  const [message, setMessage] = useState("");
  const [dirty, setDirty] = useState(false);
  const [baselineDigest, setBaselineDigest] = useState(() => concurrencyAvailable ? draft?.contentDigest ?? null : undefined);
  const [conflictDraft, setConflictDraft] = useState(null);
  const [hasConflict, setHasConflict] = useState(false);
  const [selectedPreparationId, setSelectedPreparationId] = useState("");
  const [conditionReviewed, setConditionReviewed] = useState(false);
  const matchingPreparations = preparations.filter(record => record.providerId === draft?.providerId
    && record.status === "preflight_blocked" && record.requestSent === false);
  const eligiblePreparationKey = matchingPreparations.map(record => record.id).join("|");
  const selectedPreparation = matchingPreparations.find(record => record.id === selectedPreparationId) ?? matchingPreparations[0] ?? null;
  const selectedAttempt = selectedPreparation ? attempts.find(attempt => attempt.preparationId === selectedPreparation.id) ?? null : null;
  const selectedConfirmationHistory = selectedPreparation
    ? confirmations.filter(item => item.preparationId === selectedPreparation.id).sort((a, b) => String(b.confirmedAt).localeCompare(String(a.confirmedAt))) : [];
  const activeConfirmation = selectedConfirmationHistory.find(item => !item.revokedAt && item.contractContentDigest === draft?.contentDigest) ?? null;
  const latestConfirmation = selectedConfirmationHistory[0] ?? null;
  const savedReceiptText = draft?.contentDigest ? JSON.stringify({
    contentDigestVersion: draft.contentDigestVersion, supplierName: draft.supplierName, providerId: draft.providerId,
    chargePolicy: draft.chargePolicy, retentionPolicy: draft.retentionPolicy, contentScope: draft.contentScope,
    credentialPolicy: draft.credentialPolicy, verificationStatus: draft.verificationStatus, approvalStatus: draft.approvalStatus,
    contentDigest: draft.contentDigest, updatedAt: draft.updatedAt,
  }, null, 2) : "";
  useEffect(() => {
    if (dirty) return;
    setForm(formFor(draft));
    setBaselineDigest(concurrencyAvailable ? draft?.contentDigest ?? null : undefined);
    setConflictDraft(null); setHasConflict(false);
  }, [draft?.updatedAt, draft?.contentDigest, dirty, concurrencyAvailable]);
  useEffect(() => {
    if (!matchingPreparations.some(record => record.id === selectedPreparationId)) {
      setSelectedPreparationId(matchingPreparations[0]?.id ?? "");
    }
    setConditionReviewed(false);
  }, [draft?.contentDigest, eligiblePreparationKey]);
  const change = field => event => {
    setForm(old => ({ ...old, [field]: event.target.value }));
    setDirty(true); setMessage("");
  };
  const submit = async event => {
    event.preventDefault();
    if (busy) return;
    const input = { supplierName: form.supplierName.trim(), providerId: form.providerId, chargePolicy: form.chargePolicy.trim(), retentionPolicy: form.retentionPolicy.trim() };
    if (concurrencyAvailable) input.expectedContentDigest = baselineDigest ?? null;
    const saved = await onSave(input);
    if (saved?.conflict) {
      setConflictDraft(saved.latestDraft ?? null); setHasConflict(true);
      setMessage("保存未应用：当前已存版本已变化，输入仍保留。核对当前版本并明确采用新基线后，可再次手动保存。");
      return;
    }
    if (!saved) { setMessage("保存结果暂未确认。请查看工作台提示后再试。"); return; }
    setForm(formFor(saved)); setBaselineDigest(concurrencyAvailable ? saved.contentDigest ?? null : undefined);
    setDirty(false); setConflictDraft(null); setHasConflict(false);
    setMessage("条件已更新，仍需核实并批准后才能调用模型。");
  };
  const adoptLatestBaseline = () => {
    setBaselineDigest(concurrencyAvailable ? conflictDraft?.contentDigest ?? null : undefined);
    setHasConflict(false); setConflictDraft(null);
    setMessage("已采用当前已存版本作为保存基线；输入未变更，请再次手动保存以应用。");
  };
  return <details className="long-term-contract">
    <summary><b>模型服务接入条件</b><span>{draft ? "条件已保存" : "尚未填写"}{" · 仅限测试内容 · 待核实 / 待批准"}</span></summary>
    <p className="long-term-contract-note">{preview ? "预览仅在当前页面暂存这些条件；" : "此处保存你填写的接入条件；"}当前不会连接服务商、读取本机服务配置或调用模型。获批后也只允许使用测试内容。凭据请留在服务商本地配置中，勿在此填写凭据、真实资料、提示词或接口密钥。</p>
    {draft && <p className="long-term-contract-note" role="status">{"当前条件：仅限测试内容 · 凭据在服务商本地配置 · 待核实 / 待批准 · 最近更新 "}{draft.updatedAt}</p>}
    {draft?.contentDigest && <><label className="long-term-contract-receipt">已保存核对凭证（点击选择后可复制）<textarea aria-label="已保存核对凭证" readOnly rows={10} value={savedReceiptText} onFocus={(event) => event.currentTarget.select()} /></label><p className="long-term-contract-note">凭证只对应最近一次成功保存的四项条件；当前未保存表单改动不在凭证或摘要中。</p></>}
    {draft?.contentDigest && <div className="long-term-contract-confirmation">
      <h4>确认本次试用所用条件</h4>
      <p className="long-term-contract-note">确认只关联下面选定的测试请求和当前服务条件。它不会核实报价、限制实际费用或批准模型调用。每次发送仍需单独批准。</p>
      {!matchingPreparations.length && <p className="long-term-contract-note">还没有符合此服务商的测试请求。先在上方填写并保存条件。</p>}
      {matchingPreparations.length > 0 && <>
          <label>测试请求<select disabled={busy || dirty} value={selectedPreparation?.id ?? ""} onChange={event => { setSelectedPreparationId(event.target.value); setConditionReviewed(false); }}>
          {matchingPreparations.map(record => <option key={record.id} value={record.id}>{record.modelId} · {record.currency} {record.amountCeiling}{attempts.some(attempt => attempt.preparationId === record.id) ? " · 已消费" : ""} · {record.id}</option>)}
        </select></label>
        {selectedPreparation && <div className="long-term-contract-fixed">
          <b>测试请求：{selectedPreparation.id}</b>
          <span>Provider / Model：{selectedPreparation.providerId} / {selectedPreparation.modelId}</span>
          <span>测试提示：{selectedPreparation.promptId} · 测试内容 · 请求次数 {selectedPreparation.requestCount}</span>
          <span>供应方：{draft.supplierName} · Provider：{draft.providerId}</span>
          <span>收费条件：{draft.chargePolicy}</span>
          <span>保留策略：{draft.retentionPolicy}</span>
          <code>条件摘要：{draft.contentDigest}</code>
        </div>}
        {activeConfirmation
          ? <div role="status"><p>此准备项已有匹配的有效确认（{activeConfirmation.id}）。草稿摘要变化会撤销旧确认；撤回也不能取消已发送请求。</p><button className="button" type="button" disabled={busy} onClick={() => { void onRevokeConfirmation(activeConfirmation.id); }}>撤回本次确认</button></div>
          : selectedAttempt
            ? <p className="long-term-contract-note" role="status">此测试请求已使用，不能再次确认或发送。你仍可查看此前的确认记录。</p>
          : <>
            {latestConfirmation?.revokedAt && <p className="long-term-contract-note" role="status">上次确认已撤回或因服务条件变化失效；如仍同意当前版本，请重新核对并确认。</p>}
            <label className="long-term-contract-review"><input type="checkbox" checked={conditionReviewed} disabled={busy || dirty || !selectedPreparation} onChange={event => setConditionReviewed(event.target.checked)} />我已核对上方服务条件，并确认用于这条测试请求。</label>
            <button className="button button-primary" type="button" disabled={busy || preview || dirty || !selectedPreparation || Boolean(selectedAttempt) || !conditionReviewed || !draft.contentDigest} onClick={() => { if (selectedPreparation && draft.contentDigest && !selectedAttempt) void onConfirmPreparation({ preparationId: selectedPreparation.id, expectedContractContentDigest: draft.contentDigest }); }}>确认测试请求条件</button>
          </>}
      </>}
    </div>}
    {draft && !draft.contentDigest && <p className="long-term-contract-note" role="status">当前运行环境未提供版本摘要，草稿和表单仍可查看与维护。</p>}
    {hasConflict && <div className="long-term-contract-note" role="alert">
      <p>{conflictDraft ? `当前保存版本：${conflictDraft.contentDigest ?? "运行环境未提供版本摘要"} · 待核实 / 待批准 · 更新时间：${conflictDraft.updatedAt}` : "当前没有已保存条件；另一个窗口中的保存状态已变化。"}</p>
      <button type="button" className="button" disabled={busy} onClick={adoptLatestBaseline}>采用当前已存版本作为新基线，保留我的输入</button>
    </div>}
    <form className="long-term-contract-form" onSubmit={event => { void submit(event); }}>
      <label>供应方名称<input required disabled={busy} maxLength="120" value={form.supplierName} onChange={change("supplierName")} placeholder="仅填名称，不填账号或凭据" /></label>
      <label>精确 Provider ID<input required disabled={busy} maxLength="120" value={form.providerId} onChange={change("providerId")} placeholder="按服务方给出的标识填写" /></label>
      <label>收费条件与依据<textarea required disabled={busy} maxLength="600" rows="3" value={form.chargePolicy} onChange={change("chargePolicy")} placeholder="例如计费单位、计价依据与版本；不要填写接口密钥" /></label>
      <label>保留策略与依据<textarea required disabled={busy} maxLength="600" rows="3" value={form.retentionPolicy} onChange={change("retentionPolicy")} placeholder="例如输入/输出保留期限与删除依据" /></label>
      <div className="long-term-contract-fixed"><span>内容：只允许测试内容</span><span>凭据：请在服务商本地配置，插件不会收集</span><span>状态：待核实 / 待批准，保存条件不会批准调用</span></div>
      <button className="button button-primary" type="submit" disabled={busy || !form.supplierName.trim() || !form.providerId.trim() || !form.chargePolicy.trim() || !form.retentionPolicy.trim()}>保存草稿 / 替换当前条件</button>
    </form>
    {message && <p className="long-term-contract-note" role="status">{message}</p>}
  </details>;
}
export function discoveryReviewDecisionLabel(status) {
  if (["accepted", "pending_user", "adopted_pending"].includes(status)) return "通过";
  if (status === "rework") return "返工";
  if (status === "rejected") return "拒绝";
  return "待处理";
}

export function TopicExplorationPanel({
  candidates = [],
  cards = [],
  handoffs = [],
  draft = {},
  onDraftChange = () => {},
  busy,
  onExplore,
  onAdoptCandidate,
  onViewHandoff = () => {},
  onUpdated = () => {},
  authorizationAdapter,
  publicTopicSearchAvailable = false,
  preview = false,
  connectorOnly = false
}) {
  const mode = connectorOnly ? "public_connector" : draft.mode ?? "synthetic";
  const topic = draft.topic ?? "";
  const candidateTitle = draft.candidateTitle ?? "";
  const sourceTitle = draft.sourceTitle ?? "";
  const sourceUrl = draft.sourceUrl ?? "";
  const note = draft.note ?? "";
  const connectorAvailable = !preview && publicTopicSearchAvailable === true;
  const [receipt, setReceipt] = useState(null);
  const [failure, setFailure] = useState("");
  const [adoptionCardIds, setAdoptionCardIds] = useState({});
  const adoptionCards = useMemo(() => cards.filter((card) => card.responsibleAgentId), [cards]);
  const cardContexts = useMemo(() => cardSelectionContexts(adoptionCards, { showProject: true }), [adoptionCards]);
  const [agentProposals, setAgentProposals] = useState([]);
  const [agentApprovals, setAgentApprovals] = useState([]);
  const [agentContextPreviews, setAgentContextPreviews] = useState({});
  const [selectedAgentContextHandoff, setSelectedAgentContextHandoff] = useState("");
  const [agentDiscoveryBusy, setAgentDiscoveryBusy] = useState(false);
  const [agentDiscoveryFailure, setAgentDiscoveryFailure] = useState("");
  const [agentApprovalIds, setAgentApprovalIds] = useState({});
  const canReviewAgentProposals = !preview && typeof authorizationAdapter?.listAgentDiscoveryProposals === "function"
    && typeof authorizationAdapter?.previewAgentDiscoveryContext === "function"
    && typeof authorizationAdapter?.approveAgentDiscoveryContext === "function"
    && typeof authorizationAdapter?.revokeAgentDiscoveryContext === "function"
    && typeof authorizationAdapter?.bindAgentDiscoveryProposalSearchApproval === "function"
    && typeof authorizationAdapter?.searchAgentDiscoveryProposalOnce === "function"
    && typeof authorizationAdapter?.captureCompletedAgentDiscoveryReview === "function";
  const captureAgentReview = async (subjectId) => {
    if (agentDiscoveryBusy || !subjectId) return;
    setAgentDiscoveryBusy(true);
    try {
      await authorizationAdapter.captureCompletedAgentDiscoveryReview({ subjectId });
      await refreshAgentProposals();
    } catch { setAgentDiscoveryFailure("未能读取已完成的独立审核结果；请核对当前审核任务与结果。界面不会代替审核人作出结论。"); }
    finally { setAgentDiscoveryBusy(false); }
  };
  const reviewStatusLabel = (assignment) => {
    if (!assignment) return "等待主管关系配置";
    const labels = { awaiting_supervisor: "等待主管筛选", review_assigned: "独立审核处理中", accepted: "审核已通过，等待CEO范围内采纳",
      rework: "审核要求返工", rejected: "审核拒绝", pending_user: "已升级为用户待决", adopted_pending: "已由CEO采纳" };
    const taskStatus = assignment.adoptionTaskStatus;
    const taskLabel = taskStatus === "completed" ? " · 执行已完成" : taskStatus === "failed" ? " · 执行失败"
      : taskStatus === "interrupted" ? " · 执行中断" : taskStatus === "running" || taskStatus === "starting" ? " · 正在执行"
        : taskStatus === "pending" ? " · 等待执行授权或领取" : "";
    return `${labels[assignment.reviewStatus] ?? assignment.reviewStatus}${taskLabel}${assignment.managerTaskStatus === "pending" ? " · 主管任务待启动" : ""}`;
  };
  const executionStatusLabel = (assignment) => assignment?.adoptionTaskStatus === "completed" ? "采纳任务已完成"
    : ["failed", "interrupted"].includes(assignment?.adoptionTaskStatus) ? "采纳任务异常中止 · 请按现有恢复流程核对"
    : assignment?.executionStatus === "awaiting_authorization"
    ? "已审核通过 · 等待对应执行授权；可从CEO任务继续" : assignment?.executionStatus === "awaiting_activation"
      ? "建议已进入CEO授权工作流 · 等待执行者领取" : assignment?.executionStatus === "started"
        ? "执行任务已启动" : assignment?.executionStatus === "stale"
      ? "原执行范围已变化 · 需要重新核对" : assignment?.reviewStatus === "accepted" && assignment?.ceoHandoffStatus === "pending"
          ? "审核已通过 · CEO任务待授权或启动" : "";
  const refreshAgentProposals = async () => {
    setAgentDiscoveryBusy(true);
    try {
      const [proposals, approvals] = await Promise.all([
        authorizationAdapter.listAgentDiscoveryProposals(), authorizationAdapter.getPublicTopicSearchAuthorizations()
      ]);
      setAgentProposals(Array.isArray(proposals) ? proposals : []);
      setAgentApprovals(Array.isArray(approvals) ? approvals.filter((item) => item.status === "active" && !item.consumed) : []);
      setAgentDiscoveryFailure("");
    } catch { setAgentDiscoveryFailure("无法读取当前待审核建议或授权列表。只能在Host与Owner授权可用时继续。"); }
    finally { setAgentDiscoveryBusy(false); }
  };
  const previewAgentContext = async (handoffId) => {
    setAgentDiscoveryBusy(true);
    try {
      const preview = await authorizationAdapter.previewAgentDiscoveryContext({ handoffId });
      setAgentContextPreviews((old) => ({ ...old, [handoffId]: preview }));
      setAgentDiscoveryFailure("");
    } catch { setAgentDiscoveryFailure("无法预览资料范围：需要当前任务仍有效且已有模型/任务授权。"); }
    finally { setAgentDiscoveryBusy(false); }
  };
  const approveAgentContext = async (handoffId) => {
    const scope = agentContextPreviews[handoffId];
    if (!scope || agentDiscoveryBusy || !window.confirm("确认只向此 handoff、当前会话和 request、当前业务卡及冻结账号/作品范围提供任务上下文？授权有效期为 60 分钟。")) return;
    setAgentDiscoveryBusy(true);
    try {
      await authorizationAdapter.approveAgentDiscoveryContext({ handoffId, expectedContextDigest: scope.contextDigest, acknowledgeScope: true, ttlMinutes: 60 });
      setAgentContextPreviews((old) => ({ ...old, [handoffId]: null }));
      await refreshAgentProposals();
    } catch { setAgentDiscoveryFailure("资料范围未通过确认，或当前任务、账号绑定、作品快照已变化。"); }
    finally { setAgentDiscoveryBusy(false); }
  };
  const revokeAgentContext = async (handoffId, grantId) => {
    if (!grantId || agentDiscoveryBusy || !window.confirm("撤销此 handoff 的 Agent选题资料授权？后续读取需要重新预览并批准。")) return;
    setAgentDiscoveryBusy(true);
    try {
      await authorizationAdapter.revokeAgentDiscoveryContext({ handoffId, grantId });
      await refreshAgentProposals();
    } catch { setAgentDiscoveryFailure("资料授权已变化或无法撤销，请刷新后核对当前状态。"); }
    finally { setAgentDiscoveryBusy(false); }
  };
  const bindAgentProposal = async (proposalId) => {
    const approvalId = agentApprovalIds[proposalId];
    if (!approvalId || agentDiscoveryBusy) return;
    setAgentDiscoveryBusy(true);
    try {
      await authorizationAdapter.bindAgentDiscoveryProposalSearchApproval({ proposalId, approvalId });
      await refreshAgentProposals();
    } catch { setAgentDiscoveryFailure("绑定失败：请核对主题、授权范围、到期时间和建议所属业务卡。"); }
    finally { setAgentDiscoveryBusy(false); }
  };
  const searchAgentProposal = async (proposalId) => {
    if (agentDiscoveryBusy || !window.confirm("将使用该建议专属的 synthetic_only 单次授权执行公开检索，并把结果留在待评估状态。继续？")) return;
    setAgentDiscoveryBusy(true);
    try {
      await authorizationAdapter.searchAgentDiscoveryProposalOnce({ proposalId });
      await refreshAgentProposals();
      await onUpdated();
    } catch { setAgentDiscoveryFailure("单次检索未完成。请查看Host授权、期限、建议上下文及服务状态。"); }
    finally { setAgentDiscoveryBusy(false); }
  };
  const canSubmit = mode === "synthetic" ? Boolean(topic.trim()) : mode === "public_connector" ? connectorAvailable && Boolean(topic.trim()) : Boolean(topic.trim() && candidateTitle.trim() && sourceTitle.trim() && sourceUrl.trim());
  const change = field => event => {
    onDraftChange({
      ...draft,
      [field]: event.target.value
    });
    setReceipt(null);
    setFailure("");
  };
  const submit = async event => {
    event.preventDefault();
    if (busy || !canSubmit) return;
    const input = mode === "public_declaration" ? {
      topic: topic.trim(),
      mode,
      candidateTitle: candidateTitle.trim(),
      sourceTitle: sourceTitle.trim(),
      sourceUrl,
      ...(note.trim() ? {
        note: note.trim()
      } : {})
    } : {
      topic: topic.trim(),
      mode
    };
    const saved = await onExplore(input);
    if (!saved) {
      setFailure("本次没有保存回执；输入已保留，请查看工作台提示后重试。");
      return;
    }
    setFailure("");
    setReceipt(saved);
  };
  return <section className="topic-exploration" aria-label="单主题探索与待评估候选">
  {<div className="topic-exploration-heading">
    {<div>
      {<p className="eyebrow">本机记录</p>}
      {<h3>{"单主题探索 / 待评估"}</h3>}
    </div>}
    {<span className="status-pill">
      {candidates.length}
      {" 项待评估"}
    </span>}
  </div>}
  {<p className="topic-exploration-note">{"候选只保留在“待评估”；公开连接器仅在当前 Host 明确提供且授权后执行单次主题检索。"}</p>}
  {canReviewAgentProposals && <section className="topic-exploration-authorization" aria-label="Agent选题和GitHub项目建议">
    <h4>Agent 建议审核</h4>
    <p className="topic-exploration-note">Agent 只提交建议，不会自行检索或采纳。GitHub 建议仅能绑定 github.com 的 synthetic_only 单次授权；检索结果仍待独立评估。</p>
    <div className="button-row">
      <select disabled={agentDiscoveryBusy} aria-label="选择运行中的Agent任务以预览发现资料范围" value={selectedAgentContextHandoff}
        onChange={(event) => setSelectedAgentContextHandoff(event.target.value)}>
        <option value="">选择运行中的Agent任务</option>
        {handoffs.filter((item) => item.execution?.status === "running").map((item) => <option key={item.id} value={item.id}>
          {cards.find((card) => card.id === item.cardId)?.title ?? item.cardId} · {item.snapshot?.agent?.name ?? item.agentId}
        </option>)}
      </select>
      <button type="button" disabled={agentDiscoveryBusy || !selectedAgentContextHandoff} onClick={() => void previewAgentContext(selectedAgentContextHandoff)}>预览本任务资料范围</button>
    </div>
    {agentContextPreviews[selectedAgentContextHandoff] && <div>
      <p>业务卡：{cards.find((card) => card.id === agentContextPreviews[selectedAgentContextHandoff].cardId)?.title ?? agentContextPreviews[selectedAgentContextHandoff].cardId} · 项目：{agentContextPreviews[selectedAgentContextHandoff].projectName ?? "未关联项目"}</p>
      <p>账号：{agentContextPreviews[selectedAgentContextHandoff].accountIdentity ?? "未绑定"} · 快照：{agentContextPreviews[selectedAgentContextHandoff].snapshotId ?? "无"}</p>
      <p>已发布作品：{agentContextPreviews[selectedAgentContextHandoff].publishedWorks.map((work) => work.title).join("、") || "无"}</p>
      <p>档案路径：{agentContextPreviews[selectedAgentContextHandoff].archivePathReferences.join("、") || "无"}</p>
      <button type="button" disabled={agentDiscoveryBusy} onClick={() => void approveAgentContext(selectedAgentContextHandoff)}>确认批准此任务资料范围（60分钟）</button>
    </div>}
    <button type="button" disabled={agentDiscoveryBusy} onClick={() => void refreshAgentProposals()}>读取待审核建议和未消费授权</button>
    {agentDiscoveryFailure && <p role="alert">{agentDiscoveryFailure}</p>}
    {agentProposals.map((proposal) => <article key={proposal.proposalId} className="topic-candidate-card">
      <strong>{proposal.kind === "github" ? "GitHub 项目建议" : "选题建议"}：{proposal.publicTopic}</strong>
      <p>{proposal.rationale}</p><p>限制：{proposal.limitations}</p><p>采纳建议：{proposal.adoptionAdvice}</p>
      <p>业务卡：{cards.find((card) => card.id === proposal.cardId)?.title ?? proposal.cardId}{proposal.projectName ? ` · ${proposal.projectName}` : ""} · 状态：{proposal.status === "submitted_for_review" ? "已提交待独立审核" : "候选待评估"}{proposal.modelAuthorizationStatus === "pending" ? " · 模型授权待批" : ""} · Agent资料范围：{proposal.dataAccessCurrent ? "已批准" : "待批准"}</p>
      <p>主管筛选与独立审核：{reviewStatusLabel(proposal.reviewAssignment)}</p>
      {executionStatusLabel(proposal.reviewAssignment) && <p>执行状态：{executionStatusLabel(proposal.reviewAssignment)}</p>}
      {proposal.reviewAssignment?.managerHandoffId && proposal.reviewAssignment.managerTaskStatus !== "completed" && <button type="button" onClick={() => onViewHandoff(proposal.reviewAssignment.managerHandoffId)}>查看主管筛选任务</button>}
      {proposal.reviewAssignment?.reviewHandoffId && <div>
        <button type="button" onClick={() => onViewHandoff(proposal.reviewAssignment.reviewHandoffId)}>查看独立审核任务</button>
        {proposal.reviewAssignment.reviewTaskStatus === "completed" && !proposal.reviewAssignment.reviewerResultDigest
          && <button type="button" disabled={agentDiscoveryBusy} onClick={() => void captureAgentReview(proposal.proposalId)}>读取已完成的审核结果</button>}
        {proposal.reviewAssignment.reviewerResultDigest && <p>Host已核对实际审核结果：{discoveryReviewDecisionLabel(proposal.reviewAssignment.reviewStatus)} · 结果摘要 {proposal.reviewAssignment.reviewerResultDigest.slice(0, 12)}</p>}
      </div>}
      {proposal.reviewAssignment?.pendingUserRequestId && <p>用户待决请求：{proposal.reviewAssignment.pendingUserRequestId}</p>}
      {proposal.reviewAssignment?.adoptionHandoffId && <button type="button" onClick={() => onViewHandoff(proposal.reviewAssignment.adoptionHandoffId)}>查看CEO既有任务中的待采纳建议</button>}
      {proposal.reviewAssignment?.ceoHandoffId && proposal.reviewAssignment.ceoHandoffId !== proposal.reviewAssignment.adoptionHandoffId
        && <button type="button" onClick={() => onViewHandoff(proposal.reviewAssignment.ceoHandoffId)}>打开CEO建议任务 / 执行授权入口</button>}
      {proposal.dataAccessCurrent && proposal.contextGrantId && <button type="button" disabled={agentDiscoveryBusy} onClick={() => void revokeAgentContext(proposal.handoffId, proposal.contextGrantId)}>撤销本任务资料范围</button>}
      {proposal.dataAccessStatus === "pending" && <div>
        {!agentContextPreviews[proposal.handoffId] && <button type="button" disabled={agentDiscoveryBusy} onClick={() => void previewAgentContext(proposal.handoffId)}>预览本任务资料范围</button>}
        {agentContextPreviews[proposal.handoffId] && <div><p>账号：{agentContextPreviews[proposal.handoffId].accountIdentity ?? "未绑定"} · 快照：{agentContextPreviews[proposal.handoffId].snapshotId ?? "无"}</p>
          <p>已发布作品：{agentContextPreviews[proposal.handoffId].publishedWorks.map((work) => work.title).join("、") || "无"}</p>
          <p>档案路径：{agentContextPreviews[proposal.handoffId].archivePathReferences.join("、") || "无"}</p>
          <button type="button" disabled={agentDiscoveryBusy} onClick={() => void approveAgentContext(proposal.handoffId)}>确认批准此任务资料范围（60分钟）</button></div>}
      </div>}
      {proposal.receipt?.retrievals?.map((item, index) => <p key={`${item.candidateId}-${index}`}>{item.title} · <a href={item.canonicalUrl} target="_blank" rel="noreferrer">核查来源</a></p>)}
      {proposal.candidateIds?.length > 0 && <details><summary>候选ID证据</summary><p>{proposal.candidateIds.join("、")}</p></details>}
      {proposal.recommendations?.map((recommendation) => <div key={recommendation.recommendationId}>
        <p>具体候选建议：{recommendation.rationale} · 限制：{recommendation.limitations} · 建议：{recommendation.adoptionAdvice}</p>
        <p>审核状态：{reviewStatusLabel(recommendation.reviewAssignment)}</p>
        {executionStatusLabel(recommendation.reviewAssignment) && <p>执行状态：{executionStatusLabel(recommendation.reviewAssignment)}</p>}
        {recommendation.reviewAssignment?.managerHandoffId && recommendation.reviewAssignment.managerTaskStatus !== "completed" && <button type="button" onClick={() => onViewHandoff(recommendation.reviewAssignment.managerHandoffId)}>查看主管筛选任务</button>}
        {recommendation.reviewAssignment?.reviewHandoffId && <>
          <button type="button" onClick={() => onViewHandoff(recommendation.reviewAssignment.reviewHandoffId)}>查看独立审核任务</button>
          {recommendation.reviewAssignment.reviewTaskStatus === "completed" && !recommendation.reviewAssignment.reviewerResultDigest
            && <button type="button" disabled={agentDiscoveryBusy} onClick={() => void captureAgentReview(recommendation.recommendationId)}>读取已完成的审核结果</button>}
          {recommendation.reviewAssignment.reviewerResultDigest && <p>已核对审核结果：{discoveryReviewDecisionLabel(recommendation.reviewAssignment.reviewStatus)} · {recommendation.reviewAssignment.reviewerResultDigest.slice(0, 12)}</p>}
        </>}
        {recommendation.reviewAssignment?.pendingUserRequestId && <p>用户待决请求：{recommendation.reviewAssignment.pendingUserRequestId}</p>}
        {recommendation.reviewAssignment?.adoptionHandoffId && <button type="button" onClick={() => onViewHandoff(recommendation.reviewAssignment.adoptionHandoffId)}>查看CEO既有任务中的待采纳建议</button>}
        {recommendation.reviewAssignment?.ceoHandoffId && recommendation.reviewAssignment.ceoHandoffId !== recommendation.reviewAssignment.adoptionHandoffId
          && <button type="button" onClick={() => onViewHandoff(recommendation.reviewAssignment.ceoHandoffId)}>打开CEO建议任务 / 执行授权入口</button>}
      </div>)}
      {!proposal.approvalId && <div className="button-row">
        <select disabled={agentDiscoveryBusy} aria-label={`为 ${proposal.publicTopic} 选择精确授权`} value={agentApprovalIds[proposal.proposalId] ?? ""}
          onChange={(event) => setAgentApprovalIds((old) => ({ ...old, [proposal.proposalId]: event.target.value }))}>
          <option value="">选择同主题且范围匹配的未消费授权</option>
          {agentApprovals.filter((approval) => approval.topic === proposal.publicTopic
            && (proposal.kind !== "github" || JSON.stringify(approval.allowedHosts) === '["github.com"]'))
            .map((approval) => <option key={approval.approvalId} value={approval.approvalId}>仅合成资料 · {approval.approvalId} · 到期 {new Date(approval.expiresAt).toLocaleString()}</option>)}
        </select>
        <button type="button" disabled={agentDiscoveryBusy || !agentApprovalIds[proposal.proposalId]} onClick={() => void bindAgentProposal(proposal.proposalId)}>绑定到此建议</button>
      </div>}
      {proposal.approvalId && proposal.status === "submitted_for_review" && <button type="button" disabled={agentDiscoveryBusy} onClick={() => void searchAgentProposal(proposal.proposalId)}>确认后单次公开检索</button>}
    </article>)}
  </section>}
  <details className="topic-exploration-authorization">
    <summary>公开主题搜索授权</summary>
    {!connectorAvailable && <p className="topic-exploration-note">当前固定搜索服务不可用；签发授权不会自动连接或发送请求。</p>}
    <PublicTopicSearchAuthorizationPanel adapter={authorizationAdapter} busy={busy} previewMode={preview} />
  </details>
  {<form className="topic-exploration-form" onSubmit={event => {
      void submit(event);
    }}>
    {!connectorOnly && <label>候选来源方式{<select disabled={busy} value={mode} onChange={event => {
          onDraftChange({
            ...draft,
            mode: event.target.value
          });
          setReceipt(null);
          setFailure("");
        }}>
        {<option value="synthetic">本地合成目录</option>}
        {<option value="public_declaration">登记用户已核对的公开来源</option>}
        {(connectorAvailable || mode === "public_connector") && <option value="public_connector" disabled={!connectorAvailable}>{"Host 受控公开连接器"}</option>}
      </select>}</label>}
    {<label>主题{<input disabled={busy} maxLength={120} value={topic} onChange={change("topic")} placeholder="每次输入一个主题，例如：内容互动" />}</label>}
    {mode === "public_declaration" && <>
      {<label>候选标题{<input disabled={busy} maxLength={120} value={candidateTitle} onChange={change("candidateTitle")} />}</label>}
      {<label>来源标题{<input disabled={busy} maxLength={160} value={sourceTitle} onChange={change("sourceTitle")} />}</label>}
      {<label>
        {"公开页面 HTTPS 地址"}
        {<input disabled={busy} maxLength={2048} value={sourceUrl} onChange={change("sourceUrl")} placeholder="https://example.org/page" />}
      </label>}
      {<label>补充说明（可选）{<textarea disabled={busy} maxLength={240} rows={2} value={note} onChange={change("note")} />}</label>}
      {<p className="topic-exploration-note">{"此表单仅登记用户声明的公开页面地址；此表单不联网请求或验证网址，也不会主动打开外链。只接受 HTTPS 域名格式，拒绝账号密码、非默认端口、IP 字面地址、本地域名、查询串和片段；格式检查不证明公网可达性。"}</p>}
    </>}
    {mode === "synthetic" && <p className="topic-exploration-note">只匹配内置合成目录；来源会醒目标为合成示例，不代表真实资料。</p>}
    {mode === "public_connector" && (connectorAvailable ? <p className="topic-exploration-note">{"可用只表示当前 Host 存在连接器；每次提交仍由 Host 按主题独立授权，仅提交合成主题，不填真实资料。连接器声明与返回来源未独立验证，新候选只进入待评估。"}</p> : <div className="topic-exploration-note">
      {<p>{connectorOnly ? "当前 Host 的公开主题连接器不可用；不会发送请求。请核对固定连接器是否已加载。" : "当前 Host 的公开主题连接器不可用；不会发送检索请求。请切换到本地合成目录或人工登记。"}</p>}
      {!connectorOnly && <button className="button" type="button" disabled={busy} onClick={() => {
          onDraftChange({
            ...draft,
            mode: "synthetic"
          });
          setReceipt(null);
          setFailure("");
        }}>切换到本地合成目录</button>}
    </div>)}
    {mode !== "public_connector" && !connectorAvailable && <p className="topic-exploration-note">{"Host 公开主题连接器不可用；本页不会发送公开检索请求。"}</p>}
    {<div className="topic-exploration-actions">{<button className="button button-primary" disabled={busy || !canSubmit} type="submit">{mode === "public_connector" ? "手动检索此主题" : mode === "synthetic" ? "本地匹配并登记候选" : "登记候选 / 来源"}</button>}</div>}
  </form>}
  {failure && <p className="topic-exploration-error" role="status">{failure}</p>}
  {receipt && <div className="topic-exploration-receipt" role="status">
    {<b>
      {"保存回执：新增候选 "}
      {receipt.createdCount}
      {" 项，追加来源 "}
      {receipt.sourceAddedCount - receipt.createdCount}
      {" 条，重复来源 "}
      {receipt.duplicateCount}
      {" 项；新记录均为待评估。"}
    </b>}
    {receipt.outcomes.map((item, index) => <span key={`${item.candidateId}-${index}`}>{item.title}：{item.result === "created" ? "已登记" : item.result === "source_added" ? "保留了另一来源" : item.result === "receipt_added" ? "已为既有来源补充连接器回执" : "同一来源已存在，未重复添加"}</span>)}
    {receipt.mode === "synthetic" && receipt.candidates.length === 0 && <span>本地合成目录没有匹配项；没有访问外部来源。</span>}
    {receipt.mode === "public_connector" && receipt.outcomes.length === 0 && <span>连接器没有返回匹配项；没有新增候选。</span>}
  </div>}
  {candidates.length ? <div className="topic-candidate-list">{candidates.map(candidate => <article className="topic-candidate" key={candidate.id}>
      {<div className="topic-candidate-heading">
        {<div>
          {<small>主题：{candidate.topic}</small>}
          {<b>{candidate.title}</b>}
        </div>}
        {<span className="status-pill">待评估</span>}
      </div>}
      {<div className="topic-candidate-sources">{candidate.sources.map((source, index) => <div className="topic-candidate-source" key={`${source.sourceKey}-${index}`}>
          {<b>{source.sourceType === "synthetic" ? "合成来源（合成示例）" : source.sourceType === "public_connector" ? "连接器返回的公开来源（回执未独立验证）" : "用户声明的公开来源（未请求 / 未验证）"}</b>}
          {<span>{source.sourceTitle}</span>}
          {source.connectorReceipt && <small>检索回执：{source.connectorReceipt.sourceTitle}{" · 提供方 "}{source.connectorReceipt.providerId}{" · "}{source.connectorReceipt.retrievedAt}（连接器声明，未独立验证）</small>}
          {source.sourceUrl && <code className="topic-source-url" title="可选择并复制的文本；不会打开">{source.sourceUrl}</code>}
          {source.note && <small>{source.note}</small>}
        </div>)}</div>}
      {candidate.handoffId
        ? <p className="topic-exploration-note">已采纳为待启动任务：{candidate.handoffId} {handoffs.find((item) => item.id === candidate.handoffId) && <button className="button" type="button" disabled={busy} onClick={() => onViewHandoff(handoffs.find((item) => item.id === candidate.handoffId))}>查看任务</button>}</p>
        : candidate.status === 'pending_evaluation' && typeof onAdoptCandidate === 'function' && <div className="button-row"><label>采纳到业务卡片<select disabled={busy} value={adoptionCardIds[candidate.id] ?? ''} onChange={(event) => setAdoptionCardIds((old) => ({ ...old, [candidate.id]: event.target.value }))}><option value="">选择已负责的卡片</option>{adoptionCards.map((card) => <option key={card.id} value={card.id}>{[card.title, cardContexts.get(card.id)].filter(Boolean).join(' · ')}</option>)}</select></label><button className="button" type="button" disabled={busy || !adoptionCardIds[candidate.id]} onClick={async () => { const adopted = await onAdoptCandidate({ candidateId: candidate.id, cardId: adoptionCardIds[candidate.id] }); if (adopted) setAdoptionCardIds((old) => ({ ...old, [candidate.id]: adoptionCardIds[candidate.id] })); }}>采纳并创建待启动任务</button></div>}
    </article>)}</div> : <div className="workspace-empty daily-report-empty">
    {<b>暂无待评估候选</b>}
    {<span>{connectorOnly ? "手动检索结果将在此显示为待评估候选；是否采纳由你逐项决定。" : "可手动触发一个主题进行本地合成匹配，或登记一条用户声明的公开来源。"}</span>}
  </div>}
</section>;
}
const REVIEW_SUBMISSIONS = {
  create: { saving: "正在提交验收请求…", checking: "正在核对本次验收请求…", check: "核对本次验收请求",
    retry: "按原请求重试", saved: "验收请求已保存。", unknown: "本次请求尚未确认。请先核对回执。" },
  escalate: { saving: "正在转交用户决定…", checking: "正在核对转交回执…", check: "核对本次转交回执",
    retry: "按原转交内容重试", saved: "已转交用户决定。", unknown: "转交结果尚未确认。请先核对回执。" },
  sign: { saving: "Host 正在验签…", checking: "正在核对验签回执…", check: "核对本次验签回执",
    retry: "按原凭证重试", saved: "Host 已验签并记录独立复核。", unknown: "验签结果尚未确认。请先核对回执。" },
};

export function HandoffReviewPanel({
  handoff,
  reviewRequests = [],
  busy,
  preview,
  formatDate: formatDate2,
  onSaveRequest,
  onDecide,
  onCheckDecision,
  allowNewRequest = true,
  reviewHistoryAvailable = false,
  onReadCurrentResult,
  onBackToTask,
  onFocusReview = target => target?.focus(),
  onDraftDirtyChange = () => {}
}) {
  const [risk, setRisk] = useState("ordinary");
  const [rationale, setRationale] = useState("");
  const [authorizationRef, setAuthorizationRef] = useState("");
  const [submissionPhase, setSubmissionPhase] = useState(null);
  const [pendingSubmission, setPendingSubmission] = useState(null);
  const [submissionMessage, setSubmissionMessage] = useState("");
  const [decisionReason, setDecisionReason] = useState("");
  const [decisionPhase, setDecisionPhase] = useState(null);
  const [pendingDecision, setPendingDecision] = useState(null);
  const [decisionMessage, setDecisionMessage] = useState("");
  const [staleResult, setStaleResult] = useState(false);
  const [readingResult, setReadingResult] = useState(false);
  const reviewRegion = useRef(null);
  const currentResultButton = useRef(null);
  const checkDecisionButton = useRef(null);
  const decisionOrigin = useRef(null);
  const checkSubmissionButton = useRef(null);
  const submissionOrigin = useRef(null);
  const submissionRunning = useRef(false);
  const [escalationRisk, setEscalationRisk] = useState("important");
  const [escalationReason, setEscalationReason] = useState("");
  const [signatureDraft, setSignatureDraft] = useState("");
  const [draftDirty, setDraftDirty] = useState({});
  const draftDirtyRef = useRef({});
  const draftBinding = useRef(null);
  const execution = handoff.execution ?? {};
  const resultBinding = JSON.stringify([execution.status, execution.sessionId, execution.result ?? null]);
  const updateDraftDirty = (key, value) => {
    if (value && !Object.values(draftDirtyRef.current).some(Boolean)) draftBinding.current = resultBinding;
    const next = {
      ...draftDirtyRef.current,
      [key]: value
    };
    draftDirtyRef.current = next;
    setDraftDirty(next);
    onDraftDirtyChange(Object.values(next).some(Boolean));
  };
  const hasResult = hasReviewableTaskResult(handoff);
  const handoffRequests = reviewRequests.filter(item => item.handoffId === handoff.id);
  const isHistorical = item => item.resultBinding === "stale" || item.sessionId !== execution.sessionId || !hasResult;
  const hasHistory = handoffRequests.some(isHistorical);
  const showCurrentResult = hasResult && handoffRequests.every(isHistorical);
  const canCreate = allowNewRequest && showCurrentResult && (!hasHistory || reviewHistoryAvailable);
  const needsResultRead = staleResult || (Object.values(draftDirty).some(Boolean) && draftBinding.current !== resultBinding);
  const canSubmit = Boolean(rationale.trim()) && (risk !== "ordinary" || Boolean(authorizationRef.trim()));
  const setCreateDraft = next => {
    setSubmissionMessage("");
    const value = {
      risk,
      rationale,
      authorizationRef,
      ...next
    };
    setRisk(value.risk);
    setRationale(value.rationale);
    setAuthorizationRef(value.authorizationRef);
    updateDraftDirty("panel", Boolean(value.rationale.trim() || value.authorizationRef.trim() || value.risk !== "ordinary"));
  };
  const cancelDraft = () => {
    setRisk("ordinary");
    setRationale("");
    setAuthorizationRef("");
    updateDraftDirty("panel", false);
  };
  const setSignatureText = value => {
    setSignatureDraft(value);
    updateDraftDirty("independent", Boolean(value.trim()));
  };
  const clearEscalation = () => {
    setEscalationReason("");
    setEscalationRisk("important");
    updateDraftDirty("escalation", false);
  };
  const clearSubmission = kind => {
    if (kind === "escalate") clearEscalation();
    else if (kind === "sign") setSignatureText("");
    else cancelDraft();
  };
  const submitReview = async (event, attempt, checking = false) => {
    event.preventDefault();
    if (busy || needsResultRead || submissionRunning.current || (!attempt && (!canSubmit || !canCreate || pendingSubmission))) return;
    const kind = attempt?.kind ?? "create";
    const button = event.nativeEvent.submitter ?? event.currentTarget;
    submissionOrigin.current = document.activeElement === button ? button : null;
    submissionRunning.current = true;
    setSubmissionPhase({ kind, operation: checking ? "checking" : "saving" });
    setSubmissionMessage("");
    try {
      if (!attempt) {
        const sessionId = execution.sessionId;
        const expectedResultDigest = await digestReviewResultInBrowser(handoff.id, sessionId, execution.result);
        attempt = { kind, sessionId, input: { handoffId: handoff.id, risk, rationale: rationale.trim(),
          authorizationRef: authorizationRef.trim() || null, expectedResultDigest } };
      }
      const outcome = await onSaveRequest(attempt, checking);
      if (outcome.status === "saved" || outcome.status === "changed") {
        setPendingSubmission(null);
        clearSubmission(kind);
        setSubmissionMessage(outcome.message ?? REVIEW_SUBMISSIONS[kind].saved);
      } else if (outcome.status === "stale") {
        setPendingSubmission(null);
        setStaleResult(true);
      } else if (outcome.status === "rejected") {
        setPendingSubmission(null);
        setSubmissionMessage(outcome.message);
      } else {
        setPendingSubmission({ ...attempt, canRetry: outcome.status === "pending" });
        setSubmissionMessage(outcome.message ?? REVIEW_SUBMISSIONS[kind].unknown);
      }
    } catch {
      setSubmissionMessage("暂时无法准备或核对请求。草稿已保留。");
    } finally {
      submissionRunning.current = false;
      setSubmissionPhase(null);
    }
  };
  const submissionBlocked = busy || needsResultRead || Boolean(submissionPhase) || Boolean(pendingSubmission);
  useLayoutEffect(() => {
    if (submissionPhase || !submissionOrigin.current) return;
    const origin = submissionOrigin.current;
    submissionOrigin.current = null;
    if (document.activeElement === origin || document.activeElement === document.body) {
      onFocusReview(currentResultButton.current ?? checkSubmissionButton.current ?? reviewRegion.current, reviewRegion.current);
    }
  }, [submissionPhase, submissionMessage, onFocusReview]);
  const clearDecisionDraft = () => {
    setDecisionReason("");
    updateDraftDirty("decision", false);
  };
  const updateDecision = async (event, draft, checking = false) => {
    if (busy || needsResultRead || decisionPhase || !draft.input.reason) return;
    decisionOrigin.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
    setDecisionPhase(checking ? "checking" : "saving");
    setDecisionMessage("");
    try {
      const outcome = await (checking ? onCheckDecision : onDecide)(draft.input, draft.request);
      if (outcome.status === "saved" || outcome.status === "changed") {
        setPendingDecision(null);
        clearDecisionDraft();
        setDecisionMessage(outcome.message ?? "本次验收决定已核对。");
      } else if (outcome.status === "stale") {
        setPendingDecision(null);
        setStaleResult(true);
      } else {
        if (outcome.status === "unconfirmed" || outcome.status === "pending") {
          setPendingDecision({ ...draft, canRetry: outcome.status === "pending" });
        }
        setDecisionMessage(outcome.message ?? "本次验收决定尚未确认。请先核对回执。");
      }
    } finally { setDecisionPhase(null); }
  };
  const decisionBlocked = submissionBlocked || Boolean(decisionPhase) || Boolean(pendingDecision);
  useLayoutEffect(() => {
    const origin = decisionOrigin.current;
    if (!origin || decisionPhase) return;
    decisionOrigin.current = null;
    if (document.activeElement === origin || document.activeElement === document.body) {
      onFocusReview(currentResultButton.current ?? checkDecisionButton.current ?? reviewRegion.current, reviewRegion.current);
    }
  }, [decisionPhase, onFocusReview]);
  const readCurrentResult = async (event) => {
    const control = event.currentTarget;
    const shouldRestoreFocus = control === control.ownerDocument.activeElement;
    setReadingResult(true);
    setSubmissionMessage("");
    setDecisionMessage("");
    try {
      if (!await onReadCurrentResult()) {
        setSubmissionMessage("暂时无法读取当前成果。可在这里重试。");
        return;
      }
      cancelDraft();
      clearEscalation();
      setSignatureText("");
      clearDecisionDraft();
      setPendingSubmission(null);
      setPendingDecision(null);
      setStaleResult(false);
      setSubmissionMessage("已读取当前任务。请核对当前成果后再提交。");
      if (shouldRestoreFocus) onFocusReview(reviewRegion.current, reviewRegion.current);
    } finally { setReadingResult(false); }
  };
  useEffect(() => () => onDraftDirtyChange(false), [handoff.id]);
  const hasReviewActivity = needsResultRead || readingResult || pendingSubmission || submissionPhase || submissionMessage
    || pendingDecision || decisionPhase || decisionMessage;
  if (execution.status !== "completed" && handoffRequests.length === 0 && !hasReviewActivity) return null;
  return <section ref={reviewRegion} id={`task-diagnostic-review-${handoff.id}`} tabIndex={-1} className="review-request-panel" aria-label="成果与验收">
  <div className="review-request-heading">
    <h4>成果与验收</h4>
    {onBackToTask && <button className="button" type="button" onClick={onBackToTask}>返回任务进展</button>}
  </div>
  {(submissionPhase || submissionMessage) && <p role="status">{submissionPhase ? REVIEW_SUBMISSIONS[submissionPhase.kind][submissionPhase.operation] : submissionMessage}</p>}
  {needsResultRead && <div className="review-request-warning">
    <p role="alert">原成果已变化。请重新读取当前成果。重新读取后会清除本页的旧草稿。</p>
    {onReadCurrentResult && <button ref={currentResultButton} className="button" type="button" disabled={busy || readingResult}
      onClick={readCurrentResult}>{readingResult ? "正在读取当前成果…" : "读取当前成果"}</button>}
  </div>}
  {pendingSubmission && !needsResultRead && <div className="button-row">
    <button ref={checkSubmissionButton} className="button" type="button" disabled={busy || Boolean(submissionPhase)} onClick={event => { void submitReview(event, pendingSubmission, true); }}>{REVIEW_SUBMISSIONS[pendingSubmission.kind].check}</button>
    {pendingSubmission.canRetry && <button className="button" type="button" disabled={busy || Boolean(submissionPhase)} onClick={event => { void submitReview(event, pendingSubmission); }}>{REVIEW_SUBMISSIONS[pendingSubmission.kind].retry}</button>}
    <button className="button" type="button" disabled={busy || Boolean(submissionPhase)} onClick={event => {
      submissionOrigin.current = event.currentTarget;
      clearSubmission(pendingSubmission.kind);
      setPendingSubmission(null);
      setSubmissionMessage("已放弃本地草稿。此前提交可能已保存，可重新打开任务查看。");
    }}>停止核对并放弃草稿</button>
  </div>}
  {(decisionPhase || decisionMessage) && <p role="status">{decisionPhase === "saving" ? "正在保存验收决定…" : decisionPhase === "checking" ? "正在核对本次验收回执…" : decisionMessage}</p>}
  {pendingDecision && !needsResultRead && <div className="button-row">
    <button ref={checkDecisionButton} className="button" type="button" disabled={busy || Boolean(decisionPhase)} onClick={event => { void updateDecision(event, pendingDecision, true); }}>核对本次验收决定</button>
    {pendingDecision.canRetry && <button className="button" type="button" disabled={busy || Boolean(decisionPhase)} onClick={event => { void updateDecision(event, pendingDecision); }}>按原决定重试</button>}
  </div>}
  {showCurrentResult && <>
    <style>{resultPreviewLayout}</style>
    <WorkflowResultPreview text={execution.result.summary} label={hasHistory ? '拟验收的当前成果' : '本次成果'} />
  </>}
  {canCreate ? <>
    {<p className="review-request-note">这里只记录验收。执行、授权和归档各有自己的入口。</p>}
    {<form className="review-request-form" onSubmit={event => {
        void submitReview(event);
      }}>
      {<label>处理方式{<select disabled={submissionBlocked} value={risk} aria-describedby={`review-route-${handoff.id}`} onChange={event => setCreateDraft({
            risk: event.target.value
          })}>
          {<option value="ordinary">独立复核（在授权范围内）</option>}
          {<option value="important">由你决定（重要事项）</option>}
          {<option value="irreversible">由你决定（不可逆事项）</option>}
          {<option value="outside_scope">由你决定（超出授权范围）</option>}
        </select>}</label>}
      {<p id={`review-route-${handoff.id}`}>{risk === "ordinary" ? "提交后进入「待独立复核」，复核结果会显示在这里。" : "提交后由你选择接受或驳回。"}</p>}
      {<label>申请说明{<textarea maxLength={1e3} disabled={submissionBlocked} value={rationale} onChange={event => setCreateDraft({
            rationale: event.target.value
          })} placeholder={risk === "ordinary" ? "说明希望复核哪些内容" : "说明需要决定的事项"} />}</label>}
      {<label>已有授权依据{risk === "ordinary" ? "（必填）" : "（可选）"}{<input maxLength={240} disabled={submissionBlocked} value={authorizationRef} onChange={event => setCreateDraft({
            authorizationRef: event.target.value
          })} placeholder="填写已批准的任务或授权记录" />}</label>}
      {<div>
        {<button className="button button-primary" disabled={submissionBlocked || !canSubmit} type="submit">{risk === "ordinary" ? "提交独立复核" : "登记待决定事项"}</button>}
        {(rationale || authorizationRef || risk !== "ordinary") && <button className="button" disabled={submissionBlocked} type="button" onClick={() => { cancelDraft(); setSubmissionMessage(""); }}>取消草稿</button>}
      </div>}
    </form>}
  </> : execution.status === "completed" && !handoffRequests.length && allowNewRequest
    && <p className="review-request-note">当前缺少可用于验收的成果或会话。请先在任务进展中核对执行结果。</p>}
  {hasHistory && <p className="review-request-warning">旧验收请求保留为历史凭证。</p>}
  {handoffRequests.length > 0 && <div className="review-request-list">{handoffRequests.map(request => {
        const stale = isHistorical(request);
        return <article className="review-request-receipt" key={request.id}>
      {<p>
        {<b>{reviewStatusLabel(request.status)}</b>}
        {<span>{reviewRiskLabel(request.risk)}</span>}
        {<small>
          {"提交于 "}
          {formatDate2(request.createdAt)}
        </small>}
      </p>}
      {!stale && request.status === "pending_user" && request.resultSummary
        ? <details className="review-bound-output">
          <summary>查看成果</summary>
          <p className="review-bound-output-body">{request.resultSummary}</p>
        </details>
        : request.resultSummary && <p>绑定结果：{request.resultSummary}</p>}
      {request.rationale && <p>提出理由：{request.rationale}</p>}
      {<p>{request.originalRisk ? "原提交时引用的授权依据" : "授权依据"}：{request.authorizationRef || "未提供；需用户决策"}{request.originalRisk && <small>（历史引用，不代表升级后获得权限批准）</small>}</p>}
      {request.originalRisk && <p>原提交风险：{reviewRiskLabel(request.originalRisk)}{" · 原提出理由："}{request.rationale}{" · 升级原因："}{request.escalationReason}</p>}
      {<details className="review-binding-details">
        {<summary>查看绑定凭证</summary>}
        {<p>任务：{<code>{request.handoffId}</code>}{" · 会话："}{<code>{request.sessionId}</code>}</p>}
        {<p>结果摘要：{<code>{request.resultDigest}</code>}</p>}
      </details>}
      {stale && <p className="review-request-warning">历史状态：{reviewStatusLabel(request.status)}。关联成果已变化；原申请与既有凭证保留，此请求不可操作。</p>}
      {!stale && request.status === "pending_review" && <p className="review-request-note">收到独立复核凭证后，可在这里核对并登记结果。</p>}
      {!stale && request.status === "pending_review" && <IndependentReviewImport request={request} busy={submissionBlocked} preview={preview} blocked={Boolean(draftDirty.escalation)} payloadText={signatureDraft}
        onPayloadTextChange={value => { setSubmissionMessage(""); setSignatureText(value); }}
        onSubmit={(event, input) => submitReview(event, { kind: "sign", request, input })} />}
      {!stale && request.status === "pending_review" && <form className="review-escalation-form" onSubmit={event => {
            event.preventDefault();
            if (submissionBlocked || !escalationReason.trim() || draftDirty.independent) return;
            void submitReview(event, { kind: "escalate", request, input: {
              handoffId: request.handoffId,
              risk: escalationRisk,
              rationale: escalationReason.trim(),
              escalateRequestId: request.id,
              expectedResultDigest: request.resultDigest
            } });
          }}>
        {<p>如复核发现成果涉及重要、不可逆或超出授权范围，可转交用户决定。升级保留原请求及成果绑定，撤销旧签名路径；原授权引用仅作历史记录。</p>}
        {<label>升级风险{<select disabled={submissionBlocked} value={escalationRisk} onChange={event => {
                setEscalationRisk(event.target.value);
                setSubmissionMessage("");
                updateDraftDirty("escalation", Boolean(escalationReason.trim()) || event.target.value !== "important");
              }}>
            {<option value="important">重要：需用户决定</option>}
            {<option value="irreversible">不可逆：需用户决定</option>}
            {<option value="outside_scope">超出明确授权：需用户决定</option>}
          </select>}</label>}
        {<label>升级原因{<textarea maxLength={1e3} disabled={submissionBlocked} value={escalationReason} onChange={event => {
                setEscalationReason(event.target.value);
                setSubmissionMessage("");
                updateDraftDirty("escalation", Boolean(event.target.value.trim()) || escalationRisk !== "important");
              }} placeholder="说明为什么应转由用户决定" />}</label>}
        {<div>
          {<button className="button" disabled={submissionBlocked || !escalationReason.trim() || Boolean(draftDirty.independent)} type="submit">转交用户决定</button>}
          {(escalationReason || escalationRisk !== "important") && <button className="button" disabled={submissionBlocked} type="button" onClick={() => { clearEscalation(); setSubmissionMessage(""); }}>取消升级草稿</button>}
        </div>}
      </form>}
      {!stale && request.status === "pending_user" && <div className="review-decision-form">
        {<p>核对成果并填写理由，再记录验收结果。后续执行和授权仍按各自流程确认。</p>}
        {<label>决定理由{<textarea maxLength={1e3} disabled={decisionBlocked} value={decisionReason} onChange={event => {
                setDecisionReason(event.target.value);
                updateDraftDirty("decision", Boolean(event.target.value.trim()));
              }} placeholder="说明接受或驳回该验收请求的理由" />}</label>}
        {<div>
          {<button className="button button-primary" disabled={decisionBlocked || !decisionReason.trim()} type="button" onClick={event => {
                void updateDecision(event, { request, input: { id: request.id, decision: "accept", reason: decisionReason.trim() } });
              }}>记录验收通过</button>}
          {<button className="button" disabled={decisionBlocked || !decisionReason.trim()} type="button" onClick={event => {
                void updateDecision(event, { request, input: { id: request.id, decision: "reject", reason: decisionReason.trim() } });
              }}>记录验收未通过</button>}
          {decisionReason && <button className="button" disabled={decisionBlocked} type="button" onClick={clearDecisionDraft}>取消决定草稿</button>}
        </div>}
      </div>}
      {["accepted", "rejected"].includes(request.status) && <>
        {<p className="review-request-receipt-note">决定：{request.status === "accepted" ? "接受" : "驳回"}{" · "}{reviewActorLabel(request.decidedBy, preview)}{" · "}{formatDate2(request.decidedAt)}{request.reason ? ` \xB7 ${request.reason}` : ""}</p>}
        {request.decidedBy === "independent" && request.reviewerId && <p>
          {"经 Host 验签的复核者 ID："}
          {<code>{request.reviewerId}</code>}
        </p>}
        {request.decidedBy === "independent" && (request.reviewSignature || request.reviewerKeyFingerprint) && <details className="review-binding-details">
          {<summary>查看签名验真回执</summary>}
          {request.reviewEvidence && <p>复核证据：{request.reviewEvidence}</p>}
          {request.reviewerKeyFingerprint && <p>公钥指纹：{<code>{request.reviewerKeyFingerprint}</code>}</p>}
          {request.reviewSignature && <p>签名：{<code>{request.reviewSignature}</code>}</p>}
        </details>}
      </>}
    </article>;
      })}</div>}
  {preview && <small className="review-preview-note">合成预览：只模拟验收记录，不执行任务或授予权限。</small>}
</section>;
}

export function ExecutionPermissionPanel({ handoff, allowNewPermissions = true, requests = [], busy, formatDate, preflight = null, onSubmit, onChooseRoot, onPreviewApproval, onApprove, onRevoke, onRefreshRequest, onDraftDirtyChange = () => {} }) {
  const canRecord = allowNewPermissions && isUnstartedHandoffExecution(handoff);
  const canApprove = allowNewPermissions && handoff.execution?.status === 'pending' && !handoff.execution.queue;
  const [tools, setTools] = useState([]);
  const [directories, setDirectories] = useState('');
  const [domains, setDomains] = useState('');
  const [sideEffects, setSideEffects] = useState([]);
  const [terminalCommandsText, setTerminalCommandsText] = useState('');
  const [receipt, setReceipt] = useState(null);
  const [failure, setFailure] = useState('');
  const [rootSelection, setRootSelection] = useState(null);
  const [approvalPreview, setApprovalPreview] = useState(null);
  const [approvalConfirmed, setApprovalConfirmed] = useState(false);
  const [approvalExpiresAt, setApprovalExpiresAt] = useState(null);
  const handoffRequests = requests.filter((item) => item.handoffId === handoff.id);
  const [expiryTick, refreshExpiryState] = useState(0);
  useEffect(() => {
    const nextExpiry = [...handoffRequests.map((request) => request.grant?.expiresAt), rootSelection?.expiresAt, approvalExpiresAt]
      .filter((value) => Number.isSafeInteger(value) && value > Date.now()).sort((a, b) => a - b)[0];
    if (!nextExpiry) return undefined;
    const timer = setTimeout(() => refreshExpiryState(Date.now()), nextExpiry - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [handoff.id, requests, rootSelection?.expiresAt, approvalExpiresAt, expiryTick]);
  const updateDraft = (field, value) => {
    const next = { tools, directories, domains, sideEffects, terminalCommandsText, [field]: value };
    if (field === 'tools') setTools(value);
    if (field === 'directories') setDirectories(value);
    if (field === 'domains') setDomains(value);
    if (field === 'sideEffects') setSideEffects(value);
    if (field === 'terminalCommandsText') setTerminalCommandsText(value);
    onDraftDirtyChange(Boolean(next.tools.length || next.directories.trim() || next.domains.trim() || next.sideEffects.length || next.terminalCommandsText.trim()));
    setReceipt(null); setFailure('');
  };
  const toggle = (values, field, value) => {
    let next = values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
    if (field === 'sideEffects' && next.includes('read_only') && next.length > 1) next = value === 'read_only' ? ['read_only'] : next.filter((item) => item !== 'read_only');
    updateDraft(field, next);
  };
  useEffect(() => () => onDraftDirtyChange(false), [handoff.id]);
  const submit = async (event) => {
    event.preventDefault();
    let terminalCommands = [];
    if (tools.includes('terminal')) {
      const lines = terminalCommandsText.split(/\r?\n/u).filter((line) => line.trim());
      try { terminalCommands = lines.map((line) => JSON.parse(line)); }
      catch { setFailure('终端命令格式无效；每行输入一个 JSON argv 数组，原输入已保留。'); return; }
      if (!terminalCommands.length || terminalCommands.some((argv) => !Array.isArray(argv) || !argv.length)) {
        setFailure('选择终端后必须列出非空 JSON argv 命令与项目相对目录；原输入已保留。');
        return;
      }
    }
    let saved;
    try {
      saved = await onSubmit({
        handoffId: handoff.id,
        tools,
        directories: directories.split(/\r?\n/u).filter((item) => item.trim()),
        domains: domains.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean),
        sideEffects,
        terminalCommands,
      });
    } catch {
      setFailure('权限范围未保存；请检查终端命令、目录、域名与副作用意向，输入已保留。');
      return;
    }
    if (!saved) { setFailure('记录未保存；输入仍保留，可核对后重试。'); return; }
    setFailure(''); setReceipt(saved); setTools([]); setDirectories(''); setDomains(''); setSideEffects([]); setTerminalCommandsText(''); onDraftDirtyChange(false);
  };
  const cancelDraft = () => { setTools([]); setDirectories(''); setDomains(''); setSideEffects([]); setTerminalCommandsText(''); setReceipt(null); setFailure(''); onDraftDirtyChange(false); };
  const decisionLabel = (status) => ({ allowed: '允许（预检通过）', needs_confirmation: '需确认 / 核验', refused: '拒绝启动' })[status] ?? '状态未知';
  if (!canRecord && !handoffRequests.length) return null;
  return <details id={`task-diagnostic-permissions-${handoff.id}`} className="execution-permission-panel">
    <summary>{handoffRequests.length ? `权限范围记录（${handoffRequests.length}）` : '记录本任务权限范围'}</summary>
    <p className="execution-permission-note">目标固定为本条交办。范围记录不代表批准或授予权限；启动时Host会再次核对授权与范围。本说明是预检结论，不代表任务或命令已经执行成功。</p>
    {handoffRequests.map((request) => !Array.isArray(request.tools) ? <article className="execution-permission-record" key={request.id}>
      <p>权限范围尚未读取。</p>
      {onRefreshRequest && <button className="button" type="button" disabled={busy}
        onClick={() => { void onRefreshRequest({ handoffId: handoff.id, permissionRequestId: request.id }); }}>重新读取权限状态</button>}
    </article> : <article className="execution-permission-record" key={request.id}>
      {(() => {
        const decision = explainExecutionPermissionDecision(request, preflight);
        return <section className="execution-permission-decision" aria-label="本次权限判定说明">
          <b>本次判定：{decisionLabel(decision.status)}</b>
          <p>{decision.reason}</p>
          <small>匹配范围：{decision.scopeMatch === 'matched' ? '与本次Host预检一致' : decision.scopeMatch === 'mismatch' ? '不匹配' : '未知'} · Owner授权引用：{decision.authorizationRef ?? '未知'} · 到期：{decision.expiresAt === null ? '未知' : formatDate(new Date(decision.expiresAt).toISOString())} · OS隔离：{decision.isolation === 'verified' ? '已核验' : decision.isolation === 'unknown' ? '未知' : decision.isolation}</small>
          {decision.technicalReason && <small>Host预检原因：<code>{decision.technicalReason}</code></small>}
          {preflight?.taskScope?.permissionRequestId && <small>Host预检请求：<code>{preflight.taskScope.permissionRequestId}</code> · 授权引用：{preflight.taskScope.authorizationRef ?? '未知'} · 授权期限：{Number.isSafeInteger(preflight.taskScope.authorizationExpiresAt) ? formatDate(new Date(preflight.taskScope.authorizationExpiresAt).toISOString()) : '未知'}{preflight.taskScope.scopeSignature && <> · 范围签名 <code>{preflight.taskScope.scopeSignature}</code></>}</small>}
        </section>;
      })()}
      <b>{!request.grant ? '已记录 · 未验证 / 未授权' : request.grant.status === 'active' && (request.grant.expired || Number.isSafeInteger(request.grant.expiresAt) && request.grant.expiresAt <= Date.now()) ? 'Owner已批准 · 已过期' : explainExecutionPermissionDecision(request, preflight).status === 'allowed' ? 'Owner已批准 · 本次预检通过' : request.grant.status === 'active' ? 'Owner已批准 · 当前范围或隔离仍需核验' : request.grant.status === 'revoked' ? 'Owner授权已撤回' : request.grant.status === 'consumed' ? '一次性Owner授权已消耗' : `授权状态：${request.grant.status ?? '未知'}`}</b><small>记录于 {formatDate(request.createdAt)}</small>
      <p><b>固定目标：</b>{request.handoffGoal}</p>
      <p><b>工具：</b>{request.tools.map(permissionToolLabel).join('、')}</p>
      <p><b>目录范围：</b>{request.directories.length ? request.directories.map((item) => <code key={item}>{item}</code>) : '未列出'}</p>
      <p><b>域名范围：</b>{request.domains.length ? request.domains.map((item) => <code key={item}>{item}</code>) : '未列出'}</p>
      <p><b>终端命令（仅记录）：</b>{request.terminalCommands?.length ? request.terminalCommands.map((argv, index) => <code key={index}>{JSON.stringify(argv)}</code>) : request.tools.includes('terminal') ? '旧记录未列具体命令，重新记录后才能审阅。' : '未列出'}</p>
      <p><b>允许的副作用意向：</b>{request.sideEffects.map(permissionSideEffectLabel).join('、')}</p>
      {request.grant && <p><b>Host授权：</b>{request.grant.status === 'active' && request.grant.expired ? '已过期' : request.grant.status} · 到期 {formatDate(new Date(request.grant.expiresAt).toISOString())} · 本次启动上限 1 次</p>}
      {request.grant?.status === 'revoked' && request.grant.requestId && <p role="note">授权已撤回，原执行请求 <code>{request.grant.requestId}</code> 的结果请在任务详情核对。</p>}
      {onRefreshRequest && <button className="button" type="button" disabled={busy}
        onClick={() => { void onRefreshRequest({ handoffId: handoff.id, permissionRequestId: request.id }); }}>重新读取权限状态</button>}
      {['active', 'consumed'].includes(request.grant?.status) && <button className="button" type="button" disabled={busy} onClick={() => { void onRevoke({ handoffId: handoff.id, permissionRequestId: request.id, grantId: request.grant.grantId, confirmed: true }); }}>{request.grant.status === 'consumed' ? '撤回并取消OS任务' : '撤回OS权限'}</button>}
      {!request.grant || request.grant.status === 'revoked' ? <section className="execution-permission-form">
        <p><b>Owner显式审批：</b>此动作只批准本条固定命令一次，不证明OS隔离已就绪，也不是模型费用授权。</p>
        <button className="button" type="button" disabled={busy || !canApprove || !request.tools.includes('terminal') || request.terminalCommands?.length !== 1 || request.domains?.length > 0} onClick={async () => {
          setFailure(''); setApprovalPreview(null); setRootSelection(null); setApprovalConfirmed(false); setApprovalExpiresAt(null);
          try {
            const selected = await onChooseRoot({ handoffId: handoff.id, permissionRequestId: request.id });
            if (!selected?.selectionId) return;
            setRootSelection(selected);
            const preview = await onPreviewApproval({ handoffId: handoff.id, permissionRequestId: request.id, selectionId: selected.selectionId });
            if (!preview?.previewDigest || preview.handoffId !== handoff.id || preview.permissionRequestId !== request.id) throw new Error('approval-preview-unavailable');
            setApprovalPreview(preview);
          } catch { setFailure('Host目录选择或审批预览失败；权限未授予。'); }
        }}>选择项目根并预览</button>
        {approvalPreview?.handoffId === handoff.id && approvalPreview.permissionRequestId === request.id && rootSelection && <div className="execution-permission-record" aria-label="本次授权预览">
          <p><b>本次执行对象：</b>{approvalPreview.handoffGoal ?? request.handoffGoal}{handoff.snapshot?.agent?.name && ` · 任务负责人 ${handoff.snapshot.agent.name}`}</p>
          <p><b>Host选择的项目根：</b><code>{approvalPreview.projectRoot}</code></p>
          <p><b>将执行的固定命令：</b><code>{JSON.stringify(approvalPreview.command.argv)}</code></p>
          <p><b>可访问目录：</b>{approvalPreview.directories.map((item) => <code key={item}>{item}</code>)}</p>
          <p><b>申请的影响：</b>{(approvalPreview.scope?.sideEffects ?? request.sideEffects).map(permissionSideEffectLabel).join('、')} · 域名 {(approvalPreview.scope?.domains ?? request.domains).join('、') || '无'}</p>
          <p>{approvalExpiresAt === null ? '批准后有效 15 分钟，最多启动一次。'
            : `本次批准期限至 ${formatDate(new Date(approvalExpiresAt).toISOString())}，最多启动一次。`}实际启动前由 Host 再核对本次范围和隔离状态。</p>
          <details><summary>核对可执行文件与计划指纹</summary>
            <p><b>执行文件 SHA-256：</b><code>{approvalPreview.command.executableSha256}</code></p>
            {approvalPreview.command.script && <p><b>固定脚本：</b><code>{approvalPreview.command.script}</code> · <code>{approvalPreview.command.scriptSha256}</code></p>}
            {approvalPreview.command.inlineCodeSha256 && <p><b>内联代码 SHA-256：</b><code>{approvalPreview.command.inlineCodeSha256}</code></p>}
            <p><b>计划指纹：</b><code>{approvalPreview.planDigest}</code></p>
          </details>
          {rootSelection.expiresAt <= Date.now() && <p role="status">目录选择已到期。重新读取可核对已保存的批准，新批准须重新预览。</p>}
          <label><input type="checkbox" disabled={busy} checked={approvalConfirmed} onChange={(event) => setApprovalConfirmed(event.target.checked)} />我确认以上任务、命令、目录和影响</label>
          <button className="button button-primary" type="button" disabled={busy || !canApprove || !approvalConfirmed || rootSelection.expiresAt <= Date.now() || approvalExpiresAt !== null && approvalExpiresAt <= Date.now()} onClick={async () => {
            const expiresAt = approvalExpiresAt ?? Date.now() + 15 * 60 * 1000;
            setApprovalExpiresAt(expiresAt);
            const grant = await onApprove({ handoffId: handoff.id, permissionRequestId: request.id, selectionId: rootSelection.selectionId,
              expectedPreviewDigest: approvalPreview.previewDigest, expiresAt, confirmed: true }, approvalPreview);
            if (grant) { setApprovalPreview(null); setRootSelection(null); setApprovalConfirmed(false); setApprovalExpiresAt(null); }
          }}>批准这条OS命令</button>
        </div>}
      </section> : null}
    </article>)}
    {canRecord && <form className="execution-permission-form" onSubmit={(event) => { void submit(event); }}>
      <p><b>目标：</b>{handoff.goal}</p>
      <fieldset><legend>本次工具</legend>{EXECUTION_PERMISSION_TOOLS.map((tool) => <label key={tool}><input type="checkbox" disabled={busy} checked={tools.includes(tool)} onChange={() => toggle(tools, 'tools', tool)} />{permissionToolLabel(tool)}</label>)}</fieldset>
      {tools.includes('terminal') && <><label>终端命令（每行一个 JSON argv 数组，仅记录，不会执行）<textarea className='terminal-command-input' maxLength={12000} rows={3} disabled={busy} value={terminalCommandsText} onChange={(event) => updateDraft('terminalCommandsText', event.target.value)} /></label><small>示例：<code>{JSON.stringify(['git', 'status', '--short'])}</code>。不要填写凭据或秘密；此处只记录文字，不会执行。</small></>}
      <label>项目相对目录（每行一项，不检查或探测本机路径）<textarea maxLength={2200} rows={2} disabled={busy} value={directories} onChange={(event) => updateDraft('directories', event.target.value)} placeholder="例如：reports/季度 汇总" /></label>
      <label>域名（每行一个，不请求网络）<textarea maxLength={3050} rows={2} disabled={busy} value={domains} onChange={(event) => updateDraft('domains', event.target.value)} placeholder="例如：docs.example.org" /></label>
      <fieldset><legend>副作用意向（只读与其他选项互斥）</legend>{EXECUTION_PERMISSION_SIDE_EFFECTS.map((effect) => <label key={effect}><input type="checkbox" disabled={busy} checked={sideEffects.includes(effect)} onChange={() => toggle(sideEffects, 'sideEffects', effect)} />{permissionSideEffectLabel(effect)}</label>)}</fieldset>
      <button className="button button-primary" disabled={busy || !tools.length || !sideEffects.length || !(directories.trim() || domains.trim())} type="submit">保存权限范围记录</button>
      {Boolean(tools.length || directories || domains || sideEffects.length || terminalCommandsText) && <button className="button" disabled={busy} type="button" onClick={cancelDraft}>取消范围草稿</button>}
    </form>}
    {failure && <p className="execution-permission-error" role="status">{failure}</p>}
    {receipt && <p className="execution-permission-receipt" role="status">持久化回执已收到：范围已记录，未验证隔离、未授权、未启动。任务等待隔离验证。</p>}
  </details>;
}

export function OsActionProposalPanel({ adapter, handoff, proposals = [], handoffs = [], executionPermissionRequests = [], busy, onViewHandoff, onStart, onRevoke }) {
  const sourceProposals = proposals.filter((item) => item.sourceHandoffId === handoff.id);
  const childProposal = proposals.find((item) => item.childHandoffId === handoff.id);
  const { requestId, sessionId, osRunnerBound } = handoff.execution ?? {};
  const legacyBoundOsTask = !childProposal && osRunnerBound === true && executionPermissionRequests.some((item) => item.handoffId === handoff.id
    && item.grant?.runnerId === 'mxc-os-runner-v1');
  if (!sourceProposals.length && !childProposal && !legacyBoundOsTask) return null;
  const terminal = ['completed','failed','interrupted'].includes(childProposal?.childExecutionStatus ?? handoff.execution?.status);
  return <section id={`task-diagnostic-os-action-${handoff.id}`} className="execution-isolation-note">
    {sourceProposals.length > 0 && <>
      <p><b>Agent 本机动作提案：</b>{handoff.execution?.status === 'completed'
        ? `文本分析已完成；另有 ${sourceProposals.length} 项待Owner确认或处理的本机动作。`
        : `文本分析尚未完成；已记录 ${sourceProposals.length} 项未授权动作提案。`}</p>
      {sourceProposals.map((proposal) => {
        const child = handoffs.find((item) => item.id === proposal.childHandoffId);
        return <div key={proposal.proposalId}><p>{proposal.intent} · {proposal.status}</p>
          {child && <button className="button" disabled={busy} type="button" onClick={() => onViewHandoff?.(child)}>
            查看具体命令与权限范围
          </button>}
        </div>;
      })}
    </>}
    {childProposal && <>
      <p><b>本机动作回执：</b>{childProposal.status} · 提案 {childProposal.proposalId}</p>
      {childProposal.status === 'approved' && childProposal.childExecutionStatus === 'pending'
        && <button className="button button-primary" disabled={busy} type="button" onClick={() => onStart?.(handoff.id)}>
          启动已批准的本机动作
        </button>}
      {childProposal.status === 'proposed' && <button className="button" disabled={busy} type="button"
        onClick={() => onRevoke?.(childProposal.proposalId)}>撤回未批准提案</button>}
    </>}
    {legacyBoundOsTask && <p><b>Owner 本机任务回执：</b>{handoff.execution.status} · OS runner</p>}
    {(childProposal || legacyBoundOsTask) && terminal && osRunnerBound === true && requestId && sessionId
      && <OsExecutionReceiptReader key={JSON.stringify([handoff.id, requestId, sessionId])}
        adapter={adapter} handoffId={handoff.id} requestId={requestId} sessionId={sessionId} busy={busy} />}
  </section>;
}

function OsExecutionReceiptReader({ adapter, handoffId, requestId, sessionId, busy }) {
  const [receipt, setReceipt] = useState(null);
  const [state, setState] = useState('idle');
  const readReceipt = async () => {
    setReceipt(null);
    setState('loading');
    try {
      const value = await adapter.getOsExecutionLocalReceipt(handoffId);
      if (value?.handoffId === handoffId && value.requestId === requestId && value.sessionId === sessionId
        && typeof value.stdout === 'string' && typeof value.stderr === 'string') {
        setReceipt(value);
        setState('loaded');
        return;
      }
    } catch { /* The local receipt remains unavailable if the read fails. */ }
    setState('unavailable');
  };
  return <>
    <button className="button" disabled={busy || state === 'loading'} type="button" onClick={readReceipt}>
      {state === 'loaded' ? '重新读取本地回执' : '读取仅本地可见的命令回执'}
    </button>
    {state === 'unavailable' && <p>本地回执尚不可用；执行结果未知时不会自动重发。</p>}
    {receipt && <div><p>状态：{receipt.status} · 退出码：{receipt.exitCode ?? '未知'} · 回执 {receipt.receiptId}</p>
      {receipt.stdout && <><b>stdout</b><pre>{receipt.stdout}</pre></>}
      {receipt.stderr && <><b>stderr / 本地诊断</b><pre>{receipt.stderr}</pre></>}
    </div>}
  </>;
}

function permissionToolLabel(value) {
  return ({ browser: '浏览器', terminal: '终端', project_files: '项目文件', public_network: '公开网络', other: '其他' })[value] ?? value;
}

function permissionSideEffectLabel(value) {
  return ({ read_only: '只读（不写入、不外发）', write_project_files: '写入项目文件', contact_external_service: '联系外部服务', publish_or_send: '发布或发送内容', purchase_or_payment: '购买或付款' })[value] ?? value;
}

function IndependentReviewImport({ request, busy, preview, blocked = false, onSubmit, payloadText, onPayloadTextChange }) {
  const [importError, setImportError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const binding = {
    id: request.id,
    handoffId: request.handoffId,
    sessionId: request.sessionId,
    resultDigest: request.resultDigest,
    authorizationRef: request.authorizationRef,
  };
  const copyBinding = async () => {
    try {
      if (!globalThis.navigator?.clipboard?.writeText) throw new Error('clipboard-unavailable');
      await globalThis.navigator.clipboard.writeText(JSON.stringify(binding, null, 2));
      setCopyStatus('绑定字段已复制');
    } catch {
      setCopyStatus('自动复制不可用；可选择上方字段手动复制');
    }
  };
  const cancel = () => {
    onPayloadTextChange(''); setImportError(''); setCopyStatus('');
  };
  const submit = (event) => {
    event.preventDefault();
    if (busy || blocked) return;
    setImportError('');
    let parsed;
    try { parsed = JSON.parse(payloadText); }
    catch { setImportError('凭证必须是有效 JSON；输入已保留。'); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.id !== request.id) {
      setImportError('凭证 ID 与当前申请不匹配；输入已保留。'); return;
    }
    if (typeof parsed.reviewerId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(parsed.reviewerId)
      || !['accept', 'reject'].includes(parsed.decision)
      || typeof parsed.evidence !== 'string' || !parsed.evidence.trim() || parsed.evidence.length > 1000
      || typeof parsed.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(parsed.signature)) {
      setImportError('凭证字段不完整或格式错误；需 reviewerId、decision、evidence 和 Ed25519 签名；输入已保留。'); return;
    }
    void onSubmit(event, {
      id: request.id,
      reviewerId: parsed.reviewerId,
      decision: parsed.decision,
      evidence: parsed.evidence.trim(),
      signature: parsed.signature,
    });
  };
  return <div className="independent-review-import">
    <details className="review-binding-details"><summary>查看并复制独立复核绑定字段</summary><pre>{JSON.stringify(binding, null, 2)}</pre><button className="button" disabled={busy} type="button" onClick={() => { void copyBinding(); }}>复制绑定字段</button>{copyStatus && <small role="status">{copyStatus}</small>}</details>
    <form onSubmit={(event) => { void submit(event); }}>
      <label>粘贴独立签名复核凭证 JSON<textarea maxLength={5000} disabled={busy} value={payloadText} onChange={(event) => { onPayloadTextChange(event.target.value); setImportError(''); }} placeholder={'{"id":"…","reviewerId":"…","decision":"accept","evidence":"…","signature":"…"}'} /></label>
      <p>只读取 id、reviewerId、decision、evidence、signature；不会导入公钥或私钥。Host 验签失败时会保留原输入。</p>
      {importError && <p className="review-import-error" role="alert">{importError}</p>}
      {preview && <p className="review-preview-note">合成预览不会验签或登记独立通过，真实验签由 Host 完成。</p>}
      <div><button className="button button-primary" disabled={busy || blocked || !payloadText.trim()} type="submit">提交并由 Host 验签</button>{payloadText && <button className="button" disabled={busy} type="button" onClick={cancel}>取消凭证草稿</button>}</div>
    </form>
  </div>;
}

function reviewTaskContext(handoff, card) {
  return [card?.title ?? handoff?.snapshot?.card?.title ?? '关联任务不可用',
    card?.projectName || handoff?.snapshot?.card?.projectName,
    handoff && `任务编号末尾 ${handoff.id.slice(-8)}`].filter(Boolean).join(' · ');
}

function ReviewQueues({ reviewRequests, handoffs, cards, displayGoals, busy, onViewHandoff, readFeedback }) {
  const pendingUser = reviewRequests.filter((item) => item.status === 'pending_user' && item.resultBinding !== 'stale');
  const pendingReview = reviewRequests.filter((item) => item.status === 'pending_review' && item.resultBinding !== 'stale');
  const staleRequests = reviewRequests.filter((item) => item.resultBinding === 'stale');
  const cardById = new Map(cards.map((card) => [card.id, card]));
  const handoffById = new Map(handoffs.map((item) => [item.id, item]));
  const renderRows = (items) => items.map((request) => {
    const handoff = handoffById.get(request.handoffId);
    const card = cardById.get(handoff?.cardId);
    const goal = taskGoalPreview(taskGoalText(handoff, displayGoals) || '验收请求');
    const context = reviewTaskContext(handoff, card);
    return <article className="review-queue-row" key={request.id}>
      <div><b>{goal}</b><small>{context}</small>
        <small>{reviewRiskLabel(request.risk)} · {reviewStatusLabel(request.status)}</small>
        {request.resultSummary && <TaskResultPreview summary={request.resultSummary} />}
        <small>理由：{request.escalationReason || request.rationale || '未提供'} · 授权依据：{request.authorizationRef || '未提供'}{request.originalRisk && '（历史引用）'}</small>
      </div>
      {handoff && card ? <button className="button" disabled={busy} type="button" aria-label={`查看复核记录：${goal} · ${context}`}
        onClick={(event) => onViewHandoff(handoff, { openTaskSection: 'review', trigger: event.currentTarget, ceoReadLocation: { reviewId: request.id } })}>查看复核记录</button>
        : <small>关联任务或卡片不可用。</small>}
      {readFeedback?.reviewId === request.id && readFeedback.content}
    </article>;
  });
  return <section className="daily-review-queues"><h4>验收队列 <small>{pendingUser.length} 条待用户决策 · {pendingReview.length} 条待独立复核</small></h4><p>队列不随日报日期切换；任务待跟进与失败诊断分别显示。</p>
    <section><h5>待用户决策</h5>{pendingUser.length ? renderRows(pendingUser) : <p className="empty">当前没有待用户决策的验收请求。</p>}</section>
    <section><h5>待独立复核</h5>{pendingReview.length ? renderRows(pendingReview) : <p className="empty">当前没有待独立复核的验收请求。</p>}</section>
    {staleRequests.length > 0 && <section><h5>历史验收记录 <small>{staleRequests.length} 条</small></h5>{renderRows(staleRequests)}</section>}
  </section>;
}

function reviewRiskLabel(risk) {
  return ({ ordinary: '普通授权内', important: '重要', irreversible: '不可逆', outside_scope: '超出明确授权' })[risk] ?? '风险类型未知';
}

function reviewStatusLabel(status) {
  return ({ pending_review: '待独立复核', pending_user: '待用户决策', accepted: '已记录接受', rejected: '已记录驳回' })[status] ?? '验收状态未知';
}

function reviewActorLabel(actor, preview = false) {
  if (actor === 'independent') return '已验签独立复核';
  if (actor?.kind === 'owner' || actor === 'owner') return preview ? '合成用户决定' : 'Host记录的Owner决定';
  return '决定者身份未提供';
}

const EMPTY_TODO_RECORDS = [];

function groupPendingDeliveries(deliveries) {
  const byTask = new Map();
  for (const delivery of deliveries) {
    if (!byTask.has(delivery.handoffId)) byTask.set(delivery.handoffId, []);
    byTask.get(delivery.handoffId).push(delivery);
  }
  return byTask;
}

function TodoUnreadableResult({ tasks, cards, displayGoals, unreadableCount, onRefresh, refreshBlocked, onRestoreFocus }) {
  const [refreshState, setRefreshState] = useState(null);
  const description = tasks.length === 1 ? '此任务记录暂时无法读取'
    : tasks.length > 1 ? `${tasks.length} 条匹配的任务暂不可读` : '暂无可查看的交办记录';
  return <div className="todo-unreadable-result">
    <p role="status"><b>{description}</b></p>
    {tasks.length ? <ul>{tasks.map(task => {
      const card = task.cardId && cards.find(card => card.id === task.cardId);
      return <li key={task.handoffId}>
        <strong>{taskGoalPreview(displayGoals?.get(task.handoffId) ?? task.goal ?? '') || '未记录任务目标'}</strong>
        <p>{card && `${card.title} · `}编号 <code>{task.handoffId}</code></p>
      </li>;
    })}</ul> : <p>{unreadableCount} 条交办暂不可读。</p>}
    {refreshState === 'failed' && <p role="alert">重新读取失败，可以重试。</p>}
    {onRefresh && <button className="button" type="button" aria-disabled={refreshBlocked || refreshState === 'reading' || undefined}
      onClick={async event => {
        if (refreshBlocked || refreshState === 'reading') return;
        const control = event.currentTarget;
        const hadFocus = document.activeElement === control;
        setRefreshState('reading');
        const ok = await onRefresh();
        setRefreshState(ok ? null : 'failed');
        if (ok && hadFocus) requestAnimationFrame(() => {
          if (!control.isConnected && document.activeElement === document.body) onRestoreFocus();
        });
      }}>{refreshState === 'reading' ? '正在重新读取…' : '重新读取任务记录'}</button>}
  </div>;
}

const acceptedDeliveryKey = (handoffId) => `accepted-delivery:${handoffId}`;

function AcceptedDeliveryHistory({ receipts, handoffById, cardById, displayGoals, busy, open, onViewHandoff, readFeedback, formatDate }) {
  const [limit, setLimit] = useState(RECENT_TODO_LIMIT);
  const list = useRef(null);
  const nextFocusIndex = useRef(null);
  useEffect(() => {
    if (nextFocusIndex.current === null) return;
    list.current?.querySelectorAll('[data-accepted-delivery]')[nextFocusIndex.current]?.focus();
    nextFocusIndex.current = null;
  }, [limit]);

  return <section className="daily-review-queues acceptance-history" aria-label="交付验收记录">
    <details className="todo-priority" open={open}>
      <summary><b>已验收交付</b> <small>{receipts.length} 项</small></summary>
      <div className="todo-priority-items" ref={list}>
        {receipts.slice(0, limit).map(({ handoffId, acceptedAt, acceptedSteps, totalSteps }) => {
          const handoff = handoffById.get(handoffId);
          const card = cardById.get(handoff.cardId);
          const goal = taskGoalPreview(taskGoalText(handoff, displayGoals));
          const context = reviewTaskContext(handoff, card);
          const readKey = acceptedDeliveryKey(handoffId);
          const label = card ? '查看验收回执' : '查看验收摘要';
          return <article className="review-queue-row" key={handoffId}>
            <div><b>{goal}</b><small>{context}</small>
              <small>已验收 {acceptedSteps} / {totalSteps} 项 · <time dateTime={acceptedAt}>{formatDate(acceptedAt)}</time></small></div>
            <button type="button" className="button" disabled={busy} data-accepted-delivery
              aria-label={`${label}：${goal} · ${context}`} onClick={event => onViewHandoff(handoff, {
                openTaskSection: 'workflow', ...(card && { deliveryAcceptance: { latestReceipt: true } }),
                expectedCardId: handoff.cardId, trigger: event.currentTarget, todoReviewReadKey: readKey,
              })}>{label}</button>
            {readFeedback?.key === readKey && readFeedback.content}
          </article>;
        })}
      </div>
      {receipts.length > limit && <button className="text-link" type="button" disabled={busy} onClick={() => {
        nextFocusIndex.current = limit;
        setLimit(limit + RECENT_TODO_LIMIT);
      }}>显示更早的验收记录（剩余 {receipts.length - limit} 项）</button>}
    </details>
  </section>;
}

export function TodoPage({ resultsRef, activeTaskId, handoffs, unreadableHandoffs = EMPTY_TODO_RECORDS, cards, displayGoals, canArrangeSavedAssignment, attributionHistory, savedGoalAttribution, reviewRequests = EMPTY_TODO_RECORDS, workflowDecisions = EMPTY_TODO_RECORDS, pendingDeliveryAcceptances = EMPTY_TODO_RECORDS, completedWorkflowIds, completedDeliveryByTask, activeWorkflowByTask, ceoTargetsByHandoff, workflowTaskRelations = EMPTY_TODO_RECORDS, workflowActionChildren, pendingCount, osActionProposals = EMPTY_TODO_RECORDS, executionPermissionRequests = EMPTY_TODO_RECORDS, nativeTextAuthorizations = EMPTY_TODO_RECORDS, goalWorkflowDecisionCapability = false, busy, onViewHandoff, reviewReadFeedback, taskReadFeedback, executionStatus, formatDate, children, primaryComposer, pendingGoals, focusedGoal, composerOpen = false, composerHasDraft = false, composerTriggerRef, previewArchiveSummary, previewArchiveSummaryCapability, onRunArchiveSummary, onRefreshArchiveSummary, modelTrialDisclosure, modelTrialProps, longTermContractProps, onCompose, searchState, showingAcceptance = false, onSearchStateChange, resultSummaryRevision, readResultSummaries, onRefreshWorkspace, refreshBlocked = false, executionQueueWait }) {
  const [localSearchState, setLocalSearchState] = useState({ filter: 'followUp', query: '' });
  const { filter, query } = showingAcceptance ? { filter: 'followUp', query: '' } : searchState ?? localSearchState;
  const hasReadableTasks = handoffs.length > 0;
  const taskList = useMemo(() => savedGoalAttribution?.size ? handoffs.filter(task => !savedGoalAttribution.has(task.id)) : handoffs,
    [handoffs, savedGoalAttribution]);
  const hasUnreadableTasks = unreadableHandoffs.length > 0;
  const updateSearch = onSearchStateChange ?? setLocalSearchState;
  const setFilter = (next) => updateSearch((old) => ({ ...old, filter: next }));
  const searchControl = useRef(null);
  const restoreFocusAfterSearchClear = useRef(false);
  const setQuery = (next) => {
    restoreFocusAfterSearchClear.current = !next && Boolean(query);
    updateSearch((old) => ({ ...old, query: next }));
  };
  useLayoutEffect(() => {
    if (query || !restoreFocusAfterSearchClear.current) return;
    restoreFocusAfterSearchClear.current = false;
    const composer = composerTriggerRef?.current;
    if (composer && !searchControl.current && composer.ownerDocument.activeElement === composer.ownerDocument.body) composer.focus();
  }, [query, composerTriggerRef]);
  const { allGroups, followUpIds, pendingUserDecisions, pendingGoalWorkflowDecisions, decisionCount, handoffById,
    activeCount, failedCount, queuedCount, activityById, waitingCount } = useMemo(() => {
    const pendingUserDecisions = pendingUserDecisionRequests(reviewRequests);
    const pendingGoalWorkflowDecisions = pendingWorkflowDecisions(workflowDecisions);
    const decisionCount = pendingUserDecisions.length + pendingGoalWorkflowDecisions.length + pendingDeliveryAcceptances.length;
    const handoffById = new Map(handoffs.map((handoff) => [handoff.id, handoff]));
    const decisionByTask = new Map();
    for (const decision of pendingGoalWorkflowDecisions) {
      for (const id of [decision.rootHandoffId, decision.handoffId].filter(Boolean)) {
        const handoff = handoffById.get(id);
        if (!handoff || !workflowDecisionAppliesToTask(decision, handoff)) continue;
        const prior = decisionByTask.get(id);
        if (!prior || (decision.updatedAt ?? '') > (prior.updatedAt ?? '')) decisionByTask.set(id, decision);
      }
    }
    const reviewByTask = new Map();
    for (const request of reviewRequests) {
      if (request.resultBinding !== 'stale' && !reviewByTask.has(request.handoffId)) reviewByTask.set(request.handoffId, request);
    }
    for (const request of pendingUserDecisions) reviewByTask.set(request.handoffId, request);
    const proposalByTask = new Map(osActionProposals.map(proposal => [proposal.childHandoffId, proposal]));
    const authorizationByTask = new Map(nativeTextAuthorizations.map(authorization => [authorization.handoffId, authorization]));
    const permissionByTask = new Map();
    for (const request of executionPermissionRequests) {
      if (request.status !== 'recorded_unverified' || request.grant) continue;
      const prior = permissionByTask.get(request.handoffId);
      if (!prior || (request.createdAt ?? '') > (prior.createdAt ?? '')) permissionByTask.set(request.handoffId, request);
    }
    const deliveryByTask = groupPendingDeliveries(pendingDeliveryAcceptances);
    const currentHandoffs = attributionHistory?.size ? taskList.filter(task => !attributionHistory.has(task.id)) : taskList;
    const allGroups = tasksForGroups(currentHandoffs, TASK_GROUPS, completedWorkflowIds, deliveryByTask, activeWorkflowByTask, reviewByTask);
    if (attributionHistory?.size) allGroups.push({ id: 'attribution-history', label: '归属判断记录', statuses: [],
      items: handoffs.filter(task => attributionHistory.has(task.id)) });
    const followUpIds = todoFollowUpIds(currentHandoffs, completedWorkflowIds, deliveryByTask, activeWorkflowByTask, workflowActionChildren);
    const activeCount = allGroups.find((group) => group.id === 'active')?.items.length ?? 0;
    const failedCount = allGroups.find((group) => group.id === 'failed')?.items.length ?? 0;
    const queuedCount = allGroups.find((group) => group.id === 'queued')?.items.length ?? 0;
    const activityById = new Map(handoffs.map(item => [item.id, describeTodoActivity(item, {
      decision: decisionByTask.get(item.id), review: reviewByTask.get(item.id), proposal: proposalByTask.get(item.id),
      permission: permissionByTask.get(item.id), authorization: authorizationByTask.get(item.id), deliveries: deliveryByTask.get(item.id), completedWorkflowIds,
      completedDelivery: completedDeliveryByTask?.get(item.id), activeStep: activeWorkflowByTask?.get(item.id), executionQueueWait,
      arrangeSavedAssignment: canArrangeSavedAssignment?.(item), attributionHistory: attributionHistory?.has(item.id),
      ceoTarget: ceoTargetsByHandoff?.get(item.id),
    })]));
    const waitingCount = taskList.filter(task => activityById.get(task.id)?.waiting).length;
    return { allGroups, followUpIds, pendingUserDecisions, pendingGoalWorkflowDecisions, decisionCount, handoffById,
      activeCount, failedCount, queuedCount, activityById, waitingCount };
  }, [handoffs, taskList, reviewRequests, workflowDecisions, pendingDeliveryAcceptances, osActionProposals, executionPermissionRequests, nativeTextAuthorizations, completedWorkflowIds, completedDeliveryByTask, activeWorkflowByTask, ceoTargetsByHandoff, workflowActionChildren, executionQueueWait, canArrangeSavedAssignment, attributionHistory]);
  const decisionHeading = pendingGoalWorkflowDecisions.some((decision) => decision.needsBindingReview === true)
    ? '需要你处理' : '需要你决定';
  const cardById = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const acceptedDeliveries = useMemo(() => showingAcceptance && completedDeliveryByTask?.size
    ? [...completedDeliveryByTask.values()].filter(receipt => handoffById.has(receipt.handoffId))
      .sort((first, second) => Date.parse(second.acceptedAt) - Date.parse(first.acceptedAt))
    : EMPTY_TODO_RECORDS, [showingAcceptance, completedDeliveryByTask, handoffById]);
  const showRecentTasks = filter === 'recent';
  const recentTasks = useMemo(() => showRecentTasks ? recentTodoTasks(taskList) : undefined, [taskList, showRecentTasks]);
  const recentCount = Math.min(RECENT_TODO_LIMIT, taskList.length);
  const allTasksControl = useRef(null);
  const modelTrialSummary = useRef(null);
  const quickFilters = [
    { id: 'followUp', label: '执行待跟进', count: followUpIds.size },
    { id: 'failed', label: '失败', count: failedCount },
    { id: 'active', label: '正在执行', count: activeCount },
    { id: 'queued', label: '系统排队', count: queuedCount },
    { id: 'all', label: '全部任务', count: taskList.length },
  ];
  const isQuickFilter = quickFilters.some(({ id }) => id === filter);
  const numberLookup = parseTaskNumberQuery(query);
  const bySuffix = numberLookup?.kind === 'suffix';
  const hasKeyword = !numberLookup && Boolean(query.trim());
  const hasSummaryPreviews = useMemo(() => handoffs.some((task) => task.execution?.result?.summaryTruncated === true), [handoffs]);
  const needsSummaries = !focusedGoal && hasKeyword && hasSummaryPreviews && Boolean(resultSummaryRevision && readResultSummaries);
  const [summaryRead, setSummaryRead] = useState(null);
  const currentSummaryRead = summaryRead?.revision === resultSummaryRevision && summaryRead?.reader === readResultSummaries ? summaryRead : null;
  useEffect(() => {
    if (!needsSummaries || currentSummaryRead) return;
    const controller = new AbortController();
    let active = true;
    const request = { revision: resultSummaryRevision, reader: readResultSummaries };
    readWithDeadline(() => readResultSummaries(resultSummaryRevision), controller).then((result) => {
      if (!active) return;
      if (result?.stale === true) {
        setSummaryRead({ ...request, stale: true });
        return;
      }
      if (result?.revision !== resultSummaryRevision || !Array.isArray(result.summaries)) throw new Error('invalid-overview-result-summaries');
      setSummaryRead({ ...request, summaries: new Map(result.summaries) });
    }).catch(() => { if (active) setSummaryRead({ ...request, failed: true }); });
    return () => { active = false; controller.abort(); };
  }, [currentSummaryRead, needsSummaries, readResultSummaries, resultSummaryRevision]);
  const fullSummaries = currentSummaryRead?.summaries;
  const searchIncomplete = needsSummaries && !fullSummaries;
  const matchesTask = useMemo(() => hasKeyword ? createTodoSearchMatcher(cards, fullSummaries, displayGoals) : null,
    [hasKeyword, cards, handoffs, fullSummaries, displayGoals]);
  const allMatches = useMemo(() => hasKeyword
    ? filterTodoGroups(handoffs, cards, 'all', query, activityById, savedGoalAttribution?.size
      ? [...allGroups, { id: 'saved-goal-attribution', label: '已保存目标的安排记录', statuses: [], items: handoffs.filter(task => savedGoalAttribution.has(task.id)) }]
      : allGroups, undefined, matchesTask)
    : null, [hasKeyword, handoffs, cards, query, activityById, allGroups, matchesTask, savedGoalAttribution]);
  const filterByStatus = allMatches && filter !== 'recent' && filter !== 'waiting';
  const filteredGroups = filterByStatus
    ? filter === 'all' ? allMatches : filterTodoGroups(handoffs, cards, filter, '', activityById, allMatches)
    : filterTodoGroups(numberLookup ? handoffs : taskList, cards, filter, query, activityById, allGroups, recentTasks, matchesTask);
  const matchingGroups = filter === 'followUp' && allMatches
    ? [...filteredGroups, ...allMatches.filter(group => ['attribution-history', 'saved-goal-attribution'].includes(group.id))]
    : filteredGroups;
  const groups = filter === 'followUp' && !query.trim()
    ? matchingGroups.map(group => ({ ...group, items: group.items.filter(task => followUpIds.has(task.id)) })).filter(group => group.items.length)
    : matchingGroups;
  const matchedCount = groups.reduce((count, group) => count + group.items.length, 0);
  const unreadableMatches = numberLookup?.value
    ? unreadableHandoffs.filter(item => matchesTaskNumber(numberLookup, item.handoffId) && !handoffById.has(item.handoffId))
    : EMPTY_TODO_RECORDS;
  const showUnreadableWorkspace = hasUnreadableTasks && !hasReadableTasks && !query.trim() && !composerOpen;
  const allMatchedCount = allMatches?.reduce((count, group) => count + group.items.length, 0) ?? matchedCount;
  const hasMatchesOutsideFilter = allMatchedCount > matchedCount;
  const resultNeedle = numberLookup ? '' : query.trim().toLocaleLowerCase();
  const workflowChildrenByParent = useMemo(() => {
    if (query.trim() || filter === 'recent' || filter === 'waiting') return new Map();
    const taskById = new Map(handoffs.map((task) => [task.id, task]));
    const visibleIds = new Set(groups.flatMap((group) => group.items.map((task) => task.id)));
    const childrenByParent = new Map();
    for (const relation of workflowTaskRelations) {
      if (!relation) continue;
      const showChild = visibleIds.has(relation.handoffId) || (filter === 'followUp' && workflowActionChildren?.has(relation.handoffId));
      if (!['executor', 'reviewer'].includes(relation.role) || !showChild
        || !visibleIds.has(relation.parentHandoffId) || relation.handoffId === relation.parentHandoffId) continue;
      const child = taskById.get(relation.handoffId);
      const parent = taskById.get(relation.parentHandoffId);
      if (!child || !parent || child.cardId !== parent.cardId) continue;
      if (!childrenByParent.has(parent.id)) childrenByParent.set(parent.id, []);
      childrenByParent.get(parent.id).push(child);
    }
    return childrenByParent;
  }, [query, filter, groups, handoffs, workflowTaskRelations, workflowActionChildren]);
  const nestedWorkflowTaskIds = useMemo(() => new Set([...workflowChildrenByParent.values()].flat().map((task) => task.id)), [workflowChildrenByParent]);
  const displayGroups = nestedWorkflowTaskIds.size
    ? groups.map((group) => ({ ...group, totalCount: group.items.length, items: group.items.filter((task) => !nestedWorkflowTaskIds.has(task.id)) })).filter((group) => group.items.length)
    : groups;
  const showAllTasks = () => { setFilter('all'); allTasksControl.current?.focus(); };
  const deliveryReadKey = ({ handoffId, stepId, attempt }) => `delivery:${handoffId}:${stepId}:${attempt}`;
  const reviewFeedbackOnRow = reviewReadFeedback && (
    pendingDeliveryAcceptances.some((delivery) => deliveryReadKey(delivery) === reviewReadFeedback.key)
    || pendingUserDecisions.some((request) => `review:${request.id}` === reviewReadFeedback.key)
    || acceptedDeliveries.some(({ handoffId }) => acceptedDeliveryKey(handoffId) === reviewReadFeedback.key)
  );
  const emptyTaskTitle = numberLookup
    ? bySuffix ? numberLookup.value ? '没有匹配该编号末尾的任务' : '编号末尾格式无效'
      : numberLookup.value ? '此工作台找不到该任务编号' : '任务编号格式无效'
    : hasMatchesOutsideFilter ? '当前筛选没有匹配的任务' : query.trim() ? '没有匹配的任务'
      : filter === 'followUp' ? '没有待跟进的执行任务' : '此状态暂无任务';
  const visibleDecisionCount = showingAcceptance ? pendingUserDecisions.length + pendingDeliveryAcceptances.length : decisionCount;
  if (focusedGoal) return <section className="workspace-page todo-page wb-ui-surface" aria-label="安排当前任务">
    <PageHeading title="安排当前任务" actions={<div className="button-row">
      <button className="button" type="button" disabled={focusedGoal.busy} onClick={focusedGoal.onReturn}>{focusedGoal.returnLabel ?? '返回交办台'}</button>
      {focusedGoal.onViewAll && <button className="text-link" type="button" disabled={focusedGoal.busy} onClick={focusedGoal.onViewAll}>查看全部待办</button>}
    </div>} />
    {pendingGoals}
  </section>;
  return <section className="workspace-page todo-page wb-ui-surface" data-acceptance-page={showingAcceptance || undefined}>
    <PageHeading title={showingAcceptance ? '成果验收' : '任务'} actions={!showingAcceptance && <div className="button-row">
      {typeof pendingCount === 'number' && <small role="status">待我处理 · {pendingCount} 项</small>}
      {onCompose && <button ref={composerTriggerRef} className="button button-primary" type="button" disabled={busy} onClick={onCompose} aria-expanded={primaryComposer ? composerOpen : undefined} aria-controls={primaryComposer ? "todo-primary-composer" : undefined}>{composerOpen ? "回到交办表单" : composerHasDraft ? "继续交办草稿" : "新建交办"}</button>}
    </div>} />
    {!reviewFeedbackOnRow && reviewReadFeedback?.content}
    <section className="daily-review-queues" hidden={visibleDecisionCount === 0 && !showingAcceptance} aria-label={showingAcceptance ? '待验收成果' : decisionHeading}
      ref={showingAcceptance ? resultsRef : undefined} tabIndex={showingAcceptance ? -1 : undefined}>
      {showingAcceptance && visibleDecisionCount === 0 && <div className="workspace-empty is-empty-state" role="status">
        <b>暂无待验收成果</b>
        <span>任务完成后会自动出现在这里。在「任务」跟进执行进度，交付物确认通过即完成验收。</span>
      </div>}
      {visibleDecisionCount > 0 && <details className="todo-priority" key={showingAcceptance ? 'acceptance' : 'decisions'} open>
      <summary><b>{showingAcceptance ? '待你验收' : decisionHeading}</b> <small>{visibleDecisionCount} 项</small></summary>
      <div className="todo-priority-items">
      {pendingDeliveryAcceptances.length > 0 && <section>
        <h4>待用户终验</h4>
        {pendingDeliveryAcceptances.map(({ handoffId, stepId, stepTitle, attempt }) => {
          const handoff = handoffById.get(handoffId);
          const card = handoff && cardById.get(handoff.cardId);
          const goal = handoff ? taskGoalPreview(taskGoalText(handoff, displayGoals)) : '任务尚未读回';
          const context = reviewTaskContext(handoff, card);
          const readKey = deliveryReadKey({ handoffId, stepId, attempt });
          return <article className="review-queue-row" key={`${handoffId}:${stepId}`}>
            <div><b>{goal}</b><small>{context}</small><small>{stepTitle} · 第 {attempt} 轮审核通过，等你确认</small></div>
            {handoff && card ? <button type="button" className="button" disabled={busy}
              aria-label={`查看待终验任务：${goal} · ${context} · ${stepTitle} · 第 ${attempt} 轮`} onClick={(event) => onViewHandoff(handoff, { preserveSameCardDraft: true, deliveryAcceptance: { stepId, attempt }, trigger: event.currentTarget, todoReviewReadKey: readKey })}>查看待终验任务</button>
              : <small>关联任务或卡片不可用。</small>}
            {reviewReadFeedback?.key === readKey && reviewReadFeedback.content}
          </article>;
        })}
      </section>}
      {pendingUserDecisions.length > 0 && <section><h4>待用户决策</h4>{pendingUserDecisions.map((request) => {
        const handoff = handoffById.get(request.handoffId);
        const card = handoff ? cardById.get(handoff.cardId) : null;
        const goal = handoff ? taskGoalPreview(taskGoalText(handoff, displayGoals)) : null;
        const context = reviewTaskContext(handoff, card);
        const readKey = `review:${request.id}`;
        return <article className="review-queue-row" key={request.id}>
          <div><b>{goal || '交付验收需要你决定'}</b>
            <small>{context}</small>
            {request.escalationReason && <small>{taskGoalPreview(request.escalationReason)}</small>}
            <details className="todo-decision-evidence">
              <summary>查看判断依据</summary>
              <div><small>风险：{reviewRiskLabel(request.risk)} · 提交时间：{formatDate(request.escalatedAt ?? request.createdAt)}</small>
                <small>理由：{request.escalationReason || request.rationale || request.reason || '未提供'}</small>
                {handoff && card ? <TaskResultPreview summary={request.resultSummary} />
                  : request.resultSummary && <p>成果摘要：{request.resultSummary}</p>}
              </div>
            </details>
          </div>
          {handoff && card ? <button className="button" disabled={busy} type="button" aria-label={`查看任务并决定：${goal} · ${context}`} onClick={(event) => onViewHandoff(handoff, { openTaskSection: 'review', trigger: event.currentTarget, todoReviewReadKey: readKey })}>查看任务并决定</button>
            : <small>关联任务或卡片不可用，当前无法打开并处理此决定。</small>}
          {reviewReadFeedback?.key === readKey && reviewReadFeedback.content}
        </article>;
      })}</section>}
      {!showingAcceptance && pendingGoalWorkflowDecisions.length > 0 && <section><h4>工作流决策</h4>{pendingGoalWorkflowDecisions.map((decision) => {
        const handoff = rootHandoffForWorkflowDecision(decision, handoffs);
        const card = handoff ? cardById.get(handoff.cardId) : null;
        const { nextAction: action, label } = describeTodoActivity(handoff ?? { id: decision.rootHandoffId }, { decision });
        const target = handoffById.get(action.handoffId);
        const recommended = decision.options?.find((option) => option.id === decision.recommendedOptionId);
        return <article className="review-queue-row" key={decision.decisionId}>
          <div><b>{decision.question}</b>
            <small>{card?.title ?? handoff?.snapshot?.card?.title ?? '关联根任务不可用'} · {handoff ? taskGoalPreview(taskGoalText(handoff, displayGoals)) : '根任务尚未读回'}</small>
            <small>{label}{decision.blockedReason && ` · ${taskGoalPreview(decision.blockedReason)}`}</small>
            {!goalWorkflowDecisionCapability && <small role="note">本次无法直接答复。可打开原任务查看状态。</small>}
            <details className="todo-decision-evidence" key={decision.version}>
              <summary>查看判断依据</summary>
              <div><small>{decision.attempt ? `第 ${decision.attempt} 轮 · ` : ''}决策版本 {decision.version}</small>
                {decision.waitState && <small>{workflowDecisionWaitMessage(decision) ?? '工作流决策当前等待核对。'}</small>}
                {decision.conditionReceipt?.outcome === 'condition-not-satisfied' && <small>外部条件尚未满足 · {formatDate(decision.conditionReceipt.checkedAt)}</small>}
                {decision.controlledWaitSourceValid === true && <small>收尾请求达到本次授权额度后失败。请先核对原任务结果和续作条件。</small>}
                {decision.blockedReason && <small>阻塞问题：{decision.blockedReason}</small>}
                {recommended && decision.needsBindingReview !== true && <small>推荐：{recommended.label} · 影响：{recommended.impact} · {workflowDecisionEffectLabel(recommended.effect)}</small>}
                {decision.resultSummary && <p>当前结果：{decision.resultSummary}</p>}
                {(decision.completedSteps ?? []).length > 0 && <small>已完成：{decision.completedSteps.map((step) => step.title ?? step.stepId).join('、')}</small>}
                {(decision.remainingSteps ?? []).length > 0 && <small>答复后剩余动作：{decision.remainingSteps.map((step) => step.title ?? step.stepId).join('、')}</small>}
                <small>根任务 {decision.rootHandoffId} · 决策 {decision.decisionId} · 来源子任务 {decision.handoffId ?? '—'} · 工作流请求 {decision.taskRequestId ?? '—'} · 执行请求 {decision.requestId ?? '—'} · Session {decision.sessionId ?? '—'}</small>
              </div>
            </details>
          </div>
          <span className="todo-priority-actions">
            {todoActionMatchesTask(action, target) ? <button className="button" disabled={busy} type="button" aria-label={`${action.label}：${taskGoalPreview(taskGoalText(target, displayGoals))}`} onClick={(event) => onViewHandoff(target, { preserveSameCardDraft: true, openTaskSection: action.section, sourceTaskAction: action, trigger: event.currentTarget })}>{action.label}</button>
              : <small>关联任务或来源记录待核对，当前无法打开处理入口。</small>}
            {handoff && target?.id !== handoff.id && <button className="text-link" disabled={busy} type="button" aria-label={`查看主任务：${taskGoalPreview(taskGoalText(handoff, displayGoals))}`}
              onClick={(event) => onViewHandoff(handoff, { preserveSameCardDraft: true, openTaskSection: 'workflow', trigger: event.currentTarget })}>查看主任务</button>}
          </span>
        </article>;
      })}</section>}
      </div>
      </details>}
    </section>
    {acceptedDeliveries.length > 0 && <AcceptedDeliveryHistory receipts={acceptedDeliveries} handoffById={handoffById} cardById={cardById}
      displayGoals={displayGoals} busy={busy} open={visibleDecisionCount === 0} onViewHandoff={onViewHandoff}
      readFeedback={reviewReadFeedback} formatDate={formatDate} />}
    {!showingAcceptance && <>
    {primaryComposer}
    {pendingGoals}
    <section className="todo-task-queue" aria-label="任务跟进">
    {(hasReadableTasks || hasUnreadableTasks || query) && <div className="todo-control-strip">
    {hasReadableTasks &&
    <div className="todo-status-summary" role="group" aria-label="任务状态与常用筛选">
    <nav className="todo-quick-filters" aria-label="常用任务筛选">
      {quickFilters.map((item) => <button key={item.id} ref={item.id === 'all' ? allTasksControl : undefined} className={`todo-quick-filter${filter === item.id ? ' is-current' : ''}`} type="button" aria-label={`${item.label}，${item.count} 条任务`} aria-pressed={filter === item.id} aria-controls="todo-task-results" onClick={() => setFilter(item.id)}>{item.label}<span>{item.count}</span></button>)}
    </nav>
    </div>
    }
    {(hasReadableTasks || hasUnreadableTasks || query) && <div className="todo-toolbar">
      {hasReadableTasks && <label className="todo-filter">其他状态<select value={isQuickFilter ? '' : filter} aria-controls="todo-task-results" onChange={(event) => setFilter(event.target.value)}>
        <option value="" disabled>选择其他状态</option>
        <option value="waiting">等待处理（{waitingCount}）</option>
        <option value="recent">最近交办（{recentCount}）</option>
        {allGroups.filter((group) => !quickFilters.some(({ id }) => id === group.id))
          .map((group) => <option key={group.id} value={group.id}>{group.label}（{group.items.length}）</option>)}
      </select></label>}
      <WorkspaceSearch label="搜索任务" placeholder="任务、编号、卡片、项目、成员或成果" query={query}
        onQueryChange={setQuery} inputRef={searchControl} resultsId="todo-task-results" />
    </div>}
    </div>}
    {(matchedCount > 0 || query.trim() && !unreadableMatches.length) && <div className="todo-task-result-summary">
      <p className="todo-task-result-count" role="status">{numberLookup ? `按${bySuffix ? '编号末尾' : '编号'}查找 · 全部状态 · ` : hasMatchesOutsideFilter ? '当前筛选' : ''}{searchIncomplete ? '已匹配' : '匹配'} {matchedCount} 条任务
        {hasMatchesOutsideFilter && ` · 筛选外还有 ${allMatchedCount - matchedCount} 条`}
        {unreadableMatches.length > 0 && ` · 另有 ${unreadableMatches.length} 条暂不可读`}
        {searchIncomplete && (currentSummaryRead?.stale ? ' · 任务有更新，刷新后继续搜索'
          : currentSummaryRead?.failed ? ' · 完整成果读取失败' : ' · 正在搜索完整成果…')}</p>
      {searchIncomplete && currentSummaryRead?.failed && <button className="button" type="button" onClick={() => {
        searchControl.current?.focus();
        setSummaryRead(null);
      }}>重试成果搜索</button>}
      {searchIncomplete && currentSummaryRead?.stale && <button className="button" type="button" disabled={refreshBlocked || !onRefreshWorkspace} onClick={() => {
        searchControl.current?.focus();
        void onRefreshWorkspace();
      }}>刷新并继续搜索</button>}
      {hasMatchesOutsideFilter && <button className="button" type="button" aria-controls="todo-task-results" onClick={showAllTasks}>查看全部 {allMatchedCount} 条匹配</button>}
    </div>}
    <div id="todo-task-results" ref={resultsRef} className="todo-groups" role="region" aria-label="任务筛选结果" tabIndex={-1}>
      {taskReadFeedback && !displayGroups.some(group => group.id === taskReadFeedback.group) && taskReadFeedback.content}
      {displayGroups.map((group) =>
      <TodoTaskGroup key={JSON.stringify([filter, query.trim().toLocaleLowerCase(), group.id])} group={group} cards={cards} busy={busy}
        readFeedback={taskReadFeedback} displayGoals={displayGoals}
        onView={onViewHandoff} executionStatus={executionStatus} formatDate={formatDate} activityById={activityById} handoffById={handoffById} activeTaskId={activeTaskId} numberKind={numberLookup?.kind} resultNeedle={resultNeedle} fullSummaries={fullSummaries} workflowChildrenByParent={workflowChildrenByParent} />
    )}
      {(unreadableMatches.length > 0 || showUnreadableWorkspace) && <TodoUnreadableResult key={query.trim()}
        tasks={unreadableMatches} cards={cards} displayGoals={displayGoals}
        unreadableCount={unreadableHandoffs.length} onRefresh={onRefreshWorkspace} refreshBlocked={refreshBlocked}
        onRestoreFocus={() => (searchControl.current ?? composerTriggerRef?.current)?.focus()} />}
    </div>
    {!pendingGoals && !hasReadableTasks && !hasUnreadableTasks && !query.trim() && !composerOpen &&
      <p className="workspace-empty"><b>还没有交办记录</b><span>{composerHasDraft ? '点「继续交办草稿」回到已填写的内容。' : `点「新建交办」写下目标。${cards.length ? '可选择已有卡片，也可稍后选择归属。' : '可在交办时新建卡片，也可先保存目标。'}`}</span></p>}
    {!unreadableMatches.length && (hasReadableTasks || query.trim()) && !matchedCount && !searchIncomplete && <div className="workspace-empty"><b>{emptyTaskTitle}</b>
      {numberLookup && <span>{bySuffix ? '请核对列表中显示的编号末尾，也可粘贴完整编号。'
        : !numberLookup.value ? '请粘贴从任务详情复制的完整编号。' : '请检查编号，并确认正在使用原工作台。'}</span>}
      {!query.trim() && hasReadableTasks && filter !== 'all' && <button className="text-link" type="button" onClick={showAllTasks}>查看全部任务</button>}
    </div>}
    </section>
    <details className="todo-tools" onToggle={(event) => {
      if (event.target === event.currentTarget && modelTrialSummary.current?.parentElement.open) {
        modelTrialDisclosure?.onToggle(event.currentTarget.open);
      }
    }}>
      <summary>辅助工具</summary>
      <div className="todo-tools-list">
    {children}
    {modelTrialProps && longTermContractProps && <details className="todo-handoff-fold todo-model-trial-fold"
      onToggle={(event) => modelTrialDisclosure?.onToggle(event.currentTarget.open && event.currentTarget.closest('.todo-tools').open)}>
      <summary ref={modelTrialSummary}>模型服务检查</summary>
      <p className="note">{modelTrialProps.preview ? "预览只暂存测试条件，刷新后清除；不会连接模型服务或发送请求。" : "保存时会检查模型设置，可能查询已配置服务的可用能力；不会发送提示词或生成内容。"}计费依据尚未核实，金额为 0 也不代表免费。预计金额仅供参考，不能限制实际费用，也不代表已获批准。</p>
      {modelTrialDisclosure?.loading && <p role="status">正在读取测试请求记录…</p>}
      {modelTrialDisclosure?.error && <div className="button-row">
        <p role="alert">测试条件读取失败。{modelTrialDisclosure.error}</p>
        <button className="button" type="button" disabled={busy} onClick={() => {
          modelTrialSummary.current?.focus();
          modelTrialDisclosure.onRetry();
        }}>重新读取测试条件</button>
      </div>}
      {(!modelTrialDisclosure || modelTrialDisclosure.loaded) && <>
        <ModelTrialPanel {...modelTrialProps} />
        <LongTermServiceContractPanel {...longTermContractProps} />
      </>}
    </details>}
    {onRunArchiveSummary && previewArchiveSummaryCapability && <details className="todo-handoff-fold todo-readonly-sample">
      <summary>协作档案只读样例 · 预览专用</summary>
      <p className="note">用固定合成文件 {previewArchiveSummaryCapability.sampleName} 生成摘要。</p>
      {previewArchiveSummary && <p role="status">{executionStatus(previewArchiveSummary.status, handoffs.find((handoff) => handoff.id === previewArchiveSummary.handoffId))}{previewArchiveSummary.summary ? ` · ${previewArchiveSummary.summary}` : ''}</p>}
      <div className="button-row"><button className="button" type="button" disabled={busy || ['pending', 'queued', 'queued_paused', 'starting', 'running', 'interrupted'].includes(previewArchiveSummary?.status)} onClick={onRunArchiveSummary}>运行只读样例</button>
        {previewArchiveSummary && onRefreshArchiveSummary && <button className="button" type="button" disabled={busy} onClick={onRefreshArchiveSummary}>刷新样例状态</button>}
        {previewArchiveSummary?.handoffId && <button className="button" type="button" disabled={busy} onClick={() => { const item = handoffs.find((handoff) => handoff.id === previewArchiveSummary.handoffId); if (item) onViewHandoff(item); }}>查看任务</button>}
      </div>
    </details>}
      </div>
    </details>
    </>}
  </section>;
}

function overviewTaskActionLabel(status) {
  if (status === 'awaiting_acceptance') return '查看待终验';
  if (status === 'workflow_followup') return '查看工作流';
  return '查看交办';
}

function BusinessCard({ card, cardContext, starter, agents, handoff, displayGoals, busy, onSelect, onViewHandoff, executionStatus, statusForTask = taskDisplayStatus, inProject = false, readNotice }) {
  const contextId = useId();
  const agent = agents.find((item) => item.id === card.responsibleAgentId);
  const { label: ownerLabel } = describeCardAssignee(card, agent);
  const location = cardContext || (!inProject && (card.projectName || '未归属项目'));
  const summary = displayCardDescription(card)?.trim();
  const metric = overviewMetric(card);
  const result = completedResultForHandoff(handoff);
  const execution = handoff?.execution;
  const failure = summarizeTaskFailure(execution);
  const goal = taskGoalPreview(taskGoalText(handoff, displayGoals).trim());
  const status = (handoff && statusForTask(handoff)) ?? 'idle';
  const actionLabel = overviewTaskActionLabel(status);
  const taskLabel = ['starting', 'running'].includes(execution?.status) ? '当前交办'
    : execution?.status === 'interrupted' ? '待核对交办'
      : actionLabel === '查看交办' ? '最近交办' : null;
  const hasTaskTime = Boolean(handoff?.createdAt && localDateKey(handoff.createdAt));
  const context = [
    `${contextId}-owner`,
    metric?.value != null && `${contextId}-metric`,
  ].filter(Boolean).join(' ');
  return <article className={`workspace-business-card is-${status}`}>
    <button className="workspace-card-main" type="button" disabled={busy} aria-label={card.title} aria-describedby={context}
      onClick={(event) => onSelect(card, event.currentTarget)}>
      <span className="workspace-card-title">{card.title}</span>
      <span id={`${contextId}-owner`} className="workspace-card-project">{starter && '预置卡片 · '}{location && `${location} · `}{ownerLabel}</span>
      {metric?.value != null && <span id={`${contextId}-metric`} className="workspace-card-metric">{metric.value}{metric.unit ? ` ${metric.unit}` : ''}<small>{metric.name}</small></span>}
      {summary && <span className="workspace-card-summary">{summary}</span>}
      <span className="workspace-card-open-label" aria-hidden="true">→</span>
    </button>
    {handoff && <div className="workspace-card-task">
      <div className="workspace-card-task-info">
        <span className="workspace-card-task-goal" title={goal || undefined}>{goal || '未记录任务目标'}</span>
        <div className="workspace-card-task-meta" id={`${contextId}-task-meta`}>
          <span className={`workspace-card-status is-${status}`}><i aria-hidden="true" />{taskLabel && `${taskLabel} · `}{executionStatus(execution?.status, handoff)}</span>
          {hasTaskTime && <time dateTime={handoff.createdAt}>创建于 {formatLocalDateTime(handoff.createdAt)}</time>}
        </div>
      </div>
      {onViewHandoff && <button className="button workspace-card-task-action" type="button" disabled={busy}
        data-overview-handoff-id={handoff.id} data-overview-card-id={card.id}
        aria-label={`${actionLabel}：${goal || '未记录任务目标'} · ${[card.title, location].filter(Boolean).join(' · ')}`}
        aria-describedby={`${contextId}-task-meta`}
        onClick={(event) => onViewHandoff(handoff, { trigger: event.currentTarget, overviewTaskSource: 'card' })}>{actionLabel}</button>}
      {result?.summary && <span className="workspace-card-result" title={result.summary}>成果 · {result.summary}{execution?.result?.summaryTruncated && '…'}</span>}
      {failure?.step && <span className="workspace-card-result is-warning" title={failure.nextAction}>{failure.step}</span>}
    </div>}
    {readNotice}
  </article>;
}

const TODO_TASK_BATCH_SIZE = 50;

function TaskResultPreview({ summary, matchExcerpt, coordinator = false, id }) {
  const label = coordinator ? '协调结果' : '成果摘要';
  if (matchExcerpt) return <small id={id} className="task-result-preview">{label}匹配：{matchExcerpt}</small>;
  const text = typeof summary === 'string' ? summary.trim().replace(/\s+/gu, ' ') : '';
  return text ? <small className="task-result-preview">{label}：{taskGoalPreview(text)}</small> : null;
}

function TodoTaskGroup({ group, cards, displayGoals, busy, onView, executionStatus, formatDate, activityById, handoffById, activeTaskId, numberKind, resultNeedle, fullSummaries, readFeedback, workflowChildrenByParent }) {
  const headingId = useId();
  const [limit, setLimit] = useState(TODO_TASK_BATCH_SIZE);
  const section = useRef(null);
  const focusTaskIndex = useRef(null);
  useEffect(() => {
    if (focusTaskIndex.current === null) return;
    section.current?.querySelectorAll('.workspace-task-row')[focusTaskIndex.current]?.focus();
    focusTaskIndex.current = null;
  }, [limit]);

  const total = group.items.length;
  const remaining = Math.max(0, total - limit);
  return <section className={`todo-group todo-${group.id}`} ref={section} aria-labelledby={headingId}>
    <h3 id={headingId}>{group.label}<span>{group.totalCount ?? total}</span></h3>
    <TaskList items={remaining > 0 ? group.items.slice(0, limit) : group.items} cards={cards} busy={busy} onView={onView}
      readGroup={group.id} readFeedback={readFeedback} displayGoals={displayGoals}
      executionStatus={executionStatus} formatDate={formatDate} activityById={activityById} handoffById={handoffById} activeTaskId={activeTaskId} emptyText="暂无记录。" numberKind={numberKind} resultNeedle={resultNeedle} fullSummaries={fullSummaries}
      workflowChildrenByParent={workflowChildrenByParent} />
    {remaining > 0 && <button className="button" type="button" aria-label={`加载更多${group.label}任务，剩余 ${remaining} 条`} onClick={() => {
      focusTaskIndex.current = limit;
      setLimit(limit + TODO_TASK_BATCH_SIZE);
    }}>加载更多（剩余 {remaining} 条）</button>}
  </section>;
}

function TaskList({ items, cards, displayGoals, busy, onView, executionStatus, formatDate, emptyText, activityById, handoffById, activeTaskId, numberKind, resultNeedle, fullSummaries, readGroup, readFeedback, workflowChildrenByParent }) {
  const listId = useId();
  const cardById = new Map(cards.map((card) => [card.id, card]));
  const feedback = readFeedback?.group === readGroup ? readFeedback : null;
  const fallback = feedback && !items.some(item => item.id === feedback.taskId) ? feedback.content : null;
  if (!items.length) return <>{fallback}<p className="empty">{emptyText}</p></>;
  const goals = items.map((item) => {
    const text = taskGoalText(item, displayGoals);
    return activityById?.has(item.id) ? taskGoalPreview(text) : text;
  });
  const goalCounts = new Map();
  for (const goal of goals) goalCounts.set(goal, (goalCounts.get(goal) ?? 0) + 1);
  const suffixCounts = new Map();
  for (const item of items) {
    const suffix = item.id.slice(-8).toLowerCase();
    suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
  }
  return <div className="workspace-task-list">{fallback}{items.map((item, index) => {
    const viewFromRow = (handoff, options) => onView(handoff, { ...options, taskReadRow: { group: readGroup, taskId: item.id } });
    const card = cardById.get(item.cardId);
    const cardLabel = card?.title ?? item.snapshot?.card?.title
      ?? (item.cardId === null && item.snapshot?.purpose === 'query' ? '普通问题' : '卡片已不存在');
    const result = item.execution?.status === 'completed' ? item.execution.result || null : null;
    const failure = failedExecutionDetails(item);
    const activity = activityById?.get(item.id);
    const workflowFollowUp = activity?.displayStatus === 'workflow_followup';
    const nextAction = numberKind && activity?.nextAction?.kind !== 'workflow-authorization' ? null : activity?.nextAction;
    const target = nextAction && handoffById?.get(nextAction.handoffId);
    const canOpenAction = todoActionMatchesTask(nextAction, target) && (!nextAction.deliveries || Boolean(card));
    const goal = goals[index];
    const suffix = item.id.slice(-8);
    const sameGoal = goalCounts.get(goal) > 1;
    const numberLabel = numberKind === 'suffix' || (sameGoal && suffixCounts.get(suffix.toLowerCase()) > 1) ? `编号 ${item.id}`
      : sameGoal ? `编号末尾 ${suffix}` : '';
    const taskName = numberLabel ? `${goal} · ${cardLabel} · 任务${numberLabel}` : goal;
    const goalExcerpt = resultNeedle && !goal.toLocaleLowerCase().includes(resultNeedle) ? taskSearchMatchExcerpt(taskGoalText(item, displayGoals), resultNeedle) : '';
    const resultExcerpt = completedTaskSummaryExcerpt(item, resultNeedle, fullSummaries);
    const titleId = `${listId}-${index}-title`;
    const statusId = `${listId}-${index}-status`;
    const nextId = `${listId}-${index}-next`;
    const reasonId = `${listId}-${index}-reason`;
    const responsibleId = `${listId}-${index}-responsible`;
    const acceptanceId = `${listId}-${index}-acceptance`;
    const contextId = `${listId}-${index}-context`;
    const timeId = `${listId}-${index}-time`;
    const matchId = `${listId}-${index}-match`;
    const resultMatchId = `${listId}-${index}-result-match`;
    const showRowStatus = readGroup !== 'failed' || activity?.label !== '执行失败';
    const descriptionId = [statusId, activity?.acceptanceLabel && acceptanceId, activity?.reason && reasonId,
      activity?.next && nextId, activity?.responsible && responsibleId,
      goalExcerpt && matchId, resultExcerpt && resultMatchId, contextId, timeId].filter(Boolean).join(' ');
    const viewLabel = numberKind ? '打开任务' : result ? (workflowFollowUp ? '查看协调结果' : '查看结果') : '查看任务';
    const viewTask = <button className="button" disabled={busy} type="button" onClick={(event) => viewFromRow(item, {
      openDeliverables: !numberKind && Boolean(result && activity), trigger: event.currentTarget,
    })} aria-label={`${viewLabel}：${taskName}`} aria-describedby={descriptionId}>{viewLabel}</button>;
    const workflowChildren = workflowChildrenByParent?.get(item.id) ?? [];
    return <React.Fragment key={item.id}><article className={`workspace-task-row is-${activity?.displayStatus ?? item.execution?.status ?? 'unknown'}${activity?.waiting ? ' is-waiting' : ''}`} tabIndex={activity ? -1 : undefined}
      aria-labelledby={titleId} aria-describedby={descriptionId} aria-current={item.id === activeTaskId ? "true" : undefined}>
      <div className="workspace-task-copy"><div className="workspace-task-title"><b id={titleId}>{goal}</b><span id={statusId} hidden={!showRowStatus} className={showRowStatus ? 'workspace-task-status' : undefined}>{activity?.label ?? executionStatus(item.execution?.status, item)}</span></div><span id={contextId}>{cardLabel}{(card?.projectName || item.snapshot?.card?.projectName) ? ` · ${card?.projectName || item.snapshot.card.projectName}` : ''}{item.snapshot?.agent?.name ? ` · ${item.snapshot.agent.name}` : ''}{numberLabel && <span aria-hidden="true"> · {numberLabel}</span>}</span>
        {goalExcerpt && <small id={matchId} className="task-result-preview">目标匹配：{goalExcerpt}</small>}
        {activity?.acceptanceLabel && <small id={acceptanceId}>验收 · {activity.acceptanceLabel}</small>}
        {activity ? <TaskResultPreview id={resultMatchId} summary={result?.summary} matchExcerpt={resultExcerpt} coordinator={workflowFollowUp} />
          : result?.summary && <small>结果：{result.summary}</small>}
        {failure && !activity?.reason && <small className="is-warning">{readableNativeSessionSettingsError(failure.error || failure.reason, failure.reason || (activity ? '可在任务详情查看故障记录。' : failure.error) || '执行失败或中断')}{failure.code && !activity && <span title="技术错误代码"> · {failure.code}</span>}</small>}
        {activity?.reason && <small id={reasonId}>{activity.reason}</small>}
        {activity?.next && <small className="workspace-task-next" id={nextId}>下一步 · {activity.next}</small>}
        {nextAction && !canOpenAction && <small>关联任务或来源记录待核对。</small>}
        {activity ? <div className="workspace-task-meta">
          {activity.responsible && <small id={responsibleId}>接下来由 {activity.responsible} 处理</small>}
          <small id={timeId}>{workflowFollowUp
            ? activity.recentAt ? `工作流更新 · ${formatDate(activity.recentAt)}` : '工作流更新时间未记录'
            : `最近记录 ${formatDate(activity.recentAt)} · ${activity.location}`}</small>
        </div> : <small id={timeId}>任务时间 {formatDate(overviewTaskTime(item))}</small>}
      </div>
      {canOpenAction ? <div className="button-row">
        {nextAction.deliveries ? nextAction.deliveries.map(({ stepId, stepTitle, attempt }) => {
          const label = nextAction.deliveries.length === 1 ? nextAction.label : `查看终验：${stepTitle}`;
          return <button key={stepId} className="button" disabled={busy} type="button" aria-label={`${label}：${taskName}`} aria-describedby={descriptionId}
            onClick={(event) => viewFromRow(target, { preserveSameCardDraft: true, deliveryAcceptance: { stepId, attempt }, trigger: event.currentTarget })}>{label}</button>;
        }) : <button className="button" disabled={busy} type="button" aria-label={`${nextAction.label}：${taskName}`} aria-describedby={descriptionId}
          onClick={(event) => viewFromRow(target, { preserveSameCardDraft: true, openTaskSection: nextAction.section, workflowStepId: nextAction.stepId,
            sourceTaskAction: nextAction, trigger: event.currentTarget })}>{nextAction.label}</button>}
        {result && viewTask}
      </div> : viewTask}
      {feedback?.taskId === item.id && feedback.content}
      {workflowChildren.length > 0 && <details className="todo-workflow-child-group" open>
      <summary>执行与审核子任务 <span>{workflowChildren.length}</span></summary>
      <TaskList items={workflowChildren} cards={cards} displayGoals={displayGoals} busy={busy} onView={onView} executionStatus={executionStatus}
        formatDate={formatDate} activityById={activityById} handoffById={handoffById} activeTaskId={activeTaskId} numberKind={numberKind}
        resultNeedle={resultNeedle} fullSummaries={fullSummaries} readGroup={readGroup} readFeedback={readFeedback} />
      </details>}
    </article></React.Fragment>;
  })}</div>;
}

export function PageHeading({ title, description, actions }) {
  return <header className="workspace-page-heading"><div><h2>{title}</h2></div>{description && <p>{description}</p>}{actions && <div className="workspace-page-actions">{actions}</div>}</header>;
}
