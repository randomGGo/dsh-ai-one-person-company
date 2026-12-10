import { createAgentSaveController } from './agent-save-controller.mjs';
import { createAgentSaveIntent, agentSaveSessionStorage } from '../shared/agent-save-intent.mjs';
import { formatLocalDateTime as formatDate } from '../shared/local-dates.mjs';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import pluginPackage from '../../package.json';

import { GitHubProjectObservations } from './GitHubProjectObservations.jsx';
import { VideoEditingTaskPanel } from './VideoEditingTaskPanel.jsx';
import { hasVideoTaskGoal } from '../shared/video-editing-readiness.mjs';
import { OperatingDirectionEntry } from './ProjectCatalog.jsx';
import { VideoEditingPage } from './VideoEditingPage.jsx';
import { ProjectDouyin } from './ProjectDouyin.jsx';
import { HomeArchiveEntry, OwnerAttention, ProjectSourceAttention, TaskAttentionHistory, collectOperationsAttention, mergeTaskAttentionRecords, sourceAttentionSummary } from './OperationsHome.jsx';
import { GitHubUpgradeChecklist } from './GitHubUpgrade.jsx';
import { RELEASE_REPOSITORY } from '../shared/release-source.mjs';
import { GITHUB_UPGRADE_STATUS } from '../shared/github-upgrade.mjs';
import { TaskFailureSummary } from './TaskFailureSummary.jsx';
import { TaskNumberControl } from './TaskNumberControl.jsx';
import { CardDeleteControl } from './CardDeleteControl.jsx';
import { ArchivedCardsPanel, CardArchiveControl, cardArchiveBlockedMessage } from './CardArchive.jsx';
import { diagnosticEnvironment } from './SupportDiagnostic.jsx';
import { buildCardInput, buildMetricInput, cardBaseline, cardSaveFields, matchesCardSave, matchesMetricSave, metricBaseline, completedResultForHandoff, executionStatusText, handoffsForCard, messageOf, nativeTextAuthorizationStatus, nativeTextCompletionDisclosure, submitHandoff } from './actions.mjs';
import { summarizeTaskFailure } from './task-failure-summary.mjs';
import { taskQueuePauseReason } from './task-recovery-model.mjs';
import { DEFAULT_POLL_INTERVAL_MS, PARKED_POLL_INTERVAL_MS, createAutoRefresh, getAutoRefreshInterval, mergeAutoRefresh } from './auto-refresh.mjs';
import { groupCardsByAgent, isBoundArchiveSetupCard, untouchedStarterCardIds } from './overview.mjs';
import { GraphCanvas } from './GraphCanvas.jsx';
import { overviewDesktopLayout } from './overview-desktop-layout.mjs';
import { todoSplitLayout } from './todo-split-layout.mjs';
import { ArchivedAgentRoster } from './AgentManagement.jsx';
import { TaskArchiveActions, TaskArchiveSection } from './TaskArchive.jsx';
import { AiWorkspacePage, AgentSettingsPage, DailyReport, ExecutionPermissionPanel, HandoffReviewPanel, OsActionProposalPanel, OverviewCardList, ProjectOverview, TaskReadScopePanel, TodoPage, TopicExplorationPanel } from './WorkspacePages.jsx';
import { ManagedSessionChoicePanel, NativeTextAuthorizationPanel, OrdinaryExecutionPreparationPanel, managedSessionChoiceBinding, supportsManagedSessionChoice } from './NativeSessionPanels.jsx';
import { CeoGoalPlan, CeoTaskTokenUsage } from './CeoGoalPlan.jsx';
import { ReferenceSuggestionsPanel } from './ReferenceSuggestionsPanel.jsx';
import { HandoffCardSearch, HandoffCardSelect, HandoffComposer, suggestHandoffIntent } from './HandoffComposer.jsx';
import { CardRunHistory } from './CardRunHistory.jsx';
import { canAssignWorkflowAgent, GoalWorkflowPanel } from './GoalWorkflowPanel.jsx';
import { agentEditMatchesConfiguration, agentManagementDraftDirty, agentManagementDraftFromProfile, rebaseAgentManagementDraft } from './agent-management.mjs';
import { activeWorkflowStepLabel, attributionHistoryIds, canAssignCardAgent, canInspectTaskContinuation, cardSelectionContexts, cardsForSearch, ceoAuthorizationPending, describeCardAssignee, describeTodoActivity, DEV_ACCEPTANCE_TAB, isIdleWorkflowRoot, pendingWorkflowDecisions, readOverviewView, savedGoalAttributionIds, saveOverviewView, taskDisplayStatus, taskGoalPreview, taskGoalText, todoActionMatchesTask, todoBadgeCount, workflowActionChildIds, workflowDecisionAppliesToTask, workflowParentLink, workspaceTabChangeBlocked } from './workspace-navigation.mjs';
import { savedGoalAutomaticProgress, savedGoalNextStep } from '../shared/saved-goal.mjs';
import { isUnstartedHandoffExecution } from '../shared/execution-permissions.mjs';
import { TaskContinuationPanel } from './TaskContinuationPanel.jsx';
import { NativeUndispatchedRetryPanel } from './NativeUndispatchedRetryPanel.jsx';
import { TaskTelemetryPanel, TaskTokenUsage } from './TaskTelemetryPanel.jsx';
import { TaskDiagnosticsPanel } from './TaskDiagnosticsPanel.jsx';
import { TaskMemoryManifest } from './TaskMemoryManifest.jsx';
import { TaskWorkspaceBindingPanel } from './TaskWorkspaceBindingPanel.jsx';
import { TaskDeliverablesPanel, WorkflowResultPreview } from './TaskDeliverablesPanel.jsx';
import { completedWorkflowDeliverySummary, pendingWorkflowDeliveryAcceptances, reviewedDeliveryAttempt } from '../shared/workflow-delivery-acceptance.mjs';
import { activeWorkflowStep, MANUAL_DELIVERY_LABEL, MANUAL_DELIVERY_STATUS, projectManualDeliveryStatus, workflowExecutionProgress, workflowReturnedReviewHandoffId } from '../shared/active-workflow-step.mjs';
import { hasReviewableTaskResult, matchingWorkflowDispatch, matchingWorkflowReviewAssignment, workflowDispatchStep } from './task-review-evidence.mjs';
import { CardReferencesPanel } from './CardReferencesPanel.jsx';
import { TaskRecoveryPanel } from './TaskRecoveryPanel.jsx';
import { ContextGovernancePanel } from './ContextGovernancePanel.jsx';
import { updateHandoffNativeTextAuthorization } from './task-continuation.mjs';
import { ACTIVE_PROJECT_NAME, DEFAULT_CEO_AGENT_ID, DEFAULT_PROJECT_MANAGER_AGENT_ID, displayCardDescription } from '../shared/default-organization.mjs';
import { teamWorkflowForGoal } from '../shared/team-workflows.mjs';
import { DouyinObservationPanel } from './DouyinObservationPanel.jsx';
import { DouyinHandoffEvidence } from './DouyinHandoffEvidence.jsx';
import { ArchiveMaintenancePanel as ArchiveMaintenanceProposalPanel } from './ArchiveMaintenancePanel.jsx';
import { CeoControlledPatrolSection } from './CeoControlledPatrolPanel.jsx';
import { readWithDeadline } from './workspace-read.mjs';
import { emptyProjectProgress, projectProgressKey, reviewProjectProgressEdit, sameProjectProgress } from '../shared/project-progress.mjs';
import { digestReviewResultInBrowser } from '../shared/review-result-binding.mjs';
import { AssignmentArchive, AssignmentGoal, AssignmentTasks } from './AssignmentDesk.jsx';
import { ArchivePersonalIntake } from './ArchivePersonalIntake.jsx';

const emptyCard = () => ({ title: '', projectName: '', groupName: '', responsibleAgentId: null, description: '', metrics: [] });
const HANDOFF_HISTORY_BATCH_SIZE = 50;
const WORK_DIRECTION_TABS = [
  { id: 'dailyOffice', label: '日常办公', capability: 'office' },
  { id: 'videoEditing', label: '视频剪辑', capability: 'video' },
  { id: 'codeWriting', label: '代码编写', capability: 'code' },
];
const WORKSPACE_READ_SLOW_MS = 5000;
const MANUAL_WORKSPACE_REFRESH_TIMEOUT_MS = 15_000;
const CARD_DETAIL_READ_TIMEOUT_MS = 15_000;
const PERSONAL_ARCHIVE_GOAL = /^(?:请\s*)?(?:帮我|我要|我想)?\s*(?:生成|创建|新建|建立)\s*(?:一[套份])?\s*(?:我的)?\s*(?:AI\s*)?协作档案[。！？!?\s]*$/iu;
const AGENT_MODEL_NAVIGATION_MESSAGE = {
  saving: '正在等待模型保存结果，完成后可切换视图。',
  dirty: '请先在模型设置中保存或放弃模型更改，再切换视图。',
};
const SESSION_READBACK_COPY = {
  confirmed: { action: '重读任务状态', message: '已确认追读，任务详情暂未读回。' },
  unconfirmed: { action: '核对任务状态', message: '追读回执未确认。请先核对任务状态。' },
};
const handoffSaveRejections = new Map([
  ['card-not-found', '原业务卡片已不可用，请重新选择。'],
  ['agent-unavailable', '原执行者已不可用，请重新选择。'],
  ['agent-project-mismatch', '原执行者的项目范围已变化，请重新选择。'],
  ['temporary-agent-must-differ', '临时执行者与当前负责人相同，请核对改派。'],
  ['temporary-agent-project-required', '此卡片需要归属项目后才能临时改派。'],
  ['temporary-agent-must-belong-to-project', '临时执行者已不属于此项目，请重新选择。'],
]);
const workbenchDateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

const pageIsVisible = () => globalThis.document?.visibilityState !== 'hidden';

function WorkbenchBuildMeta({ pageVisible, currentVersion }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const builtAt = typeof __WORKBENCH_BUILT_AT__ === 'undefined' ? null : __WORKBENCH_BUILT_AT__;
  useEffect(() => {
    if (!open || !pageVisible) return;
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, [open, pageVisible]);
  return <details className="workbench-build-meta" aria-label="工作台版本信息"
    onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary aria-label={`当前版本 ${currentVersion}，版本与执行说明`} title="版本与执行说明">当前版本 {currentVersion}</summary>
    <div className="workbench-build-values">
      <span>版本 {pluginPackage.version}</span>
      <span>当前时间 <time dateTime={now.toISOString()}>{workbenchDateTime.format(now)}</time></span>
      <span title="此时间对应当前客户端构建，不随页面刷新变化">更新时间 {builtAt ? <time dateTime={builtAt}>{workbenchDateTime.format(new Date(builtAt))}</time> : '—'}</span>
      <p>任务按当前授权和额度执行；暂停与中断需手动核对。Agent 读取档案正文需任务授权。</p>
    </div>
  </details>;
}

export function QueryConversationPanel({ handoff, turns, authorization, busy, onSubmit, saveRecovery, onCheckSave, onRetrySave, onDiscard }) {
  const [question, setQuestion] = useState('');
  const saveOrigin = useRef(null);
  const checkButton = useRef(null);
  const unconfirmed = saveRecovery?.phase === 'unconfirmed';
  const rejected = saveRecovery?.phase === 'rejected';
  useEffect(() => {
    if (busy || !unconfirmed || !saveOrigin.current) return;
    const origin = saveOrigin.current;
    saveOrigin.current = null;
    if (origin.ownerDocument.activeElement === origin || origin.ownerDocument.activeElement === origin.ownerDocument.body) {
      checkButton.current?.focus();
    }
  }, [busy, unconfirmed]);
  const latest = turns.at(-1);
  const knownComplete = latest?.execution?.status === 'completed' && Boolean(latest.execution.result?.summary);
  const canContinue = knownComplete && authorization?.status === 'active';
  const canPrepareRenewal = knownComplete && ['revoked', 'expired', 'exhausted'].includes(authorization?.status);
  const answer = completedResultForHandoff(handoff)?.summary;
  return <section className="query-conversation-panel" aria-label="同一问答线程">
    <h4>同一问答线程 · 第 {handoff.snapshot.queryThread.turnNumber} 轮</h4>
    {answer && <WorkflowResultPreview text={answer} label="本轮回答" />}
    {canPrepareRenewal && <p role="note">{authorization.status === 'revoked' ? '问答授权已撤回。'
      : authorization.status === 'expired' ? '问答授权已过期。' : '问答授权的次数已用完。'}
      可以先保存追问，开始回答前需要重新授权。</p>}
    {(canContinue || canPrepareRenewal || saveRecovery) && <div>
      <label>继续追问<textarea maxLength={500} value={saveRecovery?.attempt.input.goal ?? question}
        disabled={busy && !saveRecovery} readOnly={Boolean(saveRecovery)} onChange={(event) => setQuestion(event.target.value)} /></label>
      <p className="task-save-feedback" role="status">{saveRecovery && !unconfirmed && !rejected
        ? saveRecovery.phase === 'checking' ? '正在核对追问保存结果…' : '正在保存追问…' : null}</p>
      <p className="notice notice-error task-save-feedback" role="alert">{saveRecovery?.message}</p>
      <div className="button-row">
        {!saveRecovery && <button className="button button-primary" type="button" disabled={busy || !question.trim() || typeof onSubmit !== 'function'}
          onClick={event => {
            saveOrigin.current = event.currentTarget;
            onSubmit(question.trim());
          }}>保存追问</button>}
        {unconfirmed && onCheckSave && <button className="button button-primary" type="button" disabled={busy} ref={checkButton}
          onClick={event => { saveOrigin.current = event.currentTarget; onCheckSave(); }}>核对保存结果</button>}
        {unconfirmed && <button className={onCheckSave ? 'button' : 'button button-primary'} type="button" disabled={busy} ref={onCheckSave ? undefined : checkButton}
          onClick={event => { saveOrigin.current = event.currentTarget; onRetrySave(); }}>重试原保存</button>}
        {(unconfirmed || rejected) && <button className="button" type="button" disabled={busy}
          onClick={() => { setQuestion(''); onDiscard(); }}>放弃追问草稿</button>}
      </div>
      {unconfirmed && <small>放弃草稿后，先前请求仍可能已保存，可在待办按原问题搜索。</small>}
      {!saveRecovery && !canPrepareRenewal && <small>保存后进入下一轮，由你决定是否开始回答。</small>}
    </div>}
    {latest?.execution?.status !== 'completed' && <p role="note">最新一轮暂无可追问的回答，系统不会自动重发。</p>}
    <details className="context-help">
      <summary>问答记录与上下文</summary>
      <p>模型每次使用最近 6 轮已完成问答的摘要。完整轮次记录保存在本机。</p>
      <p>授权有效时，追问沿用当前问答的模型、授权范围、有效期和剩余次数。</p>
      {handoff.snapshot.queryHistoryOmitted > 0 && <p role="note">本轮模型输入省略了更早的 {handoff.snapshot.queryHistoryOmitted} 轮摘要。</p>}
      <ol>{turns.map((turn) => <li key={turn.id}>
        <p><b>问题：</b>{turn.goal}</p>
        <p><b>状态：</b>{executionStatusText(turn.execution?.status ?? 'pending', turn)} · 会话 {turn.execution?.sessionId || '尚未创建'} · 请求 {turn.execution?.requestId || '尚未创建'}</p>
        {turn.execution?.result?.summary && <p><b>回答摘要：</b>{turn.execution.result.summary}</p>}
        {turn.execution?.status === 'failed' && <p role="note">该轮失败后不会自动重试。</p>}
        {turn.execution?.status === 'cancelled' && <p role="note">该轮已取消，线程不再接受追问。</p>}
        {turn.execution?.status === 'interrupted' && <p role="note">该轮结果需按原任务流程核对；不会通过追问自动重发。</p>}
      </li>)}</ol>
    </details>
  </section>;
}

function workspaceWithDefaults(next) {
  return {
    ...next,
    organizationCatalog: next.organizationCatalog ?? null,
    unreadableHandoffs: next.unreadableHandoffs ?? [],
    unassignedTargets: next.unassignedTargets ?? [],
    projectProgress: next.projectProgress ?? [],
    reviewRequests: next.reviewRequests ?? [],
    workflowDecisions: next.workflowDecisions ?? [],
    goalWorkflowDecisionCapability: next.goalWorkflowDecisionCapability === true,
    executionPermissionRequests: next.executionPermissionRequests ?? [],
    topicCandidates: next.topicCandidates ?? [],
    modelTrialPreparations: next.modelTrialPreparations ?? [],
    modelTrialTransportDiagnostics: next.modelTrialTransportDiagnostics ?? [],
    modelTrialAttempts: next.modelTrialAttempts ?? [],
    modelTrialConditionConfirmations: next.modelTrialConditionConfirmations ?? [],
    modelTrialRunAvailable: next.modelTrialRunAvailable === true,
    modelTrialReconcileAvailable: next.modelTrialReconcileAvailable === true,
    longTermServiceContractDraft: next.longTermServiceContractDraft ?? null,
    longTermServiceContractDraftConcurrencyAvailable: next.longTermServiceContractDraftConcurrencyAvailable === true,
    syntheticArchiveDrill: next.syntheticArchiveDrill ?? null,
    syntheticRead: next.syntheticRead ?? null,
    syntheticOfflineTrial: next.syntheticOfflineTrial ?? null,
    archiveBindingId: next.archiveBindingId ?? null,
    nativeTextAuthorizations: next.nativeTextAuthorizations ?? [],
    nativeTextExecutionReadiness: next.nativeTextExecutionReadiness ?? { ready: false },
  };
}

function hasWorkspaceHistory(workspace, cardId) {
  if (!Array.isArray(workspace?.handoffs)) return false;
  if (workspace.detailCardId === undefined) return !Array.isArray(workspace.overviewHandoffs);
  return workspace.detailCardId === cardId
    && workspace.handoffs.every((handoff) => handoff?.cardId === cardId && typeof handoff.requestId === 'string');
}

function captureDetailOrigin(element = globalThis.document?.activeElement) {
  if (!element || element === globalThis.document.body) return null;
  const scroll = [];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(getComputedStyle(parent).overflowY)) {
      scroll.push([parent, parent.scrollTop]);
    }
  }
  return { element, scroll };
}

function matchesOverviewCardTask(element, taskId, cardId) {
  return element?.dataset.overviewHandoffId === taskId && element?.dataset.overviewCardId === cardId;
}

function restoreDetailOrigin(origin, fallback, afterRestore) {
  return requestAnimationFrame(() => {
    const element = origin?.element;
    if (!element?.isConnected || element.disabled || !element.getClientRects().length
      || element.closest('details:not([open]) > :not(summary)')) { fallback?.(); return; }
    for (const [parent, top] of origin.scroll) if (parent.isConnected) parent.scrollTop = top;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    afterRestore?.();
  });
}

export function openAgentSettings(agent, startDraft, setActiveTab) {
  if (!startDraft(agent)) return false;
  setActiveTab('agentSettings');
  return true;
}

function WorkbenchUpdateAction({ adapter, pageVisible, disabled, onOpen, observation, automaticDiscovery = false }) {
  const attempt = useRef(null);
  const latestObservation = useRef(null);
  const [discovery, setDiscovery] = useState(null);
  useEffect(() => {
    if (observation?.adapter !== adapter) return;
    latestObservation.current = observation;
    setDiscovery(observation);
  }, [adapter, observation]);
  useEffect(() => {
    if (automaticDiscovery || !pageVisible || typeof adapter?.checkForUpdateMetadata !== 'function') return;
    let active = true;
    let subscribed;
    const check = () => {
      if (!pageIsVisible()) return;
      if (attempt.current?.adapter !== adapter || attempt.current.finished) {
        const request = { adapter, observation: latestObservation.current };
        attempt.current = request;
        request.result = Promise.resolve().then(() => adapter.checkForUpdateMetadata())
          .catch(() => readWithDeadline(() => adapter.getUpdateState?.())).catch(() => null)
          .finally(() => { request.finished = true; });
      }
      const request = attempt.current;
      if (subscribed === request) return;
      subscribed = request;
      request.result.then((state) => {
        if (active && attempt.current === request && latestObservation.current === request.observation) {
          setDiscovery({ adapter, state });
        }
      });
    };
    check();
    window.addEventListener('focus', check);
    return () => {
      active = false;
      window.removeEventListener('focus', check);
    };
  }, [adapter, automaticDiscovery, pageVisible]);
  const state = discovery?.adapter === adapter ? discovery.state : null;
  const latestPublished = state?.latestPublished?.channel === state?.channel ? state?.latestPublished?.version : null;
  const fresh = state?.lastCheckOutcome === 'checked' && !state.releaseRetryAt;
  const publishedLabel = state?.channel === 'test' ? '最新测试版' : '最新稳定版';
  const publishedVersion = latestPublished
    ? latestPublished + (state.latestPublished.source === 'notice' ? '（发行公告）' : fresh ? '' : '（上次查询）')
    : discovery?.adapter === adapter ? '暂未查到'
      : pageVisible && typeof adapter?.checkForUpdateMetadata === 'function' ? '查询中…' : '待查询';
  const newer = state?.newerReleasePublished === true || state?.updateAvailable === true;
  return <div className="workbench-release-actions" role="group" aria-label="版本与更新">
    <WorkbenchBuildMeta pageVisible={pageVisible} currentVersion={state?.currentVersion ?? pluginPackage.version} />
    <span className="workbench-latest-version">{publishedLabel} {publishedVersion}</span>
    <button className={'button workbench-update-entry' + (newer ? ' has-update' : '')}
      type="button" disabled={disabled} onClick={() => onOpen(!newer && !(Date.parse(state?.releaseRetryAt) > Date.now()))}>
      {newer ? '查看更新' : '检查更新'}
    </button>
  </div>;
}

const taskReviewLabels = { pending_review: '待独立复核', pending_user: '待你决定', accepted: '已记录接受', rejected: '已记录驳回' };

function clearStickyHeader(target, scrollArea, header) {
  if (!scrollArea || !header || header.contains(target) || getComputedStyle(header).position !== 'sticky') return;
  const offset = target.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 8;
  if (offset < 0) scrollArea.scrollBy({ top: offset, behavior: 'instant' });
}

function clearStickyTaskHeaders(target, panel) {
  clearStickyHeader(target, panel, panel?.querySelector(':scope > .todo-sticky-detail-head'));
  const workbench = target.closest('.workbench');
  clearStickyHeader(target, workbench, workbench?.querySelector(':scope > .workbench-command-header'));
}

function clearStickyCeoToolbar(target, support) {
  if (!support?.contains(target)) return;
  clearStickyHeader(target, support.closest('.workbench'), support.querySelector(':scope > .overview-support-toolbar'));
}

function afterKeyboardFocusScroll(target, callback) {
  if (!(target instanceof HTMLElement) || !target.matches(':focus-visible')) return;
  // Wait for the browser's own focus scroll before checking the pinned header.
  requestAnimationFrame(() => {
    if (target.ownerDocument.activeElement === target) callback();
  });
}

function keepTaskKeyboardFocusVisible({ target, currentTarget: panel }) {
  afterKeyboardFocusScroll(target, () => clearStickyTaskHeaders(target, panel));
}

function keepCeoKeyboardFocusVisible({ target, currentTarget: support }) {
  afterKeyboardFocusScroll(target, () => clearStickyCeoToolbar(target, support));
}

function revealTaskControl(target, panel, block, anchor = target, { withinTaskPane = false, keepTargetVisible = false } = {}) {
  if (!target || !anchor) return;
  const scrollInTaskPane = withinTaskPane && panel?.parentElement?.classList.contains('todo-task-route')
    && panel.contains(anchor) && panel.scrollHeight > panel.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(panel).overflowY);
  const scrollOptions = { inline: 'nearest', behavior: 'instant', container: scrollInTaskPane ? 'nearest' : 'all' };
  anchor.scrollIntoView({ ...scrollOptions, block });
  clearStickyTaskHeaders(anchor, panel);
  if (keepTargetVisible && target !== anchor) {
    const visibleBottom = Math.min(target.ownerDocument.documentElement.clientHeight, panel?.getBoundingClientRect().bottom ?? Infinity);
    if (target.getBoundingClientRect().bottom > visibleBottom) {
      target.scrollIntoView({ ...scrollOptions, block: 'center' });
      clearStickyTaskHeaders(target, panel);
    }
  }
  target.focus({ preventScroll: true });
}

function revealSavedTargetControl(target) {
  const disclosure = target?.closest('.unassigned-targets > details, details.unassigned-manual-choice');
  if (disclosure) disclosure.open = true;
  revealTaskControl(target, null, 'nearest');
}

function readCardDetail(read, apply) {
  let finished = false;
  const finish = (result) => {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    apply(result);
  };
  const deadline = setTimeout(() => finish({ status: 'timeout', items: [] }), CARD_DETAIL_READ_TIMEOUT_MS);
  Promise.resolve().then(read).then(
    (items) => finish({ status: 'loaded', items }),
    () => finish({ status: 'failed', items: [] }),
  );
  return () => {
    finished = true;
    clearTimeout(deadline);
  };
}

export function Workbench({ adapter, preview = false, developmentAcceptancePage: DevelopmentAcceptancePage, releaseDiscovery = null, automaticDiscovery = false }) {
  const assignmentDeskEnabled = adapter.operationsTrial === true || typeof adapter.getGenericArchiveState === 'function';
  const [workspace, setWorkspace] = useState(() => workspaceWithDefaults({ cards: [], agents: [], handoffs: [] }));
  const [ceoPlanningDrafts, setCeoPlanningDrafts] = useState({});
  const cardContexts = useMemo(() => cardSelectionContexts(workspace.cards, { showProject: true }), [workspace.cards]);
  const deskGoalNextSteps = useMemo(() => {
    const cards = new Map(workspace.cards.map(card => [card.id, card]));
    const agents = new Map(workspace.agents.map(agent => [agent.id, agent]));
    return new Map(workspace.unassignedTargets.filter(target => !target.handoffId)
      .map(target => [target.id, savedGoalNextStep(target, cards, agents)]));
  }, [workspace.cards, workspace.agents, workspace.unassignedTargets]);
  const cardLabel = (card) => [card.title, cardContexts.get(card.id)].filter(Boolean).join(' · ');
  // UI-only notes; never written to disk or shared across workspace adapters/bindings.
  const acceptanceDrafts = useMemo(() => new Map(), [adapter, workspace.archiveBindingId]);
  const workflowPlanDrafts = useMemo(() => new Map(), [adapter, workspace.archiveBindingId]);
  const workflowAssignmentDrafts = useMemo(() => new Map(), [adapter, workspace.archiveBindingId]);
  const continuationIssueAttempts = useMemo(() => new Map(), [adapter, workspace.archiveBindingId]);
  const [, refreshContinuationIssues] = useState(0);
  const onContinuationIssueChange = useCallback(() => refreshContinuationIssues((value) => value + 1), []);
  const [scheduleDraft, setScheduleDraft] = useState(null);
  const [scheduleSave, setScheduleSave] = useState(null);
  const hasOverviewHandoffs = Array.isArray(workspace.overviewHandoffs);
  const hasPartialWorkspace = hasOverviewHandoffs || workspace.detailCardId !== undefined;
  const overviewHandoffs = workspace.overviewHandoffs ?? workspace.handoffs;
  const todoHandoffs = useMemo(() => {
    if (!hasOverviewHandoffs || !workspace.handoffs.length) return overviewHandoffs;
    // Loading one task's details must preserve the order of the overview list.
    const byId = new Map(overviewHandoffs.map((task) => [task.id, task]));
    for (const task of workspace.handoffs) byId.set(task.id, task);
    return [...byId.values()];
  }, [hasOverviewHandoffs, overviewHandoffs, workspace.handoffs]);
  const visibleTodoHandoffs = useMemo(() => todoHandoffs.filter(task => !task.ceoGoalPlanning && !task.snapshot?.ceoPlanScope), [todoHandoffs]);
  const hasSearchableTasks = visibleTodoHandoffs.length > 0 || workspace.unreadableHandoffs.length > 0;
  const attributionGoals = useMemo(() => {
    const goals = new Map();
    for (const target of workspace.unassignedTargets) {
      const label = `CEO 判断归属 · ${target.goal}`;
      for (const id of target.attributionHandoffIds ?? []) goals.set(id, label);
      if (target.attributionHandoffId) goals.set(target.attributionHandoffId, label);
    }
    return goals;
  }, [workspace.unassignedTargets]);
  const savedAssignmentIds = useMemo(() => new Set(workspace.unassignedTargets.map(target => target.handoffId).filter(Boolean)),
    [workspace.unassignedTargets]);
  const ceoTargetsByHandoff = useMemo(() => new Map(workspace.unassignedTargets
    .filter(target => target.ceoPlanApplied && target.handoffId).map(target => [target.handoffId, target])),
  [workspace.unassignedTargets]);
  const operatingVideoCards = useMemo(() => new Map(workspace.unassignedTargets
    .filter(target => target.operatingVideo && target.handoffId && target.cardId)
    .map(target => [target.handoffId, target.cardId])), [workspace.unassignedTargets]);
  const isVideoTask = task => hasVideoTaskGoal(task.goal ?? task.snapshot?.goal)
    || task.operatingVideo === true || task.snapshot?.archiveRecovery?.operatingVideo === true
    || Boolean(task.cardId && operatingVideoCards.get(task.id) === task.cardId);
  const completedWorkflowIds = useMemo(() => new Set(workspace.completedWorkflowHandoffIds), [workspace.completedWorkflowHandoffIds]);
  const completedDeliveryByTask = useMemo(() => new Map(workspace.completedWorkflowDeliverySummaries?.map(item => [item.handoffId, item])),
    [workspace.completedWorkflowDeliverySummaries]);
  const pendingDeliveryIds = useMemo(() => new Set(workspace.pendingDeliveryAcceptances?.map(item => item.handoffId)), [workspace.pendingDeliveryAcceptances]);
  const statusForTask = useCallback(handoff => taskDisplayStatus(handoff, completedWorkflowIds, pendingDeliveryIds), [completedWorkflowIds, pendingDeliveryIds]);
  const activeWorkflowByTask = useMemo(() => {
    const names = new Map(workspace.agents?.map(agent => [agent.id, agent.name]));
    return new Map(workspace.activeWorkflowSteps?.map(step => {
      const reviewerName = names.get(step.reviewProgress?.reviewerAgentId);
      const assigneeName = names.get(step.executionProgress?.assigneeId);
      return [step.handoffId, { ...step,
        ...(reviewerName && { reviewProgress: { ...step.reviewProgress, reviewerName } }),
        ...(assigneeName && { executionProgress: { ...step.executionProgress, assigneeName } }),
      }];
    }));
  }, [workspace.activeWorkflowSteps, workspace.agents]);
  const statusForCardTask = useCallback(handoff => taskDisplayStatus(handoff, completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask),
    [completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask]);
  const relatedHandoffs = workspace.detailCardId !== undefined ? todoHandoffs : workspace.handoffs;
  const useOverviewRead = !preview && typeof adapter.getWorkspaceOverview === 'function';
  const [workspaceBootPending, setWorkspaceBootPending] = useState(true);
  const [workspaceBootError, setWorkspaceBootError] = useState(null);
  const [workspaceBootSlow, setWorkspaceBootSlow] = useState(false);
  const [workspaceBootAttempt, setWorkspaceBootAttempt] = useState(0);
  const workspaceRetryOrigin = useRef(null);
  const workspaceRetryButton = useRef(null);
  const overviewCreateButton = useRef(null);
  const workspaceRetryPending = workspaceBootPending && workspaceRetryOrigin.current !== null;
  const workspaceRetryBlocked = workspaceRetryPending && !workspaceBootSlow;
  const retryWorkspaceBoot = (event) => {
    if (workspaceRetryBlocked) return;
    workspaceRetryOrigin.current = event.currentTarget;
    setWorkspaceBootAttempt((value) => value + 1);
  };
  const showOverview = !workspaceBootError && (!workspaceBootPending || workspace.workspaceRevision != null);
  const starterCardIds = useMemo(() => untouchedStarterCardIds(workspace.cards, overviewHandoffs, workspace.cardLinks, workspace.projectProgress),
    [workspace.cards, overviewHandoffs, workspace.cardLinks, workspace.projectProgress]);
  const firstWorkspace = showOverview && !overviewHandoffs.length && !workspace.unreadableHandoffs.length
    && !workspace.unassignedTargets.length && !workspace.projectProgress.length
    && workspace.cards.every(card => starterCardIds.has(card.id) || (workspace.archiveBindingId && isBoundArchiveSetupCard(card)));
  const [workspaceReadRetry, setWorkspaceReadRetry] = useState(0);
  const [workspaceReadError, setWorkspaceReadError] = useState(null);
  const [workspaceReadSlow, setWorkspaceReadSlow] = useState(false);
  const scopedRetryOrigin = useRef(null);
  const [taskOpenFeedback, setTaskOpenFeedback] = useState(null);
  const [sessionReadbacks, setSessionReadbacks] = useState(() => new Map());
  const [sessionFollowupProgress, setSessionFollowupProgress] = useState(null);
  const [manualPatrolFeedback, setManualPatrolFeedback] = useState(null);
  const taskOpenAttempt = useRef(null);
  const taskOpenNotice = useRef(null);
  const taskSectionOrigins = useRef({});
  const taskContinuationChecks = useRef(new Map());
  const [selectedId, setSelectedId] = useState(null);
  const [draft, setDraft] = useState(emptyCard);
  const [editingCard, setEditingCard] = useState(false);
  const [metricDraft, setMetricDraft] = useState({ name: '', value: '', unit: '', period: '', sourceLabel: '' });
  const [metricOpen, setMetricOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentDraft, setAgentDraft] = useState({ name: '', description: '' });
  const [editingAgentId, setEditingAgentId] = useState(null);
  const [editingAgentDraft, setEditingAgentDraft] = useState({ name: '', description: '' });
  const inlineAgentBaseline = useRef(null);
  const [inlineAgentConflict, setInlineAgentConflict] = useState(null);
  const [agentManagementDraft, setAgentManagementDraft] = useState(null);
  const [agentModelDrafts, setAgentModelDrafts] = useState({ dsh: null, local: null });
  const updateAgentModelDraft = useCallback((source, status) => {
    setAgentModelDrafts((previous) => previous[source] === status ? previous : { ...previous, [source]: status });
  }, []);
  const agentEditBaseline = useRef(null);
  const [agentEditSave, setAgentEditSave] = useState(null);
  const currentAgentEditSave = agentEditSave && agentEditSave.adapter === adapter && agentEditSave.input.id === agentManagementDraft?.id ? agentEditSave : null;
  const [catalogDraftDirty, setCatalogDraftDirty] = useState(false);
  const [goal, setGoal] = useState('');
  const [handoffSave, setHandoffSave] = useState(null);
  const currentSaveAdapter = useRef(adapter);
  currentSaveAdapter.current = adapter;
  const activeHandoffSave = handoffSave?.attempt.adapter === adapter ? handoffSave : null;
  const [handoffIntent, setHandoffIntent] = useState(null);
  const [ceoGoal, setCeoGoal] = useState('');
  const [ceoGoalSaveFeedback, setCeoGoalSaveFeedback] = useState(null);
  const [ceoSavedTargetId, setCeoSavedTargetId] = useState(null);
  const [deskTarget, setDeskTarget] = useState(null);
  const deskTargetId = deskTarget?.id;
  const [savedTargetsOpen, setSavedTargetsOpen] = useState(false);
  const ceoGoalSaveButton = useRef(null);
  const ceoGoalCheckButton = useRef(null);
  const ceoGoalReceiptButton = useRef(null);
  const focusCeoGoalReceipt = useRef(false);
  const [temporaryAssignmentDraft, setTemporaryAssignmentDraft] = useState({ cardId: null, agentId: '', reason: '' });
  const [unassignedTargetCardDrafts, setUnassignedTargetCardDrafts] = useState({});
  const [unassignedCardQuery, setUnassignedCardQuery] = useState('');
  const [unassignedTargetFeedback, setUnassignedTargetFeedback] = useState(null);
  const unassignedTargetFocus = useRef(null);
  const [topicExplorationDraft, setTopicExplorationDraft] = useState({ mode: 'synthetic', topic: '', candidateTitle: '', sourceTitle: '', sourceUrl: '', note: '' });
  const [publicTopicSearchDraft, setPublicTopicSearchDraft] = useState({ mode: 'public_connector', topic: '' });
  const [modelTrialDraft, setModelTrialDraft] = useState({ providerId: '', modelId: '', currency: '', amountCeiling: '', billingBasis: '' });
  const [uncertainModelTrialIds, setUncertainModelTrialIds] = useState([]);
  const useScopedModelTrial = !preview && typeof adapter.getModelTrialState === 'function';
  const [modelTrialOpen, setModelTrialOpen] = useState(false);
  const [modelTrialReadAttempt, setModelTrialReadAttempt] = useState(0);
  const [scopedModelTrial, setScopedModelTrial] = useState(null);
  const [modelTrialRead, setModelTrialRead] = useState({ loading: false, error: null });
  const modelTrialWorkspace = useScopedModelTrial ? scopedModelTrial : workspace;
  const setModelTrialWorkspace = useScopedModelTrial ? setScopedModelTrial : setWorkspace;
  const readModelTrialWorkspace = useCallback(async () => {
    const next = useScopedModelTrial ? await adapter.getModelTrialState() : await adapter.getWorkspace();
    if (!Array.isArray(next?.modelTrialPreparations) || !Array.isArray(next.modelTrialAttempts) || typeof next.modelTrialRunAvailable !== 'boolean') {
      throw new Error('试跑记录读回格式无效');
    }
    return next;
  }, [adapter, useScopedModelTrial]);
  const [composerCardId, setComposerCardId] = useState('');
  const [directQuestionAgentId, setDirectQuestionAgentId] = useState('');
  const [composerOpen, setComposerOpen] = useState(false);
  const composerRef = useRef(null);
  const composerTriggerRef = useRef(null);
  const [composerFixedCard, setComposerFixedCard] = useState(false);
  const cardEditorOrigin = useRef(null);
  const [cardAssignmentOnly, setCardAssignmentOnly] = useState(false);
  const [creatingComposerCard, setCreatingComposerCard] = useState(false);
  const [cardCancelConfirm, setCardCancelConfirm] = useState(false);
  const [recordSave, setRecordSave] = useState(null);
  const activeRecordSave = recordSave?.attempt.adapter === adapter ? recordSave : null;
  const cardSave = activeRecordSave?.attempt.kind === 'card' ? activeRecordSave : null;
  const metricSave = activeRecordSave?.attempt.kind === 'metric' ? activeRecordSave : null;
  const cardEditBaseline = useRef(null);
  const recordSaveFocus = useRef(null);
  const detailOrigin = useRef(null);
  const pendingDouyinDraftRef = useRef(null);
  const [douyinRefreshNonce, setDouyinRefreshNonce] = useState(0);
  const [goalWorkflowRefreshNonce, setGoalWorkflowRefreshNonce] = useState(0);
  const [workflowChildren, setWorkflowChildren] = useState(null);
  const [selectedHandoffId, setSelectedHandoffId] = useState(null);
  const [workspaceBindingVersions, setWorkspaceBindingVersions] = useState({});
  const [recoveryRefreshRevision, setRecoveryRefreshRevision] = useState(0);
  const [archivedHandoff, setArchivedHandoff] = useState(null);
  const archivedHandoffRef = useRef(null);
  const archivedHandoffOriginRef = useRef(null);
  const todoResultsRef = useRef(null);
  const todoEntryFocus = useRef(null);
  const [todoSearchState, setTodoSearchState] = useState({ filter: 'followUp', query: '' });
  const [taskAcceptanceOpen, setTaskAcceptanceOpen] = useState(false);
  const [selectedArchiveSources, setSelectedArchiveSources] = useState(null);
  const [archiveBindingRead, setArchiveBindingRead] = useState(null);
  const [recoveredArchive, setRecoveredArchive] = useState(null);
  const shownArchiveReceipt = useRef(null);
  const [archiveSourcesRefreshNonce, setArchiveSourcesRefreshNonce] = useState(0);
  const [archivePassageRevision, setArchivePassageRevision] = useState(0);
  const [archiveOpenRequest, setArchiveOpenRequest] = useState(null);
  const [archiveSourceOrigin, setArchiveSourceOrigin] = useState(null);
  const archiveCardReturnFocus = useRef(null);
  const [archivePathDirty, setArchivePathDirty] = useState(false);
  const [cardReferenceDirty, setCardReferenceDirty] = useState(false);
  const archiveBindingSequence = useRef(0);
  const [cardLinksState, setCardLinksState] = useState({ cardId: null, links: [], status: 'loaded' });
  const [cardLinksReadRetry, setCardLinksReadRetry] = useState(0);
  const [metricHistory, setMetricHistory] = useState({ key: null, open: false, status: 'idle', items: [] });
  const [metricConflict, setMetricConflict] = useState(null);
  const metricCreateRequest = useRef(null);
  const [relatedCardId, setRelatedCardId] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [projectProgressDraftDirty, setProjectProgressDraftDirty] = useState(false);
  const [reviewDraftHandoffIds, setReviewDraftHandoffIds] = useState(() => new Set());
  const [executionPermissionDraftHandoffIds, setExecutionPermissionDraftHandoffIds] = useState(() => new Set());
  const [openedHandoffDetailIds, setOpenedHandoffDetailIds] = useState(() => new Set());
  const [historyEntryReads, setHistoryEntryReads] = useState(() => new Map());
  const historyEntryRequests = useRef(new Map());
  const historyMergeEpoch = useRef(0);
  const [handoffHistoryPage, setHandoffHistoryPage] = useState(null);
  const [taskHistoryExpanded, setTaskHistoryExpanded] = useState(false);
  const [focusedHistoryId, setFocusedHistoryId] = useState(null);
  const [handoffFocusRequest, setHandoffFocusRequest] = useState(null);
  const [workflowStepFocus, setWorkflowStepFocus] = useState(null);
  const [workflowAgentReturn, setWorkflowAgentReturn] = useState(null);
  const [linkedTaskTrail, setLinkedTaskTrail] = useState([]);
  const [deliveryFocusByTask, setDeliveryFocusByTask] = useState({});
  const [executionPreflights, setExecutionPreflights] = useState({});
  const [managedSessionChoices, setManagedSessionChoices] = useState({});
  const [unconfirmedNativeStarts, setUnconfirmedNativeStarts] = useState(() => new Set());
  const [nativeStartFeedback, setNativeStartFeedback] = useState(null);
  const [queueCancellation, setQueueCancellation] = useState(() => new Map());
  const requestId = useRef(null);
  const [queryFollowupSaves, setQueryFollowupSaves] = useState(() => new Map());
  const ceoRequestId = useRef(null);
  const [ceoOperatingDraft, setCeoOperatingDraft] = useState(null);
  const detailRef = useRef(null);
  const cardDetailHeadingRef = useRef(null);
  const reviewShortcutRef = useRef(null);
  const taskSessionShortcutRef = useRef(null);
  const cardFocusTarget = useRef(null);
  const newCardOwnerSaveRequest = useRef(null);
  const inlineAgentReturnFocus = useRef(false);
  const keepEditingCardRef = useRef(null);
  const handoffRefs = useRef(new Map());
  const nextHistoryFocus = useRef(null);
  const taskHistoryToggleRef = useRef(null);
  const overviewRef = useRef(null);
  const workbenchHeader = useRef(null);
  useEffect(() => {
    const header = workbenchHeader.current;
    const workspace = header.parentElement;
    const update = () => workspace.style.setProperty('--wb-sticky-header-height', `${header.offsetHeight}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  const workbenchNav = useRef(null);
  // 自动结果刷新用的最新状态镜像：定时器只创建一次，读回时按当前状态合并，避免闭包拿到旧值。
  const busyRef = useRef(false);
  const agentSaveIntent=useRef(null);if(!agentSaveIntent.current)agentSaveIntent.current=createAgentSaveIntent(undefined,agentSaveSessionStorage());
  const [agentSaveState,setAgentSaveState]=useState('idle');
  const agentSaveController=useRef(null);
  if(!agentSaveController.current)agentSaveController.current=createAgentSaveController({intent:agentSaveIntent.current,onState:setAgentSaveState});
  useEffect(()=>{if(!agentSaveController.current)agentSaveController.current=createAgentSaveController({intent:agentSaveIntent.current,onState:setAgentSaveState});return()=>{agentSaveController.current.dispose();agentSaveController.current=null;};},[]);
  const writeEpochRef = useRef(0);
  const workspaceRef = useRef(workspace);
  const selectedIdRef = useRef(selectedId);
  const autoRefreshRef = useRef(null);
  const [refreshStatus, setRefreshStatus] = useState(null);
  const latestWorkspaceRead = useRef(null);
  const [manualRefresh, setManualRefresh] = useState(null);
  const [pageVisible, setPageVisible] = useState(pageIsVisible);
  const wasPageVisible = useRef(pageVisible);
  useEffect(() => {
    const syncPageVisibility = () => setPageVisible(pageIsVisible());
    document.addEventListener('visibilitychange', syncPageVisibility);
    syncPageVisibility();
    return () => document.removeEventListener('visibilitychange', syncPageVisibility);
  }, []);
  const developmentAcceptanceEnabled = preview && Boolean(DevelopmentAcceptancePage);
  const [activeTab, setActiveTab] = useState(developmentAcceptanceEnabled ? DEV_ACCEPTANCE_TAB.id : assignmentDeskEnabled ? 'desk' : 'overview');
  const [deskFilter, setDeskFilter] = useState(null);
  const [deskTaskLimit, setDeskTaskLimit] = useState(undefined);
  const [deskReturnHandoffId, setDeskReturnHandoffId] = useState(null);
  const [dismissedDeskArchiveState, setDismissedDeskArchiveState] = useState(null);
  const [deskArchiveGoalRevision, setDeskArchiveGoalRevision] = useState(0);
  const [deskArchiveReturnFile, setDeskArchiveReturnFile] = useState(null);
  const [deskPersonalOpen, setDeskPersonalOpen] = useState(false);
  const [deskProjectsAwaitingSync, setDeskProjectsAwaitingSync] = useState(null);
  const deskGoalInput = useRef(null);
  const deskArchiveReturnFocus = useRef(false);
  const deskGenericArchiveDisclosure = useRef(null);
  const deskTasksHeading = useRef(null);
  useEffect(() => {
    const input = deskGoalInput.current;
    if (!deskArchiveReturnFocus.current || activeTab !== 'desk' || deskPersonalOpen || !input) return;
    deskArchiveReturnFocus.current = false;
    revealTaskControl(input, null, 'start', input.closest('.assignment-intake') ?? input);
  }, [activeTab, deskPersonalOpen, showOverview]);
  const rememberedSettingsSection = useRef('archive');
  const [settingsReleaseOpenRequest, setSettingsReleaseOpenRequest] = useState(false);
  const [releaseObservation, setReleaseObservation] = useState(null);
  const supportEnvironment = diagnosticEnvironment(adapter, preview, releaseObservation?.adapter === adapter ? releaseObservation.state : null);
  const observeReleaseState = useCallback((state) => {
    if (typeof state?.updateAvailable === 'boolean') setReleaseObservation({ adapter, state });
  }, [adapter]);
  useEffect(() => {
    if (releaseDiscovery?.state) observeReleaseState(releaseDiscovery.state);
  }, [observeReleaseState, releaseDiscovery]);
  useEffect(() => {
    if (activeTab !== 'todo') setModelTrialOpen(false);
  }, [activeTab]);
  useEffect(() => {
    if (!useScopedModelTrial || !modelTrialOpen || activeTab !== 'todo' || !pageVisible || busy) return;
    let current = true;
    const epoch = writeEpochRef.current;
    const isCurrent = () => current && epoch === writeEpochRef.current;
    setModelTrialRead({ loading: true, error: null });
    readModelTrialWorkspace().then((next) => {
      if (!isCurrent()) return;
      setScopedModelTrial(next);
      setModelTrialRead({ loading: false, error: null });
    }).catch((reason) => {
      if (isCurrent()) setModelTrialRead({ loading: false, error: messageOf(reason) });
    });
    return () => { current = false; };
  }, [activeTab, busy, modelTrialOpen, modelTrialReadAttempt, pageVisible, readModelTrialWorkspace, useScopedModelTrial, workspace.workspaceRevision]);
  const toggleModelTrial = (open) => {
    if (open) setModelTrialRead({ loading: true, error: null });
    setModelTrialOpen(open);
  };
  const [cardHistoryOrigin, setCardHistoryOrigin] = useState(null);
  const [overviewTaskOrigin, setOverviewTaskOrigin] = useState(null);
  const readingAgentCardHistory = activeTab === 'todo' && cardHistoryOrigin?.tab === 'agentSettings';
  const readingAgentArchiveHistory = activeTab === 'todo' && overviewTaskOrigin?.section === 'agent-archive';
  const taskArchiveEnabled = workspace.taskArchiveCapability === true && typeof adapter.changeTaskArchive === 'function';
  const [taskArchiveRevision, setTaskArchiveRevision] = useState(0);
  const includeOrganizationCatalog = adapter.scopedOrganizationCatalog !== true || activeTab === 'agentSettings' || activeTab === 'taskArchive'
    || readingAgentCardHistory || readingAgentArchiveHistory;
  const includeCatalogRef = useRef(includeOrganizationCatalog);
  includeCatalogRef.current = includeOrganizationCatalog;
  const canUseTodoOverview = useOverviewRead && workspace.todoOverviewCapability === true;
  const canUseTaskScope = canUseTodoOverview && workspace.taskDetailScopeCapability === true && typeof adapter.getWorkspaceDetail === 'function';
  const canReadHistoryBodies = canUseTaskScope && workspace.taskHistoryBodyScopeCapability === true
    && typeof adapter.getWorkspaceTaskHistory === 'function';
  const readTaskHistory = useCallback((cardId, taskIds, revision) => canReadHistoryBodies
    ? adapter.getWorkspaceTaskHistory(cardId, taskIds, revision, includeCatalogRef.current, workspaceRef.current)
    : adapter.getWorkspaceDetail(cardId, revision, includeCatalogRef.current), [adapter, canReadHistoryBodies]);
  const showTaskHistory = activeTab === 'todo' || (activeTab === 'agentSettings' && selectedId !== null);
  const detailCardId = canUseTaskScope && showTaskHistory
    ? selectedId ?? (!editingCard && (archivedHandoff || selectedHandoffId) ? archivedHandoff?.cardId ?? null : undefined)
    : undefined;
  const useTodoOverview = canUseTodoOverview && activeTab === 'todo' && (canUseTaskScope
    ? detailCardId === undefined : !selectedId && !editingCard && !archivedHandoff && !composerOpen);
  const useSettingsOverview = canUseTodoOverview && (activeTab === 'aiWork' || activeTab === 'taskArchive'
    || (activeTab === 'agentSettings' && !selectedId && !editingCard));
  const directionTabs = WORK_DIRECTION_TABS.map(tab => tab.id);
  const needsTaskScope = hasPartialWorkspace && activeTab !== 'desk' && activeTab !== 'overview' && !directionTabs.includes(activeTab) && !useTodoOverview && !useSettingsOverview
    && (detailCardId === undefined || workspace.detailCardId !== detailCardId);
  const needsAgentCatalog = adapter.scopedOrganizationCatalog === true && canUseTodoOverview
    && (activeTab === 'agentSettings' || activeTab === 'taskArchive') && workspace.organizationCatalog === null;
  const needsFullWorkspace = needsTaskScope || needsAgentCatalog;
  const scopedReadLabel = needsAgentCatalog && !needsTaskScope ? '岗位与技能目录' : '完整任务记录';
  const scopeOrigin = scopedRetryOrigin.current;
  const sameScopedRead = scopeOrigin?.adapter === adapter && scopeOrigin.tab === activeTab && scopeOrigin.cardId === detailCardId;
  const scopedRetryPending = sameScopedRead && !workspaceReadError;
  const useOverviewForTab = useTodoOverview || useSettingsOverview || ([...directionTabs, 'desk', 'overview'].includes(activeTab) && useOverviewRead);
  const todoBusy = busy || needsFullWorkspace;
  const modelTrialBusy = todoBusy || (useScopedModelTrial && (modelTrialRead.loading || Boolean(modelTrialRead.error)));
  const useOverviewForTabRef = useRef(useOverviewForTab);
  useOverviewForTabRef.current = useOverviewForTab;
  const detailCardIdRef = useRef(detailCardId);
  detailCardIdRef.current = detailCardId;
  const historyScope = useMemo(() => ({ adapter, detailCardId }), [adapter, detailCardId]);
  const historyScopeRef = useRef(historyScope);
  historyScopeRef.current = historyScope;
  useEffect(() => {
    setHistoryEntryReads((old) => old.size ? new Map() : old);
    const requests = historyEntryRequests.current;
    return () => {
      for (const controller of requests.values()) controller.abort();
      requests.clear();
    };
  }, [historyScope]);
  const [teamProposalRequest, setTeamProposalRequest] = useState(null);
  useEffect(() => {
    if (activeTab !== 'agentSettings' && teamProposalRequest) setTeamProposalRequest(null);
  }, [activeTab, teamProposalRequest]);
  const [overviewView, setOverviewView] = useState(readOverviewView);
  const [cardArchiveRevision, setCardArchiveRevision] = useState(0);
  const [projectOverviewVisited, setProjectOverviewVisited] = useState(overviewView === 'projects');
  const changedOperatingPreferences = useRef(new Set());
  const saveOperatingPreference = (setting, value) => {
    changedOperatingPreferences.current.add(setting);
    if (typeof adapter.saveOperatingPreference === 'function') void adapter.saveOperatingPreference({ setting, value }).catch(() => {});
  };
  useEffect(() => {
    if (typeof adapter.getOperatingPreferences !== 'function') return;
    let current = true;
    adapter.getOperatingPreferences().then(preferences => {
      if (!current) return;
      const view = preferences['overview-view'];
      if (['graph', 'list', 'projects'].includes(view) && !changedOperatingPreferences.current.has('overview-view')) {
        setOverviewView(view);
        if (view === 'projects') setProjectOverviewVisited(true);
      }
      const filter = preferences['desk-task-filter'];
      if (['attention', 'running', 'done'].includes(filter) && !changedOperatingPreferences.current.has('desk-task-filter')) setDeskFilter(filter);
    }, () => {});
    return () => { current = false; };
  }, [adapter]);
  const chooseOverviewView = (next) => {
    if (next === overviewView) return true;
    if (projectProgressDraftDirty && overviewView === 'projects') return false;
    setOverviewView(next);
    saveOverviewView(next);
    saveOperatingPreference('overview-view', next);
    return true;
  };
  const [overviewCardSearch, setOverviewCardSearch] = useState('');
  const [overviewCardScope, setOverviewCardScope] = useState('');
  const [overviewCardAgentId, setOverviewCardAgentId] = useState(null);
  const [overviewScopedSearch, setOverviewScopedSearch] = useState('');
  const [overviewCardJourney, setOverviewCardJourney] = useState(null);
  const overviewGraphControl = useRef(null);
  const overviewListControl = useRef(null);
  const overviewProjectControl = useRef(null);
  const overviewProjectPane = useRef(null);
  const overviewListPane = useRef(null);
  const overviewSupportRef = useRef(null);
  const overviewSupportJump = useRef(null);
  const overviewSupportId = useId();
  const cardOwnerIssueId = useId();
  const archivedFromCardHistory = Boolean(archivedHandoff && cardHistoryOrigin?.cardId === archivedHandoff.cardId);
  const cardHistoryFallbackLabel = cardHistoryOrigin?.tab === 'agentSettings' ? '返回 Agent 名册' : '返回卡片列表';
  const overviewTaskReturnLabel = overviewTaskOrigin?.deskReturnGoal ? '返回任务安排' : overviewTaskOrigin?.deskArchiveFile
    ? overviewTaskOrigin.deskArchiveFile.restoreTaskAction ? '返回任务档案' : '返回协作档案'
    : { patrol: '返回巡查记录', project: '返回项目周期', card: '返回业务卡',
    'card-archive': '返回已归档卡片', 'agent-archive': '返回已归档成员', videoEditing: '返回视频剪辑', desk: '返回交办台' }[overviewTaskOrigin?.section] ?? '返回 CEO 日报';
  useEffect(() => {
    if (activeTab !== 'todo' && overviewTaskOrigin) setOverviewTaskOrigin(null);
  }, [activeTab, overviewTaskOrigin]);
  const [graphAgentJourney, setGraphAgentJourney] = useState(null);
  useEffect(() => {
    if (activeTab !== 'agentSettings' && !readingAgentCardHistory && graphAgentJourney) setGraphAgentJourney(null);
  }, [activeTab, readingAgentCardHistory, graphAgentJourney]);
  const [overviewProjectSearch, setOverviewProjectSearch] = useState('');
  const [projectCycleViews, setProjectCycleViews] = useState({});
  const [githubUpgradeRevision, setGitHubUpgradeRevision] = useState(0);
  const [operatingAttention, setOperatingAttention] = useState([]);
  const [taskAttentionRecords, setTaskAttentionRecords] = useState([]);
  const taskAttentionCandidates = useMemo(() => collectOperationsAttention(workspace, visibleTodoHandoffs)
    .map(({ id, kind, handoffId, sourceRef, startedAt }) => ({ issueId: id, kind, handoffId, sourceRef, openedAt: startedAt })),
  [workspace, visibleTodoHandoffs]);
  const taskAttentionCandidatesKey = JSON.stringify(taskAttentionCandidates);
  const taskAttentionItems = useMemo(() => {
    const known = new Map();
    for (const task of [...(workspace.handoffs ?? []), ...(workspace.overviewHandoffs ?? []), ...visibleTodoHandoffs]) known.set(task.id, task);
    return mergeTaskAttentionRecords(collectOperationsAttention(workspace, visibleTodoHandoffs), taskAttentionRecords, [...known.values()]);
  }, [workspace, visibleTodoHandoffs, taskAttentionRecords]);
  useEffect(() => {
    if (typeof adapter.syncTaskAttentionRecords !== 'function') return undefined;
    let current = true;
    adapter.syncTaskAttentionRecords({ issues: JSON.parse(taskAttentionCandidatesKey) }).then(records => {
      if (current) setTaskAttentionRecords(records);
    }, () => {});
    return () => { current = false; };
  }, [adapter, taskAttentionCandidatesKey]);
  const [operatingFocus, setOperatingFocus] = useState(null);
  const refreshOperatingAttention = useCallback(() => {
    if (typeof adapter.listOperatingSourceAttention !== 'function') return;
    void adapter.listOperatingSourceAttention().then(items => setOperatingAttention(items.map(sourceAttentionSummary)), () => {});
  }, [adapter]);
  useEffect(() => { if (activeTab === 'desk' || activeTab === 'overview') refreshOperatingAttention(); },
    [activeTab, refreshOperatingAttention]);
  const updateGitHubUpgradeStatus = (handoffId, status) => {
    const update = (list) => list.map(task => task.id === handoffId ? { ...task, githubUpgradeStatus: status } : task);
    setWorkspace(old => ({ ...old, handoffs: update(old.handoffs),
      ...(old.overviewHandoffs ? { overviewHandoffs: update(old.overviewHandoffs) } : {}) }));
    setGitHubUpgradeRevision(revision => revision + 1);
  };
  const [overviewTaskReturn, setOverviewTaskReturn] = useState(null);
  const isProjectPilotHandoff = (handoff) => workspace.projectPilotCapability
    && handoff?.cardId === workspace.projectPilotCapability.cardId
    && handoff?.agentId === workspace.projectPilotCapability.agentId;
  const osActionProposalFor = (handoff) => (workspace.osActionProposals ?? []).find((proposal) => proposal.childHandoffId === handoff?.id) ?? null;
  const executionStatus = (status, handoff) => osActionProposalFor(handoff)
    ? ({ proposed: '待Owner确认本机动作', approved: '本机动作已批准，待启动', running: '本机动作执行中', completed: '本机动作已完成', failed: '本机动作失败', unknown: '本机动作状态待核实', revoked: '本机动作已撤回' })[osActionProposalFor(handoff).status] ?? '本机动作待处理'
    : isProjectPilotHandoff(handoff)
    ? status === 'pending' ? '可生成合成结果' : status === 'completed' ? '合成结果已保存' : formatExecutionStatus(status, handoff)
    : nativeTextCompletionDisclosure(handoff, workspace.nativeTextAuthorizations ?? [], workspace.executionPermissionRequests ?? [])
      ?? (status === 'pending' && isUnstartedHandoffExecution(handoff) ? (() => {
      const nativeAuthorization = (workspace.nativeTextAuthorizations ?? []).find((item) => item.handoffId === handoff.id && item.status === 'active');
      const pendingActions = (workspace.executionPermissionRequests ?? []).some((item) => item.handoffId === handoff.id && item.status === 'recorded_unverified');
      if (nativeAuthorization) return workspace.nativeTextExecutionReadiness?.ready === true
        ? pendingActions ? '文本任务已授权，启动前复核；其他动作待审批' : '文本任务已授权，启动前复核'
        : '文本任务已授权；执行环境尚未就绪';
      return pendingActions ? '待文本授权 / 其他动作待审批' : '待文本授权';
    })() : formatExecutionStatus(status, handoff));
  const overviewExecutionStatus = (status, handoff) => {
    if (handoff?.githubUpgradeStatus) return GITHUB_UPGRADE_STATUS[handoff.githubUpgradeStatus];
    const displayStatus = statusForTask(handoff);
    if (displayStatus === 'awaiting_acceptance') return '待用户终验';
    if (displayStatus === 'completed' && handoff.execution?.status === 'pending') return '工作流已完成';
    return executionStatus(status, handoff);
  };
  const cardExecutionStatus = (status, handoff) => !handoff?.githubUpgradeStatus && statusForCardTask(handoff) === 'workflow_followup'
    ? activeWorkflowStepLabel(activeWorkflowByTask.get(handoff.id)) ?? overviewExecutionStatus(status, handoff)
    : overviewExecutionStatus(status, handoff);

  const updateReviewDraftDirty = (handoffId, dirty) => setReviewDraftHandoffIds((old) => {
    const next = new Set(old);
    if (dirty) next.add(handoffId);
    else next.delete(handoffId);
    return next;
  });

  const updateExecutionPermissionDraftDirty = (handoffId, dirty) => setExecutionPermissionDraftHandoffIds((old) => {
    const next = new Set(old);
    if (dirty) next.add(handoffId);
    else next.delete(handoffId);
    return next;
  });

  useEffect(() => {
    if (!selectedId && !editingCard) return;
    const panel = detailRef.current;
    if (!panel) return;
    const bounds = panel.getBoundingClientRect();
    if (bounds.top > window.innerHeight || bounds.bottom < 0) panel.scrollIntoView({ block: 'start', behavior: 'auto' });
    if (editingCard) panel.querySelector('[data-card-editor-focus]')?.focus();
  }, [selectedId, editingCard, needsFullWorkspace, cardAssignmentOnly]);

  useEffect(() => {
    if (cardCancelConfirm) keepEditingCardRef.current?.focus();
  }, [cardCancelConfirm]);

  useEffect(() => {
    if (archivedHandoff) archivedHandoffRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' });
  }, [archivedHandoff]);

  useEffect(() => {
    if (activeTab === 'todo' && composerOpen && !editingCard) composerRef.current?.querySelector('textarea')?.focus();
  }, [activeTab, composerOpen, needsFullWorkspace, editingCard]);

  useEffect(() => {
    const target = cardFocusTarget.current;
    if (!target || busy || needsFullWorkspace || (target === 'composer' && todoBusy)) return;
    if (editingCard) {
      const selector = { metric: '.metric-form input', agent: '.agent-edit input', newAgent: '.agent-form input', assignment: '[data-card-editor-focus]', owner: '[data-card-editor-owner]' }[target];
      const field = selector && detailRef.current?.querySelector(selector);
      const settings = field?.closest('.guided-card-settings');
      if (settings) settings.open = true;
      if (field?.getClientRects().length) {
        cardFocusTarget.current = null;
        revealTaskControl(field, detailRef.current, 'nearest');
      }
      return;
    }
    if (target === 'composer' && (!composerOpen || activeTab !== 'todo')) {
      cardFocusTarget.current = null;
      return;
    }
    const control = target === 'composer' ? composerRef.current?.querySelector('textarea') : cardDetailHeadingRef.current;
    if (!control || control.disabled) return;
    cardFocusTarget.current = null;
    control.focus();
  }, [activeTab, composerOpen, busy, todoBusy, editingCard, needsFullWorkspace, selectedId, draft, metricOpen, agentOpen, editingAgentId, graphAgentJourney?.showCard]);

  useEffect(() => {
    if (!inlineAgentReturnFocus.current || editingAgentId) return;
    inlineAgentReturnFocus.current = false;
    const panel = detailRef.current;
    const target = panel?.querySelector('[data-inline-agent-edit]') ?? panel?.querySelector('[data-inline-agent-section]');
    revealTaskControl(target, panel, 'nearest');
  }, [editingAgentId]);

  useEffect(() => {
    if (activeTab !== 'todo') { todoEntryFocus.current = null; return; }
    if (!todoEntryFocus.current) return;
    const results = todoResultsRef.current;
    const target = todoEntryFocus.current === 'search' ? results?.closest('.todo-page')
      ?.querySelector('.todo-toolbar input[type="search"]') : results;
    if (!target) return;
    todoEntryFocus.current = null;
    revealTaskControl(target, null, 'nearest');
  }, [activeTab, needsFullWorkspace, canUseTodoOverview, deskTargetId, todoHandoffs.length, workspace.unreadableHandoffs.length]);

  useEffect(() => {
    if (!ceoSavedTargetId) return;
    if (['desk', 'overview'].includes(activeTab) && focusCeoGoalReceipt.current) {
      focusCeoGoalReceipt.current = false;
      ceoGoalReceiptButton.current?.focus();
    }
    if (activeTab !== 'todo' || todoBusy) return;
    const target = document.getElementById(`unassigned-target-${ceoSavedTargetId}`);
    const next = target?.querySelector('[data-ceo-plan-heading]')
      ?? target?.querySelector('[data-unassigned-target-next="handoff"]:not(:disabled)')
      ?? target?.querySelector('.unassigned-ceo-next button:not(:disabled)')
      ?? (deskTargetId && target?.querySelector('[data-unassigned-target-next="new-card"]:not(:disabled)'))
      ?? target?.querySelector('select:not(:disabled)') ?? target?.querySelector('.unassigned-target-goal');
    if (!next) return;
    revealSavedTargetControl(next);
    setCeoSavedTargetId(null);
  }, [activeTab, ceoSavedTargetId, deskTargetId, needsFullWorkspace, todoBusy, workspace.unassignedTargets]);

  useEffect(() => {
    if (todoBusy || editingCard || !unassignedTargetFocus.current) return;
    const { targetId, action } = unassignedTargetFocus.current;
    unassignedTargetFocus.current = null;
    if (activeTab !== 'todo') return;
    const row = document.getElementById(`unassigned-target-${targetId}`);
    const next = action === 'saved' ? row?.querySelector('.unassigned-target-goal')
      : row?.querySelector(`[data-unassigned-target-next="${action}"]:not(:disabled)`) ?? row?.querySelector('select');
    revealSavedTargetControl(next);
  }, [activeTab, editingCard, todoBusy, unassignedTargetFeedback]);

  const editingManagedAgentId = agentManagementDraft?.id;
  useEffect(() => {
    if (activeTab !== 'agentSettings' || needsFullWorkspace || editingManagedAgentId === undefined) return;
    const editor = document.querySelector('.agent-management-editor');
    editor?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    editor?.querySelector('input')?.focus({ preventScroll: true });
  }, [activeTab, needsFullWorkspace, editingManagedAgentId]);

  workspaceRef.current = workspace;
  selectedIdRef.current = selectedId;

  const reload = async (keepSelection = true, read = () => adapter.getWorkspace(), isCurrent = () => true, deferArchiveWhile = null) => {
    const archiveSequence = ++archiveBindingSequence.current;
    const next = await read();
    if (!isCurrent()) return false;
    if (!Array.isArray(next?.cards) || !Array.isArray(next?.agents) || !Array.isArray(next?.handoffs)) {
      throw new Error('工作台返回的记录不完整。');
    }
    const readArchiveBindingId = async () => {
      let bindingId = null;
      let root = null;
      let unavailable = false;
      let status = 'loaded';
      try {
        if (!next.projectPilotCapability && typeof adapter.getArchiveLocation === 'function') {
          const location = await readWithDeadline(() => adapter.getArchiveLocation());
          bindingId = location?.bindingId ?? null;
          root = location?.root ?? null;
          unavailable = Boolean(root && (location.identityValid === false || location.accessDenied === true));
        }
      } catch (reason) {
        status = reason?.name === 'TimeoutError' ? 'timeout' : 'failed';
      }
      const current = deferArchiveWhile ? deferArchiveWhile() : isCurrent();
      if (current && archiveSequence === archiveBindingSequence.current) setArchiveBindingRead({ adapter, status, bindingId, root, unavailable });
      return bindingId;
    };
    if (archiveSequence === archiveBindingSequence.current) setArchiveBindingRead({ adapter, status: 'loading' });
    const archiveBindingId = deferArchiveWhile ? null : await readArchiveBindingId();
    if (!isCurrent()) return false;
    setWorkspace((old) => workspaceWithDefaults({
      ...next, archiveBindingId: archiveSequence === archiveBindingSequence.current ? archiveBindingId : old.archiveBindingId,
    }));
    const nextId = keepSelection && next.cards.some((card) => card.id === selectedId) ? selectedId : null;
    setSelectedId(nextId);
    selectedIdRef.current = nextId;
    setDraft(next.cards.find((card) => card.id === nextId) ?? emptyCard());
    if (deferArchiveWhile) void readArchiveBindingId().then((bindingId) => {
      if (!deferArchiveWhile() || archiveSequence !== archiveBindingSequence.current) return;
      setWorkspace((old) => deferArchiveWhile() && archiveSequence === archiveBindingSequence.current && old.archiveBindingId !== bindingId
        ? { ...old, archiveBindingId: bindingId } : old);
    });
    return true;
  };

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const epoch = writeEpochRef.current;
    const isCurrent = () => active && writeEpochRef.current === epoch;
    setWorkspaceBootPending(true);
    setWorkspaceBootError(null);
    setWorkspaceBootSlow(false);
    latestWorkspaceRead.current = null;
    setRefreshStatus(null);
    setManualRefresh(null);
    const slow = setTimeout(() => { if (isCurrent()) setWorkspaceBootSlow(true); }, WORKSPACE_READ_SLOW_MS);
    const read = () => useOverviewRead ? adapter.getWorkspaceOverview(undefined, includeCatalogRef.current) : adapter.getWorkspace();
    reload(true, () => readWithDeadline(read, controller), isCurrent, () => active)
      .then((applied) => { if (applied && isCurrent()) latestWorkspaceRead.current = new Date(); })
      .catch((reason) => {
        if (isCurrent()) setWorkspaceBootError({ message: messageOf(reason) || '暂时无法连接工作台', timedOut: reason?.name === 'TimeoutError' });
      })
      .finally(() => { clearTimeout(slow); if (active) setWorkspaceBootPending(false); });
    return () => { active = false; clearTimeout(slow); controller.abort(); };
  }, [adapter, useOverviewRead, workspaceBootAttempt]);

  useEffect(() => {
    const origin = workspaceRetryOrigin.current;
    if (!origin || workspaceBootPending) return;
    workspaceRetryOrigin.current = null;
    if (document.activeElement !== origin && document.activeElement !== document.body) return;
    (workspaceBootError ? workspaceRetryButton.current : overviewCreateButton.current)?.focus();
  }, [workspaceBootPending, workspaceBootError]);

  useEffect(() => {
    if (!needsFullWorkspace) return;
    let active = true;
    const controller = new AbortController();
    const epoch = writeEpochRef.current;
    setWorkspaceReadError(null);
    setWorkspaceReadSlow(false);
    const slow = setTimeout(() => setWorkspaceReadSlow(true), WORKSPACE_READ_SLOW_MS);
    const needsOnlyAgentCatalog = needsAgentCatalog && !needsTaskScope;
    const readCatalog = needsOnlyAgentCatalog && typeof adapter.getOrganizationCatalog === 'function';
    const catalogOnlyOverview = needsOnlyAgentCatalog && detailCardId === undefined;
    const current = workspaceRef.current;
    const taskIds = detailCardId !== undefined && current.detailCardId === detailCardId ? current.handoffs.map(task => task.id) : [];
    if (detailCardId !== undefined && selectedHandoffId && !taskIds.includes(selectedHandoffId)) taskIds.push(selectedHandoffId);
    const read = () => readCatalog ? adapter.getOrganizationCatalog() : catalogOnlyOverview ? adapter.getWorkspaceOverview()
      : detailCardId === undefined ? adapter.getWorkspace() : readTaskHistory(detailCardId, taskIds);
    readWithDeadline(read, controller).then((next) => {
      if (!active) return;
      if (!readCatalog && !catalogOnlyOverview && !hasWorkspaceHistory(next, detailCardId)) throw new Error('完整任务记录不可用。');
      const catalog = readCatalog ? next : next?.organizationCatalog;
      if (needsAgentCatalog && (!Array.isArray(catalog?.positions) || !Array.isArray(catalog?.skills))) {
        throw new Error('岗位与技能目录暂不可用。');
      }
      if (writeEpochRef.current !== epoch) {
        setWorkspaceReadError({ message: '工作区已变化，请重新读取。' });
        return;
      }
      writeEpochRef.current += 1;
      if (readCatalog) {
        setWorkspace((old) => ({ ...old, organizationCatalog: catalog }));
        return;
      }
      setWorkspace((old) => old.detailCardId !== undefined || Array.isArray(old.overviewHandoffs)
        ? workspaceWithDefaults({ ...next, archiveBindingId: next.archiveBindingId ?? old.archiveBindingId })
        : old);
    }).catch((reason) => {
      if (active) setWorkspaceReadError({ message: messageOf(reason), timedOut: reason?.name === 'TimeoutError' });
    }).finally(() => clearTimeout(slow));
    return () => { active = false; clearTimeout(slow); controller.abort(); };
  }, [adapter, detailCardId, selectedHandoffId, needsFullWorkspace, needsTaskScope, needsAgentCatalog, readTaskHistory, workspaceReadRetry]);

  useEffect(() => {
    const origin = scopedRetryOrigin.current;
    if (!origin) return;
    if (!sameScopedRead) {
      scopedRetryOrigin.current = null;
      return;
    }
    if (needsFullWorkspace) return;
    scopedRetryOrigin.current = null;
    if (document.activeElement === origin.element || document.activeElement === document.body) {
      workbenchNav.current?.querySelector('[aria-current="page"]')?.focus();
    }
  }, [sameScopedRead, needsFullWorkspace]);

  useEffect(() => {
    setTaskOpenFeedback(null);
    return () => {
      taskOpenAttempt.current?.abort();
      taskOpenAttempt.current = null;
    };
  }, [adapter]);

  useEffect(() => {
    const notice = taskOpenNotice.current;
    if (!taskOpenFeedback || !notice) return;
    const active = document.activeElement;
    if (active === document.body || active === taskOpenFeedback.options.returnOrigin?.element || notice.contains(active)) {
      const control = notice.querySelector('button');
      if (detailRef.current?.contains(notice) && taskOpenFeedback.sourceTaskId) {
        revealTaskControl(control, detailRef.current, 'start', notice);
      } else control?.focus();
    }
  }, [taskOpenFeedback]);

  useEffect(() => {
    taskSectionOrigins.current = {};
    setTaskHistoryExpanded(false);
  }, [selectedHandoffId]);

  // 按当前任务的执行状态只读刷新。旧 Host 仍走原工作区入口。
  // 预览模式不连 Host，因此不建轮询。
  useEffect(() => {
    if (preview) return undefined;
    const controller = createAutoRefresh({
      loadWorkspace: () => {
        const current = workspaceRef.current;
        const revision = current.workspaceRevision;
        const currentIsOverview = Array.isArray(current.overviewHandoffs);
        if (current.detailCardId !== undefined && current.detailCardId === detailCardIdRef.current) {
          if (Array.isArray(current.detailHandoffIds)) {
            const ids = current.handoffs.filter(task => task.cardId === current.detailCardId).map(task => task.id);
            return adapter.getWorkspaceTaskHistory(current.detailCardId, ids, revision, includeCatalogRef.current, current);
          }
          return adapter.getWorkspaceDetail(current.detailCardId, revision, includeCatalogRef.current);
        }
        if ((currentIsOverview || useOverviewForTabRef.current) && typeof adapter.getWorkspaceOverview === 'function') {
          return adapter.getWorkspaceOverview(currentIsOverview && current.detailCardId === undefined ? revision : undefined, includeCatalogRef.current, current);
        }
        return revision && typeof adapter.getWorkspaceRefresh === 'function'
          ? adapter.getWorkspaceRefresh(revision) : adapter.getWorkspace();
      },
      isPaused: () => busyRef.current || !pageIsVisible(),
      // A poll started before a history entry was loaded has an older set of task bodies.
      getWriteEpoch: () => writeEpochRef.current + historyMergeEpoch.current,
      onSync: (next) => {
        const canApply = (current) => {
          if (adapter.scopedOrganizationCatalog === true && includeCatalogRef.current && next?.unchanged !== true
            && !next?.organizationCatalog) return false;
          if (next?.detailCardId !== undefined) return hasWorkspaceHistory(next, detailCardIdRef.current);
          if (!Array.isArray(next?.overviewHandoffs)) return true;
          if (current.detailCardId !== undefined && detailCardIdRef.current !== undefined) return false;
          return Array.isArray(current.overviewHandoffs) || useOverviewForTabRef.current;
        };
        if (!canApply(workspaceRef.current)) return;
        const confirmRead = () => {
          latestWorkspaceRead.current = new Date();
          setRefreshStatus(null);
          setManualRefresh((old) => old?.status === 'failed' ? null : old);
        };
        if (next?.unchanged === true) {
          confirmRead();
          return;
        }
        const merged = mergeAutoRefresh(
          { workspace: workspaceRef.current, selectedId: selectedIdRef.current },
          next,
        );
        if (!merged.changed) return;
        setWorkspace((old) => !canApply(old) ? old
          : workspaceWithDefaults({ ...merged.workspace, archiveBindingId: merged.workspace.archiveBindingId ?? old.archiveBindingId }));
        // 使用函数式更新，并在应用时读取当前卡片，避免覆盖新输入或把迟到指标串到另一张卡片。
        setDraft((old) => mergeAutoRefresh(
          { selectedId: selectedIdRef.current, draft: old },
          next,
        ).draft);
        confirmRead();
      },
      onError: (text) => setRefreshStatus({ text, lastRead: latestWorkspaceRead.current }),
    });
    autoRefreshRef.current = controller;
    return () => {
      autoRefreshRef.current = null;
      controller.dispose();
    };
  }, [adapter, preview]);

  const pollInterval = useMemo(() => getAutoRefreshInterval({ workspace, preview }), [workspace, preview]);
  useEffect(() => {
    const controller = autoRefreshRef.current;
    const becameVisible = pageVisible && !wasPageVisible.current;
    wasPageVisible.current = pageVisible;
    if (!controller) return;
    if (!pageVisible || pollInterval === null) {
      controller.stop();
      return;
    }
    controller.start(pollInterval);
    if (becameVisible) void controller.tick();
    if (pollInterval !== PARKED_POLL_INTERVAL_MS) return;

    const refreshOnFocus = () => { void controller.tick(); };
    window.addEventListener('focus', refreshOnFocus);
    return () => window.removeEventListener('focus', refreshOnFocus);
  }, [pollInterval, pageVisible, preview, adapter]);

  const parkedAuthorizationExpiry = pageVisible && pollInterval === PARKED_POLL_INTERVAL_MS ? workspace.workspaceAuthorizationExpiresAt : null;
  useEffect(() => {
    const controller = autoRefreshRef.current;
    if (!controller || busy || !Number.isSafeInteger(parkedAuthorizationExpiry)) return;
    let cancelled = false;
    let timer;
    function scheduleExpiryCheck(delay) {
      timer = setTimeout(async () => {
        if (cancelled) return;
        // 到期前发起的请求可能已经读了旧授权。沿用活动任务间隔，等该请求结束后再读。
        if (await controller.tick() === 'in-flight' && !cancelled) scheduleExpiryCheck(DEFAULT_POLL_INTERVAL_MS);
      }, delay);
    }
    scheduleExpiryCheck(Math.max(0, Math.min(parkedAuthorizationExpiry - Date.now(), 2_147_483_647)));
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [parkedAuthorizationExpiry, adapter, busy]);


  const selectedCard = useMemo(() => workspace.cards.find((card) => card.id === selectedId) ?? null, [workspace.cards, selectedId]);
  const { archiveBindingId } = workspace;
  const canReadArchiveSources = (preview || workspace.archiveWorkspaceCapability === true) && typeof adapter.listArchiveCardSources === 'function';
  const archiveSourceRead = selectedArchiveSources?.adapter === adapter && selectedArchiveSources.cardId === selectedId
    && selectedArchiveSources.bindingId === archiveBindingId ? selectedArchiveSources : null;
  const archiveBindingStatus = archiveBindingRead?.adapter === adapter ? archiveBindingRead.status : 'loading';
  const deskArchiveState = archiveBindingStatus === 'loaded'
    ? archiveBindingRead?.unavailable ? 'unavailable' : archiveBindingId ? 'ready' : 'unbound'
    : archiveBindingStatus === 'loading' ? 'loading' : 'failed';
  const deskArchiveFolder = deskArchiveState === 'ready' && archiveBindingRead.bindingId === archiveBindingId
    && typeof archiveBindingRead.root === 'string' ? archiveBindingRead.root.split(/[\\/]/u).filter(Boolean).at(-1) : null;
  const recoveredDeskArchive = deskArchiveState === 'ready' && recoveredArchive?.adapter === adapter
    && recoveredArchive.bindingId === archiveBindingId ? recoveredArchive : null;
  useEffect(() => {
    if (activeTab !== 'desk' || deskArchiveState !== 'ready' || shownArchiveReceipt.current === archiveBindingId
      || typeof adapter.getPersonalArchiveCreateReceipt !== 'function') return;
    const controller = new AbortController();
    readWithDeadline(() => adapter.getPersonalArchiveCreateReceipt(), controller).then(receipt => {
      if (!controller.signal.aborted && receipt?.status === 'saved' && receipt.bindingId === archiveBindingId
        && shownArchiveReceipt.current !== archiveBindingId) setRecoveredArchive({ ...receipt, adapter });
    }).catch(() => {});
    return () => controller.abort();
  }, [activeTab, adapter, archiveBindingId, deskArchiveState]);
  const archiveSourceStatus = archiveBindingId ? archiveSourceRead?.status ?? 'loading'
    : { loading: 'checking', failed: 'bindingFailed', timeout: 'bindingTimeout', loaded: 'unbound' }[archiveBindingStatus];
  const archiveSources = archiveSourceRead?.items ?? [];
  const projectStatusSources = archiveSources.filter((source) => source.label === '当前状态');
  const projectStatusSource = archiveSourceStatus === 'loaded' && projectStatusSources.length === 1 ? projectStatusSources[0] : null;
  useEffect(() => {
    const target = archiveCardReturnFocus.current;
    if (!target || activeTab !== target.tab || needsFullWorkspace) return;
    archiveCardReturnFocus.current = null;
    const control = detailRef.current?.querySelector(target.selector);
    revealTaskControl(control?.getClientRects().length ? control : cardDetailHeadingRef.current, detailRef.current, 'nearest');
  }, [activeTab, needsFullWorkspace]);
  useEffect(() => {
    if (!canReadArchiveSources || !archiveBindingId || !selectedId) { setSelectedArchiveSources(null); return; }
    const scope = { adapter, cardId: selectedId, bindingId: archiveBindingId };
    setSelectedArchiveSources({ ...scope, status: 'loading', items: [] });
    return readCardDetail(async () => {
      const sources = await adapter.listArchiveCardSources(selectedId, archiveBindingId);
      if (!Array.isArray(sources) || sources.some((source) =>
        typeof source?.relativePath !== 'string' || (source.label != null && typeof source.label !== 'string'))) {
        throw new Error('invalid-card-archive-sources');
      }
      return sources;
    }, (result) => setSelectedArchiveSources({ ...scope, ...result }));
  }, [adapter, canReadArchiveSources, selectedId, archiveBindingId, archiveSourcesRefreshNonce]);
  useEffect(() => { metricCreateRequest.current = null; }, [selectedId]);
  const canReadCardLinks = typeof adapter.listCardLinks === 'function';
  const cardLinksRead = cardLinksState.adapter === adapter && cardLinksState.cardId === selectedId ? cardLinksState : null;
  const cardLinks = cardLinksRead?.links ?? [];
  const cardLinksStatus = cardLinksRead?.status ?? 'loading';
  useEffect(() => {
    setRelatedCardId('');
    const scope = { adapter, cardId: selectedId };
    setCardLinksState({ ...scope, links: [], status: 'loading' });
    if (!selectedId || !canReadCardLinks) return;
    return readCardDetail(async () => {
      const result = await adapter.listCardLinks(selectedId);
      if (!Array.isArray(result?.links) || result.links.some((link) =>
        typeof link?.cardId !== 'string' || typeof link.relatedCardId !== 'string')) {
        throw new Error('invalid-card-links');
      }
      return result.links;
    }, ({ items, status }) => setCardLinksState({ ...scope, links: items, status }));
  }, [adapter, selectedId, canReadCardLinks, cardLinksReadRetry]);
  const taskHistory = Array.isArray(workspace.detailHandoffIds) ? todoHandoffs : workspace.handoffs;
  const selectedHandoffs = useMemo(() => selectedId ? handoffsForCard(taskHistory, selectedId)
    : activeTab === 'todo' ? taskHistory.filter((item) => item.cardId === null && item.snapshot?.purpose === 'query')
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)) : [], [taskHistory, selectedId, activeTab]);
  const historyLimit = handoffHistoryPage?.cardId === selectedId ? handoffHistoryPage.limit : HANDOFF_HISTORY_BATCH_SIZE;
  const { visibleHistory, firstHiddenHistoryIndex } = useMemo(() => {
    if (selectedHandoffs.length <= historyLimit) return { visibleHistory: selectedHandoffs, firstHiddenHistoryIndex: -1 };
    let firstHidden = -1;
    const visible = selectedHandoffs.filter(({ id }, index) => {
      if (index < historyLimit || id === selectedHandoffId || id === focusedHistoryId || openedHandoffDetailIds.has(id)) return true;
      if (firstHidden === -1) firstHidden = index;
      return false;
    });
    return { visibleHistory: visible, firstHiddenHistoryIndex: firstHidden };
  }, [selectedHandoffs, historyLimit, selectedHandoffId, focusedHistoryId, openedHandoffDetailIds]);
  const loadMoreHandoffHistory = () => {
    const next = selectedHandoffs[firstHiddenHistoryIndex];
    if (!next) return;
    nextHistoryFocus.current = { id: next.id, cardId: selectedId };
    setHandoffHistoryPage({ cardId: selectedId, limit: firstHiddenHistoryIndex + HANDOFF_HISTORY_BATCH_SIZE });
  };
  const overviewGroups = useMemo(() => groupCardsByAgent(workspace.cards, workspace.agents, overviewHandoffs), [workspace.cards, workspace.agents, overviewHandoffs]);
  const guidedTarget = activeTab === 'todo' && !composerOpen && !selectedHandoffId && !archivedHandoff && deskTargetId
    ? workspace.unassignedTargets.find(item => item.id === deskTargetId) : null;
  const guidedCardSetup = Boolean(guidedTarget) && !cardAssignmentOnly;
  const creatingHandoffCard = creatingComposerCard || guidedCardSetup;
  const draftProject = (draft.projectName ?? '').trim();
  const availableAgents = workspace.agents.filter((agent) => canAssignCardAgent(agent, draftProject));
  const draftOwnerUnavailable = Boolean(draft.responsibleAgentId && !availableAgents.some((agent) => agent.id === draft.responsibleAgentId));
  const cardDirty = selectedCard ? (
    draft.title !== selectedCard.title ||
    (draft.projectName || '') !== (selectedCard.projectName || '') ||
    (draft.groupName || '') !== (selectedCard.groupName || '') ||
    (draft.responsibleAgentId || null) !== (selectedCard.responsibleAgentId || null) ||
    (draft.description || '') !== (selectedCard.description || '')
  ) : Boolean(draft.title || draft.projectName || draft.groupName || draft.responsibleAgentId || draft.description);
  const metricDirty = Boolean(metricDraft.name || metricDraft.value || metricDraft.unit || metricDraft.period || metricDraft.sourceLabel);
  const activeMetricConflict = metricConflict && metricConflict.metricId === (metricDraft.id ?? (metricCreateRequest.current?.cardId === selectedId ? metricCreateRequest.current.id : null)) ? metricConflict : null;
  const editingAgent = workspace.agents.find((agent) => agent.id === editingAgentId);
  const agentEditDirty = Boolean(editingAgent && (editingAgentDraft.name !== editingAgent.name || editingAgentDraft.description !== (editingAgent.description ?? '')));
  const agentDraftDirty = Boolean(agentDraft.name || agentDraft.description);
  const cardAgentDraftDirty = agentEditDirty || agentDraftDirty;
  const cardHasRelatedDraft = metricDirty || cardAgentDraftDirty;
  const linkNewCardToTarget = guidedCardSetup && !selectedCard && !cardHasRelatedDraft
    && !guidedTarget.cardId && !guidedTarget.handoffId && typeof adapter.updateUnassignedTargetCard === 'function';
  const cardNeedsSave = !selectedCard || cardDirty;
  const agentModelDraftStatus = Object.values(agentModelDrafts).includes('saving') ? 'saving' : agentModelDrafts.dsh || agentModelDrafts.local;
  useEffect(() => {
    setError((previous) => Object.values(AGENT_MODEL_NAVIGATION_MESSAGE).includes(previous)
      ? AGENT_MODEL_NAVIGATION_MESSAGE[agentModelDraftStatus] ?? '' : previous);
  }, [agentModelDraftStatus]);
  const managedAgentDirty = Boolean(agentModelDraftStatus) || agentManagementDraftDirty(agentManagementDraft, workspace.agents);
  const reviewDraftDirty = reviewDraftHandoffIds.size > 0;
  const executionPermissionDraftDirty = executionPermissionDraftHandoffIds.size > 0;
  const temporaryAssignmentDirty = Boolean(temporaryAssignmentDraft.agentId || temporaryAssignmentDraft.reason);
  const composerHasDraft = Boolean(goal.trim()) || temporaryAssignmentDirty;
  const modelTrialDraftDirty = Object.values(modelTrialDraft).some(Boolean);
  const hasOtherDraft = Boolean(activeRecordSave) || cardDirty || cardReferenceDirty || metricDirty || agentEditDirty || agentDraftDirty || managedAgentDirty || catalogDraftDirty || projectProgressDraftDirty || reviewDraftDirty || executionPermissionDraftDirty || modelTrialDraftDirty;
  const hasNonGoalDraft = hasOtherDraft || temporaryAssignmentDirty;
  const hasUnsavedDraft = hasOtherDraft || composerHasDraft;
  const recordEditingLocked = busy || Boolean(activeRecordSave);
  useEffect(() => {
    const pending = recordSaveFocus.current;
    if (!pending || busy) return;
    recordSaveFocus.current = null;
    const document = pending.control.ownerDocument;
    if (document.activeElement !== pending.control && document.activeElement !== document.body) return;
    const control = detailRef.current?.querySelector(pending.selector);
    if (control) revealTaskControl(control, detailRef.current, 'nearest');
  }, [busy, activeRecordSave, activeMetricConflict]);
  const canSaveUnassignedTarget = typeof adapter.saveUnassignedTarget === 'function'
    && ((!preview && workspace.unassignedTargetHandoffCapability === true) || (preview && adapter.persistentPreview === true));
  const companyHierarchyEnabled = preview || workspace.companyRolesCapability === true;

  useEffect(() => {
    const focus = nextHistoryFocus.current;
    if (!focus) return;
    nextHistoryFocus.current = null;
    if (focus.cardId === selectedId) {
      const summary = handoffRefs.current.get(focus.id)?.querySelector(':scope > summary');
      revealTaskControl(summary, detailRef.current, 'nearest');
    }
  }, [visibleHistory, selectedId]);

  useEffect(() => {
    if (!selectedHandoffId || activeTab === 'todo') return;
    const handoff = workspace.handoffs.find((item) => item.id === selectedHandoffId);
    if (!selectedCard && handoff?.cardId !== null) return;
    const details = handoffRefs.current.get(selectedHandoffId);
    if (!details) return;
    details.open = true;
    details.scrollIntoView({ block: 'nearest', behavior: 'auto' });
  }, [selectedHandoffId, selectedId, activeTab, selectedCard, workspace.handoffs]);

  useEffect(() => {
    if (!handoffFocusRequest || needsFullWorkspace) return;
    const { handoffId, openDeliverables, openDouyinEvidence, openTaskSection, openMemory, openWorkspace, openRecord, linkedOrigin } = handoffFocusRequest;
    const openTaskRecord = activeTab !== 'todo' || openDeliverables || openDouyinEvidence
      || openTaskSection || openMemory || openWorkspace || openRecord || linkedOrigin;
    const archived = archivedHandoff?.id === handoffId;
    const task = archived ? archivedHandoffRef.current : handoffRefs.current.get(handoffId);
    if (task) {
      if (!archived) {
        if (activeTab === 'todo' && !hasUnsavedDraft) {
          for (const [otherId, row] of handoffRefs.current) if (otherId !== handoffId && row.open) row.open = false;
        }
        if (openTaskRecord) task.open = true;
      }
      const requestedSection = openTaskSection && document.getElementById(`task-diagnostic-${openTaskSection}-${handoffId}`);
      const section = openDouyinEvidence ? task.querySelector('details.douyin-handoff-evidence')
        : openDeliverables ? task.querySelector('details.task-deliverables')
        : openWorkspace ? task.querySelector('details.task-workspace-binding')
        : openMemory ? task.querySelector('.task-memory-manifest > details')
        : requestedSection && task.contains(requestedSection) ? requestedSection : null;
      if (section?.tagName === 'DETAILS') section.open = true;
      const fileHeading = openDeliverables === 'files' ? section?.querySelector('.task-artifact-review > h4') : null;
      const ceoTarget = ceoTargetsByHandoff.get(handoffId);
      const authorizationHeading = openTaskSection === 'workflow' && ceoAuthorizationPending(ceoTarget)
        ? section?.querySelector(':scope > h4') : null;
      const sectionControl = fileHeading ?? section?.querySelector(':scope > summary') ?? section;
      const focusTask = () => {
        const technicalHistory = section?.closest('.task-technical-history');
        const atTaskHeading = activeTab === 'todo' && !archived && !openDouyinEvidence && !openDeliverables && !sectionControl;
        const focus = sectionControl ?? (atTaskHeading ? cardDetailHeadingRef.current : null)
          ?? task.querySelector(archived ? 'h2' : 'summary');
        const reveal = () => {
          for (let parent = section?.parentElement; parent && parent !== task; parent = parent.parentElement) {
            if (parent.tagName === 'DETAILS') parent.open = true;
          }
          if (atTaskHeading) {
            focus?.focus({ preventScroll: true });
            detailRef.current?.scrollTo({ top: 0, behavior: 'instant' });
          } else revealTaskControl(focus, archived ? archivedHandoffRef.current : detailRef.current,
            fileHeading || authorizationHeading || (openTaskSection === 'review' && sectionControl) ? 'start' : 'nearest',
            authorizationHeading ?? undefined,
            { withinTaskPane: activeTab === 'todo' && openTaskSection === 'workflow' });
        };
        if (technicalHistory) requestAnimationFrame(reveal);
        else reveal();
      };
      if (linkedOrigin?.element?.getClientRects().length && task.contains(linkedOrigin.element)) {
        restoreDetailOrigin(linkedOrigin, focusTask, () => clearStickyTaskHeaders(linkedOrigin.element, detailRef.current));
      } else focusTask();
    }
    setHandoffFocusRequest(null);
  }, [activeTab, archivedHandoff, handoffFocusRequest, hasUnsavedDraft, needsFullWorkspace]);

  const run = async (action, success, reportError = setError) => {
    if (busyRef.current || workspaceBootPending) return false;
    busyRef.current = true;
    setBusy(true); setError(''); setMessage('');
    // 写操作代号：轮询过程中发生任何写操作，迟到的读结果都会被丢弃。
    writeEpochRef.current += 1;
    try { await action(); if (success) setMessage(success); return true; }
    catch (reason) { reportError(messageOf(reason)); }
    finally { busyRef.current = false; setBusy(false); }
  };

  const finishCardEditing = (card) => {
    const target = activeTab === 'todo' && deskTargetId && workspace.unassignedTargets.find(item => item.id === deskTargetId);
    const returnToComposer = cardAssignmentOnly || creatingComposerCard || target;
    const nextSelectedId = returnToComposer ? null : card.id;
    setSelectedId(nextSelectedId); selectedIdRef.current = nextSelectedId;
    setComposerCardId(card.id);
    setDraft(returnToComposer ? emptyCard() : card);
    setEditingCard(false);
    setCardCancelConfirm(false);
    cardEditBaseline.current = null;
    cardEditorOrigin.current = null;
    setCardAssignmentOnly(false);
    setCreatingComposerCard(false);
    setEditingAgentId(null);
    cardFocusTarget.current = target ? null : returnToComposer ? 'composer' : 'card';
    if (target) {
      if (!cardAssignmentOnly) setUnassignedTargetCardDrafts(old => ({
        ...old, [target.id]: { cardId: card.id, expectedCardId: target.cardId ?? null },
      }));
      unassignedTargetFocus.current = { targetId: target.id, action: cardAssignmentOnly ? 'handoff' : 'confirm-card' };
    }
  };

  const mergeSavedCard = (saved) => {
    setWorkspace((old) => ({
      ...old,
      cards: old.cards.some((card) => card.id === saved.id)
        ? old.cards.map((card) => card.id === saved.id ? saved : card)
        : [...old.cards, saved],
    }));
  };
  const completeCardSave = (saved) => {
    mergeSavedCard(saved);
    if (cardHasRelatedDraft && !cardAssignmentOnly) {
      cardEditBaseline.current = cardBaseline(saved);
      setSelectedId(saved.id); selectedIdRef.current = saved.id;
      setComposerCardId(saved.id);
      setDraft(saved);
      setCardCancelConfirm(false);
      if (metricDirty) setMetricOpen(true);
      if (cardAgentDraftDirty) setAgentOpen(true);
      cardFocusTarget.current = metricDirty ? 'metric' : agentEditDirty ? 'agent' : 'newAgent';
    } else finishCardEditing(saved);
  };

  const saveCard = (event) => {
    if (activeRecordSave || draftOwnerUnavailable) return;
    const fields = buildCardInput(draft);
    if (fields.id && !selectedCard) { setError('原卡片暂不可用。草稿已保留，请重新读取。'); return; }
    const input = fields.id
      ? { ...fields, expectedBaseline: cardEditBaseline.current ?? cardBaseline(selectedCard) }
      : { ...fields, id: globalThis.crypto.randomUUID(), createOnly: true };
    startRecordSave({ adapter, kind: 'card', cardId: input.id, input,
      target: linkNewCardToTarget && !fields.id ? guidedTarget : null }, 'saving', event.currentTarget);
  };

  const saveProjectProgress = async (input, checking) => {
    let result;
    await run(async () => {
      try {
        let current;
        const key = projectProgressKey(input);
        if (checking) {
          const latest = await readWithDeadline(readVisibleWorkspace);
          if (!Array.isArray(latest?.cards) || !Array.isArray(latest.projectProgress)) throw new Error('project-progress-unavailable');
          const registered = Array.isArray(latest.registeredProjectCardIds) ? new Set(latest.registeredProjectCardIds) : null;
          const card = latest.cards.find(card => input.projectCardId
            ? card.id === input.projectCardId && (!registered || registered.has(card.id))
            : card.projectName === input.projectName && !registered?.has(card.id));
          if (!card?.projectName) {
            result = { status: 'unavailable' };
            return;
          }
          current = latest.projectProgress.find(record => projectProgressKey(record) === key) ?? emptyProjectProgress(card.projectName, input.projectCardId);
        } else {
          current = await readWithDeadline(() => adapter.saveProjectProgress(input));
          if (!current?.updatedAt || projectProgressKey(current) !== key) {
            result = { status: 'unknown' };
            return;
          }
        }
        const { draft, conflicts } = reviewProjectProgressEdit(input.baseline, current, input);
        const saved = !conflicts.length && sameProjectProgress(current, draft);
        if (checking || saved) {
          setWorkspace((old) => {
            const progress = (old.projectProgress ?? []).filter(item => projectProgressKey(item) !== key);
            if (current.updatedAt) progress.push(current);
            return { ...old, projectProgress: progress.sort((a, b) => a.projectName.localeCompare(b.projectName)) };
          });
        }
        if (saved) setMessage(checking ? '已核对项目记录' : '项目记录已保存');
        result = saved ? { status: 'saved' } : checking
          ? { status: conflicts.length ? 'resolve' : 'retry', current, conflicts }
          : { status: 'unknown' };
      } catch (reason) {
        const code = messageOf(reason);
        if (checking) result = { status: 'read-failed' };
        else if (code === 'project-not-found') result = { status: 'unavailable' };
        else if (code === 'project-progress-conflict') result = { status: 'conflict' };
        else if (['invalid-check-date', 'invalid-last-progress-date', 'invalid-business-status', 'invalid-project-name', 'owner-required'].includes(code)) result = { status: 'rejected' };
        else result = { status: 'unknown' };
      }
    });
    return result;
  };

  const updateExecutionConcurrency = (maxConcurrent) => run(async () => {
    setScheduleSave({ adapter, status: 'saving' });
    const settings = await adapter.setExecutionConcurrency({ maxConcurrent });
    if (settings?.maxConcurrent !== maxConcurrent) throw new Error('暂未读回相同的调度上限，草稿仍保留。');
    setScheduleDraft(draft => draft?.adapter === adapter && Number(draft.value) === maxConcurrent ? null : draft);
    setWorkspace((old) => ({ ...old, executionSettings: settings }));
    setScheduleSave({ adapter, status: 'saved' });
  }, undefined, () => setScheduleSave({ adapter, status: 'unknown' }));

  const checkOrSaveReviewRequest = async (attempt, checking) => {
    const { input, request, kind } = attempt;
    const handoffId = request?.handoffId ?? input.handoffId;
    const sessionId = request?.sessionId ?? attempt.sessionId;
    const resultDigest = request?.resultDigest ?? input.expectedResultDigest;
    const subject = kind === 'sign' ? '签名验签回执' : kind === 'escalate' ? '转交用户决定的回执' : '本次验收请求';
    let outcome = { status: 'unconfirmed', message: checking ? `暂时无法核对${subject}。可在此重新读取。` : undefined };
    await run(async () => {
      if (!checking) {
        let saved;
        try {
          saved = await readWithDeadline(() => kind === 'sign' ? adapter.submitIndependentReview(input) : adapter.createReviewRequest(input));
        } catch (reason) {
          const message = messageOf(reason);
          if (isStaleReviewError(reason)) {
            outcome = { status: 'stale' };
          } else if (kind === 'sign' && (/\b(?:invalid-review-signature|reviewer-not-trusted)\b/u.test(message) || message.includes('预览不执行签名验真'))) {
            outcome = { status: 'rejected', message: message.includes('reviewer-not-trusted')
              ? 'Host 未信任此复核者。请核对复核者 ID 和已配置的公钥。'
              : message.includes('invalid-review-signature')
                ? 'Host 未通过签名验证。请核对凭证和本次成果。' : '合成预览不登记独立验签。' };
          }
          return;
        }
        if (!reviewSubmissionBindsResult(saved, attempt) || !matchesReviewSubmission(saved, attempt)) return;
        setWorkspace(old => ({ ...old, reviewRequests: mergeReviewRequest(old.reviewRequests ?? [], saved) }));
        outcome = { status: 'saved' };
        return;
      }
      const current = await readWithDeadline(() => readCurrentTaskWorkspace(handoffId));
      const task = current.handoffs.find(item => item.id === handoffId);
      if (!task || !Array.isArray(current.reviewRequests)) return;
      const execution = task.execution;
      if (execution?.status !== 'completed' || execution.sessionId !== sessionId || !execution.result
        || await digestReviewResultInBrowser(task.id, sessionId, execution.result) !== resultDigest) {
        outcome = { status: 'stale' };
        return;
      }
      const saved = current.reviewRequests.find(item => request ? item.id === request.id
        : item.handoffId === handoffId && item.resultBinding !== 'stale');
      if (!saved && !request) {
        outcome = { status: 'pending', message: '本次请求尚未记录。可继续核对，或按原内容重试。' };
        return;
      }
      if (!reviewSubmissionBindsResult(saved, attempt)) {
        outcome = { status: 'unconfirmed', message: '已有请求与本次成果不一致。请核对原任务后重试读取。' };
        return;
      }
      if (request && saved.status === 'pending_review' && saved.risk === 'ordinary' && !saved.escalatedAt && !saved.decidedAt && !saved.decidedBy) {
        outcome = { status: 'pending', message: '本次操作尚未记录。可继续核对，或按原内容重试。' };
        return;
      }
      setWorkspace(old => ({ ...old, reviewRequests: mergeReviewRequest(old.reviewRequests ?? [], saved) }));
      outcome = matchesReviewSubmission(saved, attempt) ? { status: 'saved' }
        : { status: 'changed', message: request ? '验收记录已更新。请查看下方实际回执。' : '已读取另一份验收请求。请查看下方实际记录。' };
    }, undefined, () => {});
    return outcome;
  };

  const decideReviewRequest = async (input, request) => {
    let outcome = { status: 'failed', message: '当前操作未提交。请稍后再试。' };
    await run(async () => {
      let saved;
      try {
        saved = await readWithDeadline(() => adapter.decideReviewRequest(input));
      } catch (reason) {
        outcome = { status: isStaleReviewError(reason) ? 'stale' : 'unconfirmed' };
        return;
      }
      if (!matchesReviewDecision(saved, request, input)) {
        outcome = { status: 'unconfirmed' };
        return;
      }
      setWorkspace((old) => ({ ...old, reviewRequests: mergeReviewRequest(old.reviewRequests ?? [], saved) }));
      outcome = { status: 'saved' };
    });
    return outcome;
  };

  const checkReviewDecision = async (input, request) => {
    let outcome = { status: 'unconfirmed', message: '暂时无法读取本次决定。可在此重试核对。' };
    await run(async () => {
      const current = await readWithDeadline(() => readCurrentTaskWorkspace(request.handoffId));
      const task = current.handoffs.find((item) => item.id === request.handoffId);
      const saved = current.reviewRequests?.find((item) => item.id === input.id);
      if (task && (task.execution?.status !== 'completed' || task.execution.sessionId !== request.sessionId
        || !task.execution.result
        || await digestReviewResultInBrowser(task.id, request.sessionId, task.execution.result) !== request.resultDigest)) {
        outcome = { status: 'stale' };
        return;
      }
      if (!task || !reviewDecisionBindingMatches(saved, request)) {
        outcome = { status: 'unconfirmed', message: '回执与本次决定的任务或成果绑定不一致。请核对原任务后重试读取。' };
        return;
      }
      if (saved.status === 'pending_user' && !saved.decidedAt && !saved.decidedBy) {
        outcome = { status: 'pending', message: '本次决定尚未记录。可继续核对，或按原内容重试。' };
        return;
      }
      if (!['accepted', 'rejected'].includes(saved.status) || saved.decidedBy !== 'owner' || !saved.decidedAt) {
        return;
      }
      setWorkspace((old) => ({ ...old, reviewRequests: mergeReviewRequest(old.reviewRequests ?? [], saved) }));
      outcome = matchesReviewDecision(saved, request, input)
        ? { status: 'saved' }
        : { status: 'changed', message: '已读取当前决定，其内容与本次提交不同。请查看下方回执。' };
    }, undefined, () => {});
    return outcome;
  };

  const readCurrentReviewResult = (source) => run(async () => {
    const current = await readWithDeadline(() => readCurrentTaskWorkspace(source.id));
    const latest = current.handoffs.find(task => task.id === source.id && task.cardId === source.cardId
      && task.requestId === source.requestId);
    if (!latest || !Array.isArray(current.reviewRequests)) throw new Error('当前成果不可用。');
    const reviewRequests = current.reviewRequests.filter(request => request.handoffId === source.id);
    setWorkspace(old => ({ ...old, handoffs: mergeHandoff(old.handoffs, latest),
      reviewRequests: mergeTaskHistoryRecords(old.reviewRequests, reviewRequests, source.id) }));
  }, undefined, () => {});

  const addCard = (event) => {
    if (hasNonGoalDraft) { setError('请先保存或放弃当前草稿，再新建卡片'); return; }
    setTaskOpenFeedback(null);
    const trigger = event?.currentTarget ?? globalThis.document?.activeElement;
    cardEditorOrigin.current = trigger;
    if (activeTab !== 'todo') detailOrigin.current = captureDetailOrigin(trigger);
    setCardCancelConfirm(false); setCardAssignmentOnly(false);
    newCardOwnerSaveRequest.current = null;
    cardEditBaseline.current = null;
    setCreatingComposerCard(activeTab === 'todo' && composerOpen);
    setArchivedHandoff(null);
    setSelectedHandoffId(null);
    if (activeTab !== 'todo') setActiveTab('overview');
    const fresh = emptyCard();
    setSelectedId(null);
    selectedIdRef.current = null;
    setDraft(fresh);
    setMetricDraft({ name: '', value: '', unit: '', period: '', sourceLabel: '' });
    metricCreateRequest.current = null;
    setMetricConflict(null);
    setMetricOpen(false);
    setEditingCard(true);
    setError(''); setMessage('');
  };

  const selectCard = (card, { keepCardHistory = false } = {}) => {
    if (busyRef.current) return false;
    if (card.id === selectedId) { if (!activeHandoffSave) setComposerCardId(card.id); return true; }
    if (hasUnsavedDraft) { setError('当前有未保存草稿；保存或放弃后再切换卡片'); return false; }
    setTaskOpenFeedback(null);
    if (!keepCardHistory) setCardHistoryOrigin(null);
    setArchivedHandoff(null);
    setSelectedHandoffId(null);
    setComposerCardId(card.id);
    setSelectedId(card.id); selectedIdRef.current = card.id; setDraft(card); setMetricHistory({ key: null, open: false, status: 'idle', items: [] });
    setMetricDraft({ name: '', value: '', unit: '', period: '', sourceLabel: '' }); setMetricConflict(null); setMetricOpen(false); setEditingCard(false);
    metricCreateRequest.current = null;
    setError(''); setMessage('');
    return true;
  };

  const openCardDetails = (card, trigger) => {
    const origin = captureDetailOrigin(trigger);
    if (!selectCard(card)) return;
    detailOrigin.current = origin;
    const revealAgentCard = activeTab === 'agentSettings' && graphAgentJourney && !graphAgentJourney.showCard;
    if (revealAgentCard) setGraphAgentJourney({ ...graphAgentJourney, showCard: true });
    if (selectedId !== card.id || revealAgentCard) cardFocusTarget.current = 'card';
    else if (!editingCard) cardDetailHeadingRef.current?.focus();
  };

  const returnToOverviewTaskSource = () => {
    if (!overviewTaskOrigin) return false;
    const { section, location, fallback, task, deskArchiveFile, deskHandoffId, deskReturnGoal } = overviewTaskOrigin;
    setOverviewTaskOrigin(null);
    if (deskReturnGoal && workspace.unassignedTargets.some(target => target.id === deskReturnGoal.id)) {
      showDeskTarget(deskReturnGoal.id, null, deskReturnGoal.fromTaskList);
      return true;
    }
    if (section === 'videoEditing') {
      setActiveTab('videoEditing');
      restoreDetailOrigin(location, () => workbenchNav.current?.querySelector('[aria-current="page"]')?.focus());
      return true;
    }
    setActiveTab(section === 'desk' ? 'desk' : section === 'agent-archive' ? (taskArchiveEnabled ? 'taskArchive' : 'agentSettings') : 'overview');
    if (section === 'desk') {
      setDeskTarget(null);
      setDeskReturnHandoffId(deskArchiveFile ? null : deskHandoffId);
      if (deskArchiveFile) {
        setDeskArchiveReturnFile(deskArchiveFile);
        return true;
      }
      if (!deskHandoffId) restoreDetailOrigin(location, () => deskTasksHeading.current?.focus());
    } else if (section === 'project' || section === 'card') {
      const project = section === 'project';
      const sameTask = task && matchesOverviewCardTask(location?.element, task.taskId, task.cardId);
      const original = project || sameTask ? location : null;
      restoreDetailOrigin(original, () => {
        const viewControl = overviewView === 'projects' ? overviewProjectControl : overviewListControl;
        if (!task) {
          (fallback?.isConnected ? fallback : viewControl.current)?.focus();
          return;
        }
        const pane = task.view === 'projects' ? overviewProjectPane.current : overviewListPane.current;
        const id = CSS.escape(task.taskId);
        const selector = project ? `[data-project-handoff-id="${id}"]`
          : `[data-overview-handoff-id="${id}"][data-overview-card-id="${CSS.escape(task.cardId)}"]`;
        const replacement = pane?.querySelector(selector);
        if (replacement?.getClientRects().length && !replacement.disabled) replacement.focus();
        else setOverviewTaskReturn({ ...task });
      });
    } else if (section === 'card-archive') {
      restoreDetailOrigin(location, () => overviewListPane.current?.querySelector('.overview-card-archives > summary')?.focus());
    } else if (section === 'agent-archive') {
      restoreDetailOrigin(location, () => {
        (fallback?.isConnected ? fallback : workbenchNav.current?.querySelector('[aria-current="page"]'))?.focus();
      });
    } else {
      restoreDetailOrigin(location, () => focusCeoTaskSource(section),
        () => clearStickyCeoToolbar(location.element, overviewSupportRef.current));
    }
    return true;
  };

  const focusOverviewControl = (target) => {
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  };
  const focusCeoTaskSource = (source, open = false) => {
    const selector = source === 'patrol' ? '.ceo-controlled-overview' : source === 'goal' ? '.ceo-goal-intake' : '.daily-report';
    const panel = overviewSupportRef.current?.querySelector(`:scope > ${selector}`);
    if (open && panel) panel.open = true;
    focusOverviewControl(panel?.querySelector(':scope > summary'));
  };

  const canReturnToCardHistory = activeTab === 'todo' && selectedHandoffId && cardHistoryOrigin;
  const cardHistoryReturnCard = canReturnToCardHistory && workspace.cards.find((card) => card.id === cardHistoryOrigin.cardId);
  const returnToMissingHistoryCardSource = () => {
    if (cardHistoryOrigin?.tab === 'agentSettings') {
      setActiveTab('agentSettings');
      restoreDetailOrigin(null, () => workbenchNav.current?.querySelector('[aria-current="page"]')?.focus());
    } else {
      chooseOverviewView('list');
      setActiveTab('overview');
      restoreDetailOrigin(null, () => overviewListControl.current?.focus());
    }
  };
  const closeDetails = ({ restoreFocus = true } = {}) => {
    if (hasUnsavedDraft) { setError('当前有未保存草稿；保存或放弃后再关闭详情'); return; }
    setTaskOpenFeedback(null);
    setWorkflowStepFocus(null);
    setArchivedHandoff(null);
    setSelectedHandoffId(null);
    setLinkedTaskTrail([]);
    if (restoreFocus && cardHistoryReturnCard) {
      if (cardHistoryReturnCard.id !== selectedId && !selectCard(cardHistoryReturnCard)) return;
      setCardHistoryOrigin({ ...cardHistoryOrigin, restoring: true });
      setActiveTab(cardHistoryOrigin.tab);
      setError(''); setMessage('');
      return;
    }
    setCardHistoryOrigin(null);
    setSelectedId(null); selectedIdRef.current = null; setDraft(emptyCard()); setMetricHistory({ key: null, open: false, status: 'idle', items: [] }); setMetricDraft({ name: '', value: '', unit: '', period: '', sourceLabel: '' }); setMetricConflict(null);
    metricCreateRequest.current = null;
    setMetricOpen(false); setEditingCard(false); setError(''); setMessage('');
    const origin = detailOrigin.current;
    detailOrigin.current = null;
    if (!restoreFocus) return;
    if (canReturnToCardHistory) {
      returnToMissingHistoryCardSource();
      return;
    }
    if (returnToOverviewTaskSource()) return;
    if (origin || activeTab === 'todo') restoreDetailOrigin(origin, () => todoResultsRef.current?.focus());
    else overviewRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' });
  };

  const startCardHandoff = (card) => {
    if (busyRef.current) return;
    if (hasUnsavedDraft) { setError('请先保存或放弃当前草稿，再新建交办。'); return; }
    const returnOrigin = detailOrigin.current ?? captureDetailOrigin();
    const agent = workspace.agents.find((item) => item.id === card.responsibleAgentId);
    if (canAssignCardAgent(agent, card.projectName)) closeDetails({ restoreFocus: false });
    else {
      if (!openCardSettings(card, { assignmentOnly: true })) return;
      setSelectedHandoffId(null); setArchivedHandoff(null); setCardHistoryOrigin(null); setLinkedTaskTrail([]);
    }
    detailOrigin.current = returnOrigin;
    setComposerCardId(card.id);
    setComposerFixedCard(true);
    setComposerOpen(true);
    setActiveTab('todo');
    return true;
  };

  const rememberOperatingProject = ({ card }) => setWorkspace(current => ({
    ...current,
    cards: [...current.cards.filter(item => item.id !== card.id), card],
    ...(Array.isArray(current.registeredProjectCardIds) && {
      registeredProjectCardIds: [...new Set([...current.registeredProjectCardIds, card.id])],
    }),
  }));

  const openOperatingHandoff = (card, proposedGoal, capability = null, sourceSelection) => {
    if (capability && typeof adapter.saveProjectCeoTarget === 'function' && typeof adapter.beginCeoGoal === 'function') {
      if (ceoGoal.trim() || hasUnsavedDraft) { setError('请先保存或放弃当前草稿，再打开此项目交办。'); return false; }
      if (!changeTab('desk')) return false;
      setCeoOperatingDraft({ cardId: card.id, capability, ...sourceSelection });
      ceoRequestId.current = null;
      setCeoGoal(String(proposedGoal).slice(0, 500));
      setCeoGoalSaveFeedback(null);
      setCeoSavedTargetId(null);
      requestAnimationFrame(() => deskGoalInput.current?.focus());
      return true;
    }
    if (sourceSelection?.githubSource) return false;
    if (busyRef.current || hasUnsavedDraft) { setError('请先处理当前草稿，再打开此项目交办。'); return; }
    if (!startCardHandoff(card)) return false;
    setGoal(String(proposedGoal).slice(0, 500));
    return true;
  };

  const useDouyinProjectDraft = (draft) => {
    if (hasUnsavedDraft) throw new Error('请先保存或放弃其他草稿，再从抖音观察草稿创建交办');
    pendingDouyinDraftRef.current = { id: draft.id, accountIdentity: draft.accountIdentity, cardId: draft.cardId, editVersion: draft.editVersion };
    setActiveTab('todo');
    setGoal(draft.goal);
    setComposerCardId(draft.cardId);
    setComposerOpen(true);
  };

  const discardEdits = () => {
    setCardCancelConfirm(false);
    setRecordSave(null);
    cardEditBaseline.current = null;
    const returnToComposer = cardAssignmentOnly || creatingComposerCard;
    if (returnToComposer) {
      setCardAssignmentOnly(false);
      setCreatingComposerCard(false);
      setSelectedId(null); selectedIdRef.current = null;
    }
    setDraft(returnToComposer ? emptyCard() : selectedCard ?? emptyCard());
    setMetricDraft({ name: '', value: '', unit: '', period: '', sourceLabel: '' });
    setMetricConflict(null);
    metricCreateRequest.current = null;
    setAgentDraft({ name: '', description: '' });
    setEditingAgentId(null);
    setEditingAgentDraft({ name: '', description: '' });
    setAgentManagementDraft(null);
    setMetricOpen(false); setAgentOpen(false); setEditingCard(false); setError('');
    const origin = cardEditorOrigin.current;
    cardEditorOrigin.current = null;
    requestAnimationFrame(() => {
      const fallback = activeTab === 'todo' && composerOpen ? composerRef.current?.querySelector('textarea') : detailRef.current?.querySelector('.detail-actions .button');
      if (origin?.isConnected) origin.focus();
      else fallback?.focus();
    });
  };

  const saveMetric = (event) => {
    if (activeRecordSave) return;
    if (!selectedCard) { setError('先保存卡片，再添加指标'); return; }
    if (cardDirty) { setError('先保存卡片改动，再添加或编辑指标'); return; }
    const value = metricDraft.value.trim() === '' ? null : Number(metricDraft.value);
    if (value !== null && !Number.isFinite(value)) { setError('指标值需要是数字，或留空表示暂无数据'); return; }
    const createOnly = !metricDraft.id;
    if (createOnly && metricCreateRequest.current?.cardId !== selectedCard.id) metricCreateRequest.current = { cardId: selectedCard.id, id: globalThis.crypto.randomUUID() };
    const metricId = metricDraft.id ?? metricCreateRequest.current?.id;
    setMetricConflict(null);
    const input = buildMetricInput(metricDraft, selectedCard.id, value, createOnly ? metricId : null);
    startRecordSave({ adapter, kind: 'metric', cardId: selectedCard.id, input }, 'saving', event.currentTarget);
  };

  const startRecordSave = (attempt, phase, control) => run(async () => {
    const { adapter: source, kind, cardId, input } = attempt;
    const isCard = kind === 'card';
    const label = isCard ? '卡片' : '指标';
    const state = (nextPhase, message, latestCard) => setRecordSave({ attempt, phase: nextPhase, message, latestCard });
    const getMetric = (card) => card?.metrics.find((metric) => metric.id === input.id);
    const matches = (card) => card?.id === cardId && Array.isArray(card.metrics)
      && (isCard ? matchesCardSave(card, input) : matchesMetricSave(getMetric(card), input));
    const complete = async (card) => {
      setRecordSave(null);
      if (isCard) {
        completeCardSave(card);
        if (attempt.target) {
          try {
            await persistUnassignedTargetCard(attempt.target, { cardId: card.id, expectedCardId: null }, card, () => true);
          } catch (reason) {
            if (source === currentSaveAdapter.current) setUnassignedTargetFeedback({ targetId: attempt.target.id,
              error: `卡片已保存。${messageOf(reason)}` });
          }
        }
      } else {
        mergeSavedCard(card);
        setDraft((old) => ({ ...old, metrics: card.metrics }));
        setMetricHistory({ key: null, open: false, status: 'idle', items: [] });
        setMetricDraft({ name: '', value: '', unit: '', period: '', sourceLabel: '' });
        metricCreateRequest.current = null;
      }
      setMessage(phase === 'checking' ? `已核对到保存的${label}。` : `${label}已保存`);
    };
    const readSaved = async (knownConflict = false) => {
      let current;
      try { current = await readWithDeadline(() => source.getCard(cardId)); }
      catch (error) { if (messageOf(error) === 'card-not-found') current = null; else throw error; }
      if (source !== currentSaveAdapter.current) return;
      if (matches(current)) { await complete(current); return; }
      if (current !== null && (current?.id !== cardId || !Array.isArray(current.metrics))) throw new Error('record-save-read-mismatch');
      const currentMetric = getMetric(current);
      const baseline = input.expectedBaseline;
      const sameBaseline = isCard
        ? current && baseline && current.updatedAt === baseline.updatedAt && matchesCardSave(current, { ...baseline, id: cardId })
        : currentMetric && baseline && JSON.stringify(metricBaseline(currentMetric)) === JSON.stringify(baseline);
      if (!knownConflict && (sameBaseline || (input.createOnly && (isCard ? current === null : current && !currentMetric)))) {
        state('retryable', `本次核对未找到已保存的${label}内容。可重试原保存。`);
        return;
      }
      if (isCard) {
        state('conflict', current ? '卡片已被其他操作修改。请先对照当前记录。' : '当前卡片不可用。草稿已保留。', current);
      } else {
        if (current) mergeSavedCard(current);
        setMetricConflict({ metricId: input.id, latestMetric: currentMetric ?? null, createOnly: input.createOnly === true });
        setRecordSave(null);
      }
    };
    recordSaveFocus.current = { control, selector: `[data-record-save-focus="${kind}"]:not(:disabled)` };
    state(phase);
    try {
      if (phase === 'checking') { await readSaved(); return; }
      const saved = await readWithDeadline(() => isCard ? source.saveCard(input) : source.saveMetric(input));
      if (source !== currentSaveAdapter.current) return;
      if (!matches(saved)) throw new Error('record-save-receipt-mismatch');
      await complete(saved);
    } catch (reason) {
      if (source !== currentSaveAdapter.current) return;
      const code = messageOf(reason);
      if (phase !== 'checking' && code.includes(`${kind}-version-conflict`)) {
        try { await readSaved(true); return; } catch {}
      }
      if (phase === 'saving' && ['agent-unavailable', 'agent-project-mismatch', 'invalid-metric-value'].includes(code)) {
        setRecordSave(null);
        throw new Error(code === 'invalid-metric-value' ? '观测值无效，请核对数字格式。' : '选择的负责人已不可用，请重新选择。');
      }
      state('unconfirmed', phase === 'checking' ? `暂时无法核对${label}。草稿已保留。`
        : `尚未确认${label}是否保存。草稿已保留。`);
    }
  });

  const useLatestCardBaseline = (event) => {
    if (!cardSave?.latestCard || cardSave.attempt.input.createOnly) return;
    const latest = cardSave.latestCard;
    const baseline = cardSave.attempt.input.expectedBaseline;
    cardEditBaseline.current = cardBaseline(latest);
    mergeSavedCard(latest);
    setDraft((old) => {
      const editedFields = Object.entries(cardSaveFields(old)).filter(([field, value]) => value !== baseline[field]);
      const edits = Object.fromEntries(editedFields.map(([field]) => [field, old[field]]));
      return { ...latest, ...edits };
    });
    recordSaveFocus.current = { control: event.currentTarget, selector: '[data-card-editor-focus]:not(:disabled)' };
    setRecordSave(null);
    setMessage('已按当前记录更新编辑基线。草稿仍需保存。');
  };

  const addCardLink = () => {
    if (!selectedCard || !relatedCardId || cardLinksStatus !== 'loaded') return;
    run(async () => {
      const link = await adapter.addCardLink({ cardId: selectedCard.id, relatedCardId });
      const append = links => links.some(item => item.cardId === link.cardId && item.relatedCardId === link.relatedCardId) ? links : [...links, link];
      setCardLinksState((old) => old.cardId === selectedCard.id ? { ...old, links: append(old.links) } : old);
      setWorkspace((old) => ({ ...old, cardLinks: append(old.cardLinks ?? []) }));
      setRelatedCardId('');
    }, '关联已添加');
  };

  const removeCardLink = (link) => run(async () => {
    const related = link.cardId === selectedCard.id ? link.relatedCardId : link.cardId;
    await adapter.removeCardLink({ cardId: selectedCard.id, relatedCardId: related });
    const exclude = links => links.filter(item => item.cardId !== link.cardId || item.relatedCardId !== link.relatedCardId);
    setCardLinksState((old) => old.cardId === selectedCard.id ? { ...old, links: exclude(old.links) } : old);
    setWorkspace((old) => ({ ...old, cardLinks: exclude(old.cardLinks ?? []) }));
  }, '关联已移除');

  const editMetric = (metric) => {
    if (activeMetricConflict || metricDirty) {
      setError('当前指标草稿未保存；请保存或取消后再切换指标。');
      return;
    }
    metricCreateRequest.current = null;
    setMetricConflict(null); setError(''); setMessage('');
    setMetricDraft({ ...metric, id: metric.id, value: metric.value == null ? '' : String(metric.value), expectedBaseline: metricBaseline(metric) });
  };

  const continueMetricFromLatest = () => {
    if (!activeMetricConflict?.latestMetric || activeMetricConflict.createOnly || activeMetricConflict.metricId !== metricDraft.id) return;
    setMetricDraft((old) => ({ ...old, expectedBaseline: metricBaseline(metricConflict.latestMetric) }));
    setMetricConflict(null); setError('');
    setMessage('最新记录已明确设为本次编辑基线；当前草稿仍未保存，请确认后手动保存。');
  };

  const readMetricHistory = (metric) => {
    const cardId = selectedCard.id;
    const key = cardId + ':' + metric.id;
    const requestState = { adapter, key, open: true, status: 'loading', items: [] };
    setMetricHistory(requestState);
    readWithDeadline(() => adapter.listMetricHistory(cardId, metric.id)).then((items) => {
      if (!Array.isArray(items)) throw new Error('invalid-metric-history');
      setMetricHistory((old) => old === requestState ? { ...old, status: 'loaded', items } : old);
    }).catch((reason) => {
      const error = reason?.name === 'TimeoutError' ? '指标历史读取超过 15 秒。可以重试。' : '暂时无法读取这项指标的历史。可以重试。';
      setMetricHistory((old) => old === requestState ? { ...old, status: 'failed', error } : old);
    });
  };

  const reconcileAgentSave = (result) => {
    setWorkspace(workspaceWithDefaults(result.workspace));
    if(!result.agent)throw Error('该保存已有回执，但成员当前已停用或不存在。未恢复成员、未关联卡片，请核对当前成员状态。');
    return result.agent;
  };
  const chooseCreatedAgent = (agent) => {
    setAgentDraft({ name: '', description: '' });
    if ((cardAssignmentOnly || creatingHandoffCard) && !canAssignCardAgent(agent, draftProject)) {
      throw Error('成员已保存。请为当前项目选择一位可用负责人。');
    }
    if (cardAssignmentOnly) {
      cardFocusTarget.current = 'assignment';
    } else if (creatingHandoffCard) cardFocusTarget.current = 'owner';
    setDraft(old => ({ ...old, responsibleAgentId: agent.id }));
  };
  const createAgent = () => run(async () => {
    if (cardAssignmentOnly && !selectedCard) throw Error('原卡片已不可用。请返回交办并重新选择卡片。');
    const intent = agentSaveIntent.current;
    const newCardOwnerSave = creatingHandoffCard && !selectedCard && !intent.pending();
    const save = agentSaveController.current.run(adapter,{input:{...agentDraft,
      projectName:selectedCard&&!cardDirty?selectedCard.projectName:null},origin:cardAssignmentOnly ? 'assignment' : 'inline',
      cardId:cardAssignmentOnly ? selectedCard.id : null,
      readWorkspace:cardAssignmentOnly ? readVisibleWorkspace : undefined});
    if (newCardOwnerSave && intent.pending()) newCardOwnerSaveRequest.current = intent.receiptRequest().requestId;
    const result = await save;
    chooseCreatedAgent(reconcileAgentSave(result));
  }, 'Agent 配置已保存并核对当前状态');

  const retryAgentSave = (mode='retry') => run(async()=>{
    const result=await agentSaveController.current.run(adapter,{mode,readWorkspace:readVisibleWorkspace});
    const agent=reconcileAgentSave(result);
    if (result.origin === 'management') {
      if (agentManagementDraft?.id === null) {
        agentEditBaseline.current = { adapter, draft: agentManagementDraftFromProfile(agent, { includeTemplateSource: true }), revision: agent.editRevision };
        setAgentManagementDraft(old=>old?.id===null?{...old,id:agent.id}:old);
      }
    } else if (result.origin === 'assignment') {
      if (cardAssignmentOnly && result.cardId === selectedCard?.id) chooseCreatedAgent(agent);
    } else if (recoveringNewCardOwner) {
      chooseCreatedAgent(agent);
    } else {
      openInlineAgentEdit(agent, agentDraft.name.trim() ? { ...agentDraft } : undefined);
      setAgentDraft({ name: '', description: '' });
    }
  }, recoveringNewCardOwner ? '已确认成员保存，并选为这张卡片的负责人。' : '原成员保存已确认；未重复添加。请核对现有成员后继续编辑。');

  const openInlineAgentEdit = (agent, initialDraft = inlineAgentDetails(agent)) => {
    inlineAgentBaseline.current = { adapter, id: agent.id, revision: agent.editRevision, draft: inlineAgentDetails(agent) };
    setInlineAgentConflict(null);
    setEditingAgentId(agent.id);
    setEditingAgentDraft(initialDraft);
  };

  const beginEditAgent = () => {
    const agent = workspace.agents.find((item) => item.id === draft.responsibleAgentId);
    if (!agent) return;
    cardFocusTarget.current = 'agent';
    openInlineAgentEdit(agent);
    setError(''); setMessage('');
  };

  const cancelEditAgent = () => {
    inlineAgentBaseline.current = null;
    setInlineAgentConflict(null);
    setEditingAgentId(null);
    setEditingAgentDraft({ name: '', description: '' });
  };

  const saveAgent = () => {
    const baseline = inlineAgentBaseline.current;
    if (!baseline || baseline.adapter !== adapter || baseline.id !== editingAgentId || inlineAgentConflict) return;
    return run(async () => {
      const saved = await adapter.updateAgent({ id: editingAgentId, ...editingAgentDraft,
        ...(baseline.revision ? { expectedEditRevision: baseline.revision } : {}) });
      setWorkspace((old) => ({ ...old, agents: old.agents.map((item) => item.id === saved.id ? saved : item) }));
      cancelEditAgent();
    }, 'Agent 信息已更新，仅影响之后创建的交办；已有快照保持不变', reason => {
      if (reason === 'agent-edit-conflict') setInlineAgentConflict({});
      else setError(reason);
    });
  };

  const checkInlineAgent = () => run(async () => {
    const current = await readWithDeadline(readVisibleWorkspace);
    const latest = current?.agents?.find((item) => item.id === editingAgentId && item.status === 'enabled' && item.editRevision);
    setInlineAgentConflict(latest ? { latest } : { error: '未读到原成员的当前配置。请核对成员是否仍启用。草稿仍保留。' });
  }, undefined, () => setInlineAgentConflict({ error: '无法核对原成员的当前配置。草稿仍保留，可以重试。' }));

  const continueInlineAgent = () => {
    const latest = inlineAgentConflict?.latest;
    const baseline = inlineAgentBaseline.current;
    if (!latest || baseline?.adapter !== adapter || latest.id !== baseline.id) return;
    const current = inlineAgentDetails(latest);
    const { draft: rebased } = rebaseAgentManagementDraft(baseline.draft, editingAgentDraft, current, true);
    inlineAgentBaseline.current = { adapter, id: latest.id, revision: latest.editRevision, draft: current };
    setWorkspace((old) => ({ ...old, agents: old.agents.map((item) => item.id === latest.id ? latest : item) }));
    setEditingAgentDraft(rebased);
    setInlineAgentConflict(null);
  };

  const startAgentManagementDraft = (agent = null, initial = {}) => {
    if(agentSaveIntent.current.pending()&&agentSaveIntent.current.hasPayload()){setError('上次成员保存结果尚未确认，请先重试原保存。');return false;}
    if (currentAgentEditSave) { setError('请先核对当前 Agent 的保存结果。'); return false; }
    if (busyRef.current) return false;
    const otherDraft = cardDirty || metricDirty || agentEditDirty || agentDraftDirty || catalogDraftDirty || Boolean(goal.trim()) || temporaryAssignmentDirty;
    const switchingDirtyAgent = managedAgentDirty && (agentManagementDraft?.id !== (agent?.id ?? null) || (companyHierarchyEnabled && agent?.id == null));
    if (otherDraft || switchingDirtyAgent) { setError('当前有未保存草稿；保存或放弃后再切换 Agent 编辑'); return false; }
    const baseline = agent ? agentManagementDraftFromProfile(agent) : null;
    agentEditBaseline.current = baseline ? { adapter, draft: agentManagementDraftFromProfile(agent, { includeTemplateSource: true }), revision: agent.editRevision } : null;
    setAgentManagementDraft(baseline
      ? { ...baseline, skillIds: Array.isArray(initial.skillIds) ? initial.skillIds : baseline.skillIds }
      : { id: null, name: initial.name ?? '', description: initial.description ?? '', managerId: initial.managerId ?? null, projectName: initial.projectName ?? null, positionId: initial.positionId ?? null, skillIds: initial.skillIds ?? [], deliverables: initial.deliverables ?? '', color: initial.color ?? null, cardIds: initial.cardIds ?? [], archiveGrants: initial.archiveGrants ?? [], instructions: initial.instructions ?? '',
        ...(initial.ceoStaffing && { ceoStaffing: initial.ceoStaffing }), ...(initial.templateSource && { templateSource: initial.templateSource }) });
    setError(''); setMessage('');
    return true;
  };

  const editAgentFromOrganizationSuggestion = ({ agentId, addSkillIds = [] } = {}) => {
    if (hasUnsavedDraft || busyRef.current) { setError('当前有未保存草稿；请保存或放弃后再采用组织配置建议'); return false; }
    const agent = workspace.agents.find((item) => item.id === agentId && item.status === 'enabled');
    if (!agent) { setError('该 Agent 当前不可编辑；请刷新后重新查看建议'); return false; }
    const savedSkills = new Set((workspace.organizationCatalog?.skills ?? []).filter((item) => item.catalog?.status !== 'disabled').map((item) => item.id));
    if (!Array.isArray(addSkillIds) || addSkillIds.some((id) => !savedSkills.has(id))) { setError('建议包含当前不可用的技能；请重新查看配置建议'); return false; }
    const skillIds = [...new Set([...(agent.skillIds ?? []), ...addSkillIds])];
    if (skillIds.length > 12) { setError('技能总数不能超过 12 项；请先调整草稿'); return false; }
    return startAgentManagementDraft(agent, { skillIds });
  };

  const createAgentFromOrganizationSuggestion = (suggestion = {}) => {
    if (hasUnsavedDraft || busyRef.current) { setError('当前有未保存草稿；请保存或放弃后再采用组织配置建议'); return false; }
    const skills = new Set((workspace.organizationCatalog?.skills ?? []).filter((item) => item.catalog?.status !== 'disabled').map((item) => item.id));
    const positions = new Set((workspace.organizationCatalog?.positions ?? []).map((item) => item.id));
    const skillIds = Array.isArray(suggestion.skillIds) ? [...new Set(suggestion.skillIds)] : [];
    const positionId = suggestion.positionId ?? null;
    if (skillIds.length > 12 || skillIds.some((id) => !skills.has(id)) || positionId && !positions.has(positionId)) {
      setError('建议的岗位或技能当前不可用，或技能超过 12 项；请先核对配置'); return false;
    }
    const initial = {
      name: typeof suggestion.name === 'string' ? suggestion.name.slice(0, 80) : '',
      description: typeof suggestion.description === 'string' ? suggestion.description.slice(0, 600) : '',
      projectName: typeof suggestion.projectName === 'string' ? suggestion.projectName : null,
      positionId,
      skillIds,
    };
    return startAgentManagementDraft(null, initial);
  };

  const prepareTemporaryTaskFromOrganizationSuggestion = ({ cardId, agentId, goal: suggestedGoal, reason } = {}) => {
    if (hasUnsavedDraft || busyRef.current) { setError('当前有未保存草稿；请保存或放弃后再带入临时任务'); return false; }
    const card = workspace.cards.find((item) => item.id === cardId && typeof item.projectName === 'string' && item.projectName.trim());
    const agent = workspace.agents.find((item) => item.id === agentId && item.status === 'enabled'
      && item.projectName === card?.projectName && item.id !== card?.responsibleAgentId);
    const taskGoal = typeof suggestedGoal === 'string' ? suggestedGoal.trim() : '';
    const taskReason = typeof reason === 'string' ? reason.trim() : '';
    if (!card || !agent || !taskGoal || taskGoal.length > 500 || !taskReason || taskReason.length > 240) {
      setError('临时安排建议已变化或信息不完整；请核对项目、Agent、目标和理由'); return false;
    }
    setSelectedId(card.id); selectedIdRef.current = card.id; setDraft(card); setEditingCard(false);
    setSelectedHandoffId(null); setComposerCardId(card.id); setGoal(taskGoal);
    setTemporaryAssignmentDraft({ cardId: card.id, agentId: agent.id, reason: taskReason });
    setComposerFixedCard(true);
    setComposerOpen(true);
    requestId.current = null;
    setActiveTab('todo'); setError(''); setMessage('临时任务已带入草稿；尚未保存或启动，请在待办中核对后手动保存。');
    return true;
  };

  const cancelAgentManagementDraft = () => {
    agentEditBaseline.current = null;
    setAgentManagementDraft(null); setAgentEditSave(null); setError('');
  };

  const finishAgentManagementEdit = (saved, cards) => {
    setWorkspace(old => ({ ...old, agents: old.agents.map(agent => agent.id === saved.id ? saved : agent), ...(Array.isArray(cards) ? { cards } : {}) }));
    agentEditBaseline.current = null;
    setAgentEditSave(null);
    setAgentManagementDraft(null);
    setMessage('Agent 配置已更新；已有交办快照保持不变');
  };

  const applyCurrentAgentEdit = (agent, current, draft) => {
    agentEditBaseline.current = { adapter, draft: agentManagementDraftFromProfile(agent, { includeTemplateSource: true }), revision: agent.editRevision };
    setWorkspace(old => ({ ...old, agents: current.agents, ...(Array.isArray(current.cards) ? { cards: current.cards } : {}) }));
    setAgentManagementDraft(draft);
    setAgentEditSave(null);
    setMessage('已载入当前配置。请核对草稿后保存。');
  };

  const checkAgentManagementEdit = (choice) => run(async () => {
    if (!currentAgentEditSave) return;
    const attempt = currentAgentEditSave;
    const baseline = agentEditBaseline.current?.draft;
    if (attempt.status === 'resolve-conflict') {
      const { agent, current } = attempt.latest;
      const { draft } = rebaseAgentManagementDraft(baseline, agentManagementDraft, agentManagementDraftFromProfile(agent, { includeTemplateSource: true }), choice === 'mine');
      applyCurrentAgentEdit(agent, current, draft);
      return;
    }
    const conflict = attempt.status.startsWith('conflict');
    setAgentEditSave({ ...attempt, status: conflict ? 'checking-conflict' : 'checking' });
    try {
      const current = await readWithDeadline(readVisibleWorkspace);
      const agent = current?.agents?.find(item => item.id === attempt.input.id);
      if (!agent) throw new Error('agent-edit-current-unavailable');
      if (conflict) {
        if (!baseline || agent.status !== 'enabled' || !agent.editRevision) throw new Error('agent-edit-current-unavailable');
        const { draft, conflicts } = rebaseAgentManagementDraft(baseline, agentManagementDraft, agentManagementDraftFromProfile(agent, { includeTemplateSource: true }));
        if (conflicts.length) setAgentEditSave({ ...attempt, status: 'resolve-conflict', conflicts, latest: { agent, current } });
        else applyCurrentAgentEdit(agent, current, draft);
        return;
      }
      if (agentEditMatchesConfiguration(attempt.input, agent)) finishAgentManagementEdit(agent, current.cards);
      else setAgentEditSave({ ...attempt, status: 'different' });
    } catch {
      setAgentEditSave({ ...attempt, status: conflict ? 'conflict-read-failed' : 'read-failed' });
    }
  });

  const saveAgentManagementDraft = () => {
    if (!agentManagementDraft || currentAgentEditSave || agentModelDraftStatus) return;
    const input = { ...agentManagementDraft };
    run(async () => {
      const managerId = companyHierarchyEnabled ? (input.id === DEFAULT_CEO_AGENT_ID ? null : input.managerId ?? DEFAULT_CEO_AGENT_ID) : input.managerId;
      const createInput = { ...input };
      delete createInput.id;
      if (createInput.ceoStaffing?.projectName !== createInput.projectName) delete createInput.ceoStaffing;
      if(input.id===null){
        reconcileAgentSave(await agentSaveController.current.run(adapter,{input:{...createInput,managerId},origin:'management',readWorkspace:readVisibleWorkspace}));
      } else {
        const baseline = agentEditBaseline.current;
        const expectedEditRevision = baseline?.adapter === adapter && baseline.draft.id === input.id ? baseline.revision : undefined;
        const attempt = { adapter, input: { ...input, managerId, ...(expectedEditRevision ? { expectedEditRevision } : {}) } };
        setAgentEditSave({ ...attempt, status: 'saving' });
        try {
          const saved = await readWithDeadline(() => adapter.updateAgent(attempt.input));
          if (agentEditMatchesConfiguration(attempt.input, saved)) finishAgentManagementEdit(saved);
          else setAgentEditSave({ ...attempt, status: 'unconfirmed' });
        } catch (error) {
          if (error?.name === 'TimeoutError') setAgentEditSave({ ...attempt, status: 'unconfirmed' });
          else if (messageOf(error) === 'agent-edit-conflict' && expectedEditRevision) setAgentEditSave({ ...attempt, status: 'conflict' });
          else {
            setAgentEditSave(null);
            if (messageOf(error) === 'agent-template-active-tasks') throw Error('这位 Agent 仍有在办任务。保留当前草稿，等原任务完成后再保存模板版本。');
            throw error;
          }
        }
        return;
      }
      setAgentManagementDraft(null);
    }, input.id === null ? '成员已保存。' : undefined);
  };

  const saveOrganizationRecord = (kind, input, reportError) => run(async () => {
    const isPosition = kind === 'position';
    const saved = input.id
      ? await (isPosition ? adapter.updatePosition(input) : adapter.updateSkill(input))
      : await (isPosition ? adapter.createPosition(input) : adapter.createSkill(input));
    setWorkspace((old) => {
      const catalog = old.organizationCatalog ?? { positions: [], skills: [], samplePositions: [], sampleSkills: [] };
      const key = isPosition ? 'positions' : 'skills';
      const records = catalog[key] ?? [];
      return { ...old, organizationCatalog: { ...catalog, [key]: records.some((item) => item.id === saved.id)
        ? records.map((item) => item.id === saved.id ? saved : item)
        : [...records, saved] } };
    });
  }, `${kind === 'position' ? '岗位' : '技能'}配置已保存；未授予权限`, reportError);

  const previewAgentRetirement = async (agentId) => {
    const agent = workspace.agents.find((item) => item.id === agentId);
    if (hasUnsavedDraft || (!preview && workspace.companyRolesCapability !== true) || typeof adapter.previewAgentRetirement !== 'function'
      || !agent || agentId === DEFAULT_CEO_AGENT_ID) return null;
    let result = null;
    const ok = await run(async () => { result = await adapter.previewAgentRetirement(agentId); });
    return ok ? result : null;
  };

  const changeAgentLifecycle = (kind, input, reportError, check = false) => {
    const retirement = kind === 'retirement';
    const label = retirement ? '归档' : '重新启用';
    const action = retirement ? adapter.retireAgent : adapter.reactivateAgent;
    const outcome = retirement ? 'retired' : 'reactivated';
    return run(async () => {
      if (hasUnsavedDraft) throw new Error('agent-lifecycle-draft-open');
      const result = await readWithDeadline(() => check ? adapter.getAgentLifecycleReceipt(kind, input) : action(input));
      if (check && ['not-recorded', 'changed'].includes(result?.status)) throw new Error(`agent-lifecycle-${result.status}`);
      const confirmed = check ? result?.status === 'confirmed'
        : result?.[outcome] === true && result.agentId === input.agentId && result.previewDigest === input.expectedPreviewDigest
          && (!retirement || result.successorAgentId === input.successorAgentId);
      if (!confirmed || typeof result.receiptId !== 'string' || !result.receiptId) throw new Error('agent-lifecycle-unconfirmed');
      if (retirement) {
        setAgentManagementDraft(null);
        if (editingAgentId === input.agentId) cancelEditAgent();
        setTemporaryAssignmentDraft((old) => old.agentId === input.agentId ? { cardId: old.cardId, agentId: '', reason: '' } : old);
      }
      try { setWorkspace(workspaceWithDefaults(await readWithDeadline(readVisibleWorkspace))); }
      catch { setRefreshStatus(`已确认 Agent ${label}，但工作台读取失败。请刷新工作台。`); }
    }, check ? `已核对原回执，Agent 已${label}。` : retirement
      ? 'Agent 已归档。负责卡片和直属下级已按确认结果交接，任务历史保留。'
      : 'Agent 已重新启用。', (code) => {
      const known = {
        'agent-lifecycle-draft-open': '请先保存或放弃其他草稿。',
        'agent-lifecycle-changed': '当前成员状态或回执已变化。请刷新工作台并重新预览。',
        'agent-lifecycle-not-recorded': '暂未查到本次回执。可以用原确认内容再试一次。',
        'agent-retirement-preview-stale': '交接情况已变化，请重新预览归档。',
        'agent-retirement-agent-not-enabled': '成员状态已变化，请刷新工作台。',
        'agent-retirement-already-completed': '成员已有其他归档回执，请刷新工作台。',
        'agent-retirement-unresolved-activity': '成员仍有未结束事项，请处理后重新预览。',
        'agent-retirement-successor-invalid': '接任人已变化，请重新预览归档。',
        'agent-retirement-successor-project-mismatch': '接任人的项目范围已变化，请重新预览归档。',
        'agent-reactivation-preview-stale': '成员配置已变化，请重新预览。',
        'agent-reactivation-agent-not-disabled': '成员状态已变化，请刷新工作台。',
        'agent-reactivation-blocked': '成员仍有未结束任务或无效组织引用，请核对当前配置。',
        'owner-required': '只有工作台负责人可执行此操作。',
      }[code];
      const state = code === 'agent-lifecycle-not-recorded' ? 'retry'
        : known ? 'refresh' : typeof adapter.getAgentLifecycleReceipt === 'function' ? 'check' : 'refresh';
      const message = known ?? (state === 'check' ? `暂未确认 Agent ${label}结果。请核对原回执。` : `暂未确认 Agent ${label}结果。请刷新工作台。`);
      if (reportError) reportError(message, state);
      else setError(message);
    });
  };

  const previewAgentReactivation = async (agentId) => {
    if (hasUnsavedDraft || (!preview && workspace.companyRolesCapability !== true)
      || typeof adapter.previewAgentReactivation !== 'function') return null;
    let result = null;
    const ok = await run(async () => { result = await adapter.previewAgentReactivation(agentId); });
    return ok ? result : null;
  };

  const listAgentProfileVersions = (agentId) => {
    if (hasUnsavedDraft) throw new Error('请先保存或放弃当前草稿，再查看保存版本');
    if (typeof adapter.listAgentProfileVersions !== 'function') throw new Error('当前宿主不支持 Agent 保存版本');
    return adapter.listAgentProfileVersions(agentId);
  };

  const getAgentProfileVersion = ({ agentId, versionId } = {}) => {
    if (hasUnsavedDraft) throw new Error('请先保存或放弃当前草稿，再读取保存版本');
    if (typeof adapter.getAgentProfileVersion !== 'function') throw new Error('当前宿主不支持读取 Agent 保存版本');
    return adapter.getAgentProfileVersion({ agentId, versionId });
  };

  const cardArchiveAvailable = workspace.cardArchiveCapability === true
    && typeof adapter.listArchivedCards === 'function' && typeof adapter.setCardArchived === 'function';
  const changeCardArchive = (card, archived, reportError, checkCurrent = false, restoreOwnerId) => {
    if (hasUnsavedDraft || !cardArchiveAvailable) return false;
    let blockedMessage;
    return run(async () => {
      const saved = await readWithDeadline(() => checkCurrent ? adapter.getCard(card.id)
        : adapter.setCardArchived({ cardId: card.id, archived, expectedUpdatedAt: card.updatedAt,
          ...(restoreOwnerId !== undefined ? { restoreOwnerId } : {}) }));
      if (!checkCurrent && archived && saved?.status === 'blocked' && saved.cardId === card.id) {
        blockedMessage = cardArchiveBlockedMessage(saved.reasons);
        throw new Error('card-archive-blocked');
      }
      if (saved?.id !== card.id || typeof saved.updatedAt !== 'string' || !saved.updatedAt
          || (saved.archivedAt !== null && !(typeof saved.archivedAt === 'string' && Number.isFinite(Date.parse(saved.archivedAt))))) {
        throw new Error('card-archive-unconfirmed');
      }
      if (Boolean(saved.archivedAt) !== archived) {
        if (!checkCurrent) throw new Error('card-archive-unconfirmed');
        if (saved.updatedAt !== card.updatedAt) throw new Error('card-archive-conflict');
        throw new Error('card-archive-state-unmodified');
      }
      setWorkspace(old => ({ ...old, cards: archived ? old.cards.filter(item => item.id !== card.id) : [saved, ...old.cards.filter(item => item.id !== card.id)] }));
      setCardArchiveRevision(old => old + 1);
      if (archived) {
        if (selectedId === card.id) closeDetails({ restoreFocus: false });
        setComposerCardId(old => old === card.id ? '' : old);
        requestAnimationFrame(() => (overviewListPane.current?.querySelector('.overview-card-archives > summary')
          ?? overviewListControl.current)?.focus());
      }
      const expectedOwner = restoreOwnerId === undefined ? card.responsibleAgentId : restoreOwnerId;
      if (!archived && saved.responsibleAgentId !== expectedOwner) {
        setMessage('卡片已回到在用列表，负责人已变化。请打开卡片核对当前负责人。');
      } else if (!archived && saved.responsibleAgentId === null && restoreOwnerId === null) {
        setMessage('卡片已恢复，负责人待分配。可在卡片列表打开并分配。');
      } else {
        setMessage(checkCurrent ? (archived ? '已核对卡片状态，卡片已在「已归档卡片」。' : '已核对卡片状态，卡片已回到在用列表。')
          : archived ? '卡片已归档，可在「已归档卡片」查看或恢复。' : '卡片已恢复，可在卡片列表和新交办中选择。');
      }
    }, undefined, (reason) => {
      const needsOwner = ['card-restore-owner-required', 'card-restore-owner-unavailable'].includes(reason);
      const needsCheck = typeof adapter.getCard === 'function'
        && !needsOwner && !['card-archive-blocked', 'card-archive-state-unmodified'].includes(reason);
      const message = {
        'card-archive-blocked': blockedMessage ?? cardArchiveBlockedMessage(),
        'card-archive-conflict': archived ? '卡片状态已变化。请关闭此框，刷新工作台后再确认。' : '卡片状态已变化。请刷新工作台后再试。',
        'card-not-found': archived ? '这张卡片已不可用。请关闭此框并刷新工作台。' : '这张卡片已不可用。请刷新后核对。',
        'card-archive-state-unmodified': archived ? '卡片仍在用，可重新确认归档。' : '卡片仍在归档列表，可再次选择恢复。',
        'card-restore-owner-required': '原负责人已不可用。请选择恢复后的负责人，或暂不指定。',
        'card-restore-owner-unavailable': '所选负责人已不可用。请刷新工作台并重新选择，或暂不指定。',
      }[reason] ?? (needsCheck ? '暂未确认卡片状态。请核对后再决定。' : '暂未确认卡片状态。请刷新工作台核对。');
      if (reportError) reportError(message, needsCheck, needsOwner);
      else setError(message);
    });
  };

  const deleteCard = async (card) => {
    if (hasUnsavedDraft || typeof adapter.deleteCard !== 'function') return false;
    const deleted = await run(async () => {
      const receipt = await adapter.deleteCard(card.id);
      if (receipt?.deleted !== true) throw new Error('未确认卡片已删除。请刷新工作台核对。');
      setWorkspace((old) => ({ ...old, cards: old.cards.filter((item) => item.id !== card.id), cardLinks: (old.cardLinks ?? []).filter((link) => link.cardId !== card.id && link.relatedCardId !== card.id), unassignedTargets: (old.unassignedTargets ?? []).map((target) => target.cardId === card.id ? { ...target, cardId: null, status: 'pending_attribution', attributionQuestion: null } : target) }));
      setSelectedId(null); selectedIdRef.current = null; setDraft(emptyCard()); setEditingCard(false);
      detailOrigin.current = null;
      setComposerCardId((old) => old === card.id ? '' : old);
      setTemporaryAssignmentDraft((old) => old.cardId === card.id ? { cardId: null, agentId: '', reason: '' } : old);
      setSelectedHandoffId(null); setMetricDraft({ name: '', value: '', unit: '', period: '', sourceLabel: '' }); setMetricOpen(false); setMetricConflict(null); setMetricHistory({ key: null, open: false, status: 'idle', items: [] });
      setRelatedCardId('');
      setUnassignedTargetCardDrafts((old) => Object.fromEntries(Object.entries(old).filter(([, targetDraft]) => targetDraft.cardId !== card.id && targetDraft.expectedCardId !== card.id)));
    }, '业务卡片已删除。关联目标回到待归属，已保存的任务和快照可在待办查看。');
    if (deleted) requestAnimationFrame(() => workbenchNav.current?.querySelector('[aria-current="page"]')?.focus());
    return deleted;
  };

  const recordDeskUsage = (handoff, source) => {
    if (typeof adapter.recordGenericArchiveUsage !== 'function') return;
    void Promise.resolve().then(() => adapter.recordGenericArchiveUsage({ handoffId: handoff.id, source })).catch(() => {});
  };

  const completeHandoffSave = (handoff, card, temporary) => {
    setSelectedId(card.id); selectedIdRef.current = card.id; setDraft(card); setEditingCard(false); setActiveTab('todo');
    setComposerCardId(card.id);
    setSelectedHandoffId(handoff.id);
    setComposerOpen(false);
    setWorkspace((old) => ({ ...old, handoffs: [handoff, ...old.handoffs.filter((item) => item.id !== handoff.id)] }));
    setGoal('');
    setTemporaryAssignmentDraft({ cardId: null, agentId: '', reason: '' });
    setHandoffSave(null);
    requestId.current = null;
    detailOrigin.current ??= captureDetailOrigin();
    setHandoffFocusRequest({ handoffId: handoff.id });
    const status = handoff.execution?.status ?? 'pending';
    const next = temporary ? '临时指派仅记录本次任务，当前无法从此处启动。'
      : status === 'pending' ? '任务尚未启动，可在详情查看下一步。' : `当前状态为「${executionStatusText(status, handoff)}」。`;
    setMessage(`交办已保存。${next}`);
    recordDeskUsage(handoff, 'manual');
  };

  const refreshHandoffCardsAndAgents = async (source) => {
    try {
      const latest = await readWithDeadline(readVisibleWorkspace);
      if (source === currentSaveAdapter.current) {
        setWorkspace(old => ({ ...old, cards: latest.cards, agents: latest.agents }));
      }
      return true;
    } catch {
      return false;
    }
  };

  const readOrSaveHandoff = async (attempt, phase, reportError) => {
    const { input } = attempt;
    const label = input.query ? '问题' : '交办';
    setHandoffSave({ attempt, phase });
    try {
      const saved = await readWithDeadline(() => phase === 'checking'
        ? attempt.adapter.getHandoffCreateReceipt({ requestId: attempt.requestId })
        : submitHandoff(attempt.adapter, attempt.input, attempt.requestId));
      if (attempt.adapter !== currentSaveAdapter.current) return;
      if (phase === 'checking' && saved === null) {
        setHandoffSave({ attempt, phase: 'unconfirmed', message: `目前未查到原${label}。可以重试原保存，工作台会识别同一次提交。` });
        return;
      }
      const scope = saved?.snapshot?.queryScope ?? null;
      const scopeMatches = input.queryScope ? scope?.version === input.queryScope.version
        && scope.kind === input.queryScope.kind && Object.keys(scope).length === 2 : scope === null;
      if (!saved?.id || saved.requestId !== attempt.requestId || saved.cardId !== input.cardId || saved.agentId !== input.agentId
        || saved.goal !== input.goal.trim() || !saved.snapshot?.agent || (saved.snapshot.purpose === 'query') !== Boolean(input.query) || !saved.execution
        || !scopeMatches
        || (saved.snapshot.temporaryAssignment?.reason ?? '') !== (input.temporaryReason ?? '')) {
        throw new Error(`${label}回执与本次保存不一致。`);
      }
      if (input.query) completeQuestionSave(saved, attempt.card);
      else completeHandoffSave(saved, attempt.card, Boolean(input.temporaryReason));
    } catch (reason) {
      if (attempt.adapter !== currentSaveAdapter.current) return;
      const canReportRejection = phase === 'saving' || (input.query && phase === 'retrying');
      const rejection = messageOf(reason);
      if (phase !== 'checking' && input.cardId && rejection === 'card-archived') {
        const refreshed = await refreshHandoffCardsAndAgents(attempt.adapter);
        if (attempt.adapter !== currentSaveAdapter.current) return;
        if (!refreshed) setWorkspace(old => ({ ...old, cards: old.cards.filter(card => card.id !== input.cardId) }));
        setHandoffSave(null);
        reportError?.('提交时原业务卡片已归档。请选择可用卡片后重新提交。');
        return;
      }
      if (canReportRejection && rejection === 'handoff-card-owner-changed') {
        const refreshed = await refreshHandoffCardsAndAgents(attempt.adapter);
        if (attempt.adapter !== currentSaveAdapter.current) return;
        setHandoffSave(null);
        reportError?.(refreshed ? '卡片负责人已变更。请核对刚读回的负责人后重新提交。'
          : '卡片负责人已变更，暂时无法读取最新负责人。再次提交时会继续核对。');
        return;
      }
      const rejected = canReportRejection && handoffSaveRejections.get(rejection);
      if (rejected) {
        setHandoffSave(null);
        reportError?.(rejected);
        return;
      }
      setHandoffSave({ attempt, phase: 'unconfirmed', message: phase === 'checking'
        ? `暂时无法核对原${label}。可再次核对或重试原保存。`
        : `尚未确认${label}是否保存。草稿已保留。` });
    }
  };
  const recoverHandoffSave = (phase, reportError) => {
    if (activeHandoffSave?.phase !== 'unconfirmed') return;
    const { attempt } = activeHandoffSave;
    void run(() => attempt.kind === 'target' ? readOrSaveUnassignedTarget(attempt, phase) : readOrSaveHandoff(attempt, phase, reportError));
  };

  const createHandoff = (cardId, reportError) => run(async () => {
    if (activeHandoffSave) return;
    const card = workspace.cards.find((item) => item.id === cardId);
    const temporary = temporaryAssignmentDraft.cardId === cardId && temporaryAssignmentDraft.agentId
      ? { agentId: temporaryAssignmentDraft.agentId, reason: temporaryAssignmentDraft.reason.trim() }
      : null;
    const agentId = temporary?.agentId ?? card?.responsibleAgentId;
    const intent = canSaveUnassignedTarget ? handoffIntent ?? { value: suggestHandoffIntent(goal), source: 'suggestion' } : null;
    if (hasOtherDraft || (selectedCard?.id === cardId && cardDirty)) throw new Error('请先保存或放弃卡片及其他草稿，再保存交办');
    if (!card || !agentId || !goal.trim() || (temporary && !temporary.reason)) throw new Error('请选择可用执行者、填写交办目标和临时指派理由');
    const executor = workspace.agents.find((agent) => agent.id === agentId);
    if (!canAssignCardAgent(executor, card.projectName) || (temporary && executor.projectName !== card.projectName)) throw new Error('当前执行者已不可用，请重新选择后再保存。');
    if (temporaryAssignmentDirty && temporaryAssignmentDraft.cardId !== cardId) throw new Error('临时指派草稿与当前卡片不匹配');
    const signature = JSON.stringify(temporary
      ? [goal.trim(), cardId, agentId, temporary.reason, ...(intent ? [{ intent }] : [])]
      : intent ? [goal.trim(), cardId, agentId, { intent }] : [goal.trim(), cardId, agentId]);
    if (!requestId.current || requestId.current.signature !== signature) {
      requestId.current = { id: globalThis.crypto.randomUUID(), signature };
    }
    const input = {
      goal,
      cardId,
      agentId,
      ...(temporary ? { temporaryReason: temporary.reason } : { requireCardAssignee: true }),
      ...(intent ? { intent } : {}),
    };
    const douyinDraft = pendingDouyinDraftRef.current;
    if (douyinDraft && temporary) throw new Error('抖音观察草稿必须使用业务卡片当前负责 Agent；请清除临时指派后提交');
    if (!douyinDraft) {
      await readOrSaveHandoff({ adapter, input, requestId: requestId.current.id, card }, 'saving', reportError);
      return;
    }
    const handoff = await adapter.createDouyinDraftHandoff({ draftId: douyinDraft.id, accountIdentity: douyinDraft.accountIdentity,
      ...(douyinDraft.editVersion ? { expectedEditVersion: douyinDraft.editVersion } : {}), input: { goal: goal.trim(), cardId, agentId } });
    pendingDouyinDraftRef.current = null;
    setDouyinRefreshNonce((value) => value + 1);
    completeHandoffSave(handoff, card, false);
  }, undefined, reportError);

  const unassignedTargetSignature = (text, intent, project) => JSON.stringify(['unassigned-target', text,
    ...(intent ? [{ intent }] : []), ...(project ? [project] : [])]);
  const unassignedTargetInput = (text, targetRequestId, intent = null, project = null) => {
    const signature = unassignedTargetSignature(text, intent, project);
    if (!targetRequestId.current || targetRequestId.current.signature !== signature) targetRequestId.current = { id: globalThis.crypto.randomUUID(), signature };
    return { requestId: targetRequestId.current.id, goal: text, ...(intent ? { intent } : {}), ...(project ?? {}) };
  };
  const findUnassignedTarget = async (source, input) => {
    const latest = await readWithDeadline(() => typeof source.getWorkspaceOverview === 'function'
      ? source.getWorkspaceOverview(undefined, false, workspaceRef.current) : source.getWorkspace());
    return latest.unassignedTargets?.find(item => item.id && item.requestId === input.requestId && item.goal === input.goal
      && (!input.cardId || input.cardId === item.cardId));
  };
  const persistUnassignedTarget = async (source, input) => {
    const target = await readWithDeadline(() => input.cardId ? source.saveProjectCeoTarget(input)
      : workspace.ceoGoalPlanningCapability === true && typeof source.saveCeoPlanningTarget === 'function'
        ? source.saveCeoPlanningTarget(input) : source.saveUnassignedTarget(input));
    if (!target?.id || target.requestId !== input.requestId || target.goal !== input.goal || input.cardId && input.cardId !== target.cardId) {
      throw new Error('回执与本次目标不一致。');
    }
    if (source !== currentSaveAdapter.current) return null;
    let refreshedWorkspace = null;
    let teamReadbackFailed = false;
    if (target.teamFormation || target.attributionHandoffId) {
      try { refreshedWorkspace = workspaceWithDefaults(await readWithDeadline(() => source.getWorkspace())); }
      catch { teamReadbackFailed = true; }
    }
    let associatedCard = null;
    let cardReadbackFailed = false;
    if (target.cardId && !workspace.cards.some((item) => item.id === target.cardId)) {
      try {
        associatedCard = await readWithDeadline(() => source.getCard(target.cardId));
        if (!associatedCard) cardReadbackFailed = true;
      } catch { cardReadbackFailed = true; }
    }
    if (source !== currentSaveAdapter.current) return null;
    setWorkspace((old) => {
      const current = refreshedWorkspace ?? old;
      const previous = current.unassignedTargets.find((item) => item.id === target.id);
      return {
        ...current,
        cards: associatedCard ? [associatedCard, ...current.cards.filter((item) => item.id !== associatedCard.id)] : current.cards,
        unassignedTargets: [{ ...previous, ...target }, ...current.unassignedTargets.filter((item) => item.id !== target.id)],
      };
    });
    const status = target.teamFormation
      ? `已保存目标。${target.teamFormation.projectName}团队建议：${target.teamFormation.agents.map((agent) => agent.name).join('、') || '暂无匹配的可用成员'}。${target.teamFormation.pendingQuestion ?? ''}${target.teamFormation.missingRoles?.length ? `待确认岗位：${target.teamFormation.missingRoles.join('、')}。` : ''}${teamReadbackFailed ? '项目读回失败，可刷新后查看。' : ''}`
      : target.attributionHandoffId
      ? `已保存目标；CEO语义归属任务状态：${executionStatusText(target.attributionHandoffStatus)}。保存不会启动或重发任务。${teamReadbackFailed ? '任务读回失败，可刷新后查看。' : ''}`
      : target.cardId
      ? cardReadbackFailed ? '归属已保存；卡片读回失败，可刷新后查看；尚未交办。' : '归属已保存；尚未交办。'
      : target.attributionQuestion ? '已保存为待归属；归属问题待确认，尚未交办。' : '已保存为待归属；尚未交办，未创建业务卡片或指定负责人';
    return { target, status };
  };

  const showQuestionDetails = (handoff, { openMemory, openTaskSection } = {}) => {
    detailOrigin.current ??= captureDetailOrigin();
    setLinkedTaskTrail([]);
    setActiveTab('todo');
    setArchivedHandoff(null);
    setSelectedHandoffId(handoff.id);
    setComposerOpen(false);
    if (openTaskSection) setOpenedHandoffDetailIds(old => old.has(handoff.id) ? old : new Set(old).add(handoff.id));
    setHandoffFocusRequest({ handoffId: handoff.id, openMemory, openTaskSection });
  };

  const completeQuestionSave = (handoff, card) => {
    const cardId = card?.id ?? null;
    setSelectedId(cardId); selectedIdRef.current = cardId; setDraft(card ?? emptyCard()); setEditingCard(false);
    setComposerCardId(cardId ?? ''); showQuestionDetails(handoff);
    setWorkspace((old) => ({ ...old, handoffs: [handoff, ...old.handoffs.filter((item) => item.id !== handoff.id)] }));
    setHandoffSave(null);
    setGoal(''); setTemporaryAssignmentDraft({ cardId: null, agentId: '', reason: '' }); requestId.current = null;
    setMessage('问题已保存。请在任务详情查看问答授权。');
  };

  const saveQuestion = (cardId, reportError) => run(async () => {
    if (activeHandoffSave) return;
    const card = cardId ? workspace.cards.find(item => item.id === cardId) : null;
    const agentId = cardId ? card?.responsibleAgentId : directQuestionAgentId;
    const agent = workspace.agents.find(item => item.id === agentId && item.status === 'enabled'
      && (item.projectName == null || item.projectName === (card?.projectName || null)));
    if (cardId) {
      if (hasOtherDraft || (selectedCard?.id === cardId && cardDirty)) throw new Error('请先保存或放弃卡片及其他草稿，再保存问题');
      if (!card || !agent || !goal.trim() || temporaryAssignmentDraft.cardId === cardId && temporaryAssignmentDraft.agentId) {
        throw new Error('请选择有可用负责人的业务卡片并填写问题；提问使用卡片默认负责人');
      }
    } else if (activeTab !== 'todo' || composerCardId || !goal.trim() || !agent || hasOtherDraft || temporaryAssignmentDirty) {
      throw new Error('请填写问题、选择已启用的全局 Agent，并先保存或放弃其他草稿');
    }
    const queryScope = cardId ? null : { version: 1, kind: 'question-only' };
    const signature = JSON.stringify([goal.trim(), cardId, agent.id, { purpose: 'query', ...(queryScope ? { queryScope } : {}) }]);
    if (!requestId.current || requestId.current.signature !== signature) {
      requestId.current = { id: globalThis.crypto.randomUUID(), signature };
    }
    const input = { goal, cardId, agentId: agent.id, query: true, ...(queryScope ? { queryScope } : { requireCardAssignee: true }) };
    await readOrSaveHandoff({ adapter, input, requestId: requestId.current.id, card }, 'saving', reportError);
  }, undefined, reportError);

  const readOrSaveUnassignedTarget = async (attempt, phase) => {
    const { adapter: source, input } = attempt;
    const checking = phase === 'checking';
    setHandoffSave({ attempt, phase });
    try {
      const saved = checking ? { target: await findUnassignedTarget(source, input), status: '已找到本次保存的目标。' }
        : await persistUnassignedTarget(source, input);
      if (source !== currentSaveAdapter.current) return;
      if (!saved?.target) {
        setHandoffSave({ attempt, phase: 'unconfirmed', message: '目前未查到原目标。可以重试原保存，工作台会识别同一次提交。' });
        return;
      }
      const { target, status } = saved;
      if (checking) setWorkspace(old => ({ ...old, unassignedTargets: [target, ...old.unassignedTargets.filter(item => item.id !== target.id)] }));
      const focused = document.activeElement;
      if (focused === document.body || composerRef.current?.contains(focused)) {
        unassignedTargetFocus.current = { targetId: target.id, action: 'saved' };
      }
      setSavedTargetsOpen(true);
      setHandoffSave(null);
      setGoal(''); setTemporaryAssignmentDraft({ cardId: null, agentId: '', reason: '' }); requestId.current = null;
      setMessage(status);
    } catch {
      if (source !== currentSaveAdapter.current) return;
      setHandoffSave({ attempt, phase: 'unconfirmed', message: checking
        ? '暂时无法核对原目标。可再次核对或重试原保存。'
        : '尚未确认目标是否保存。草稿已保留。' });
    }
  };

  const saveUnassignedTarget = (reportError) => run(async () => {
    if (activeHandoffSave) return;
    const text = goal.trim();
    if (activeTab !== 'todo' || composerCardId || !text || text.length > 500 || hasOtherDraft || temporaryAssignmentDirty) throw new Error('请填写不超过 500 字的目标，且先保存或放弃其他草稿');
    const intent = canSaveUnassignedTarget ? handoffIntent ?? { value: suggestHandoffIntent(text), source: 'suggestion' } : null;
    await readOrSaveUnassignedTarget({ kind: 'target', adapter, input: unassignedTargetInput(text, requestId, intent) }, 'saving');
  }, undefined, reportError);

  const finishCeoGoal = (target, control) => {
    setCeoGoal('');
    setCeoOperatingDraft(null);
    ceoRequestId.current = null;
    if (activeTab === 'desk') {
      if (deskFilter !== 'running') setDeskTaskLimit(undefined);
      setDeskFilter(typeof adapter.beginCeoGoal === 'function' ? 'running' : 'attention');
    }
    focusCeoGoalReceipt.current = document.activeElement === control.current;
    setCeoSavedTargetId(target.id);
    setCeoGoalSaveFeedback(null);
    setDeskArchiveGoalRevision(value => value + 1);
  };

  const beginSavedCeoGoal = async (target) => {
    if (typeof adapter.beginCeoGoal !== 'function') return;
    const input = { targetId: target.id };
    let plan;
    try { plan = await readWithDeadline(() => adapter.beginCeoGoal(input)); }
    catch {
      if (adapter !== currentSaveAdapter.current) return;
      plan = await readWithDeadline(() => adapter.getCeoGoalPlan(input)).catch(() => null);
    }
    if (adapter !== currentSaveAdapter.current) return;
    if (!plan || plan.status === 'idle') {
      setMessage('目标已保存。可打开原交办查看进度或请 CEO 自动安排。');
      return;
    }
    setWorkspace((old) => ({ ...old, unassignedTargets: old.unassignedTargets.map((item) =>
      item.id === target.id ? { ...item, ceoGoalProgress: plan } : item) }));
  };

  const saveCeoGoal = () => run(async () => {
    const text = ceoGoal.trim();
    if (!['desk', 'overview'].includes(activeTab) || !text || text.length > 500 || hasOtherDraft || temporaryAssignmentDirty || goal.trim()) {
      setCeoGoalSaveFeedback({ error: '请填写不超过 500 字的目标，且先保存或放弃其他草稿。' });
      return;
    }
    if (typeof adapter.getCeoGoalReadiness === 'function') {
      let readiness;
      try { readiness = await readWithDeadline(() => adapter.getCeoGoalReadiness()); }
      catch {
        setCeoGoalSaveFeedback({ error: '暂时无法核对 CEO 的运行条件，已保留输入。' });
        return;
      }
      if (!readiness?.ready) {
        setCeoGoalSaveFeedback(readiness?.modelConfigured
          ? { error: 'CEO 的执行环境暂未就绪，已保留输入。' }
          : { error: '请先配置 CEO 模型，目标已保留。', configureModel: true });
        return;
      }
    }
    setCeoGoalSaveFeedback({ saving: true });
    setCeoSavedTargetId(null);
    const saved = await persistUnassignedTarget(adapter, unassignedTargetInput(text, ceoRequestId, null, ceoOperatingDraft));
    if (saved) {
      finishCeoGoal(saved.target, ceoGoalSaveButton);
      setMessage('已交给 CEO，正在判断业务归属并安排任务。');
      void beginSavedCeoGoal(saved.target);
    }
  }, undefined, (error) => setCeoGoalSaveFeedback(error === 'douyin-source-snapshot-unavailable'
    ? { error: '所选抖音快照已不可用，原输入已保留。请先在原项目核对账号和快照。' }
    : error === 'github-suggestion-source-unavailable'
      ? { error: 'GitHub 建议的来源或权限已变化，原输入已保留。请在原项目重新核对建议依据。' }
      : { canCheck: true, error: `暂未确认目标已保存。可核对本次保存，或按原内容重试。${error ? ` ${error}` : ''}` }));

  const checkCeoGoalSave = () => run(async () => {
    const attempt = ceoRequestId.current;
    const text = ceoGoal.trim();
    if (!attempt || attempt.signature !== unassignedTargetSignature(text, null, ceoOperatingDraft)) return;
    setCeoGoalSaveFeedback({ checking: true, canCheck: true });
    const target = await findUnassignedTarget(adapter, { requestId: attempt.id, goal: text, ...ceoOperatingDraft });
    if (adapter !== currentSaveAdapter.current) return;
    if (!target) {
      setCeoGoalSaveFeedback({ canCheck: true, error: '暂未查到本次目标。可再次核对，或按原内容重试。' });
      return;
    }
    setWorkspace((old) => ({
      ...old,
      unassignedTargets: [target, ...old.unassignedTargets.filter(item => item.id !== target.id)],
    }));
    finishCeoGoal(target, ceoGoalCheckButton);
    void beginSavedCeoGoal(target);
  }, undefined, () => setCeoGoalSaveFeedback({ canCheck: true, error: '暂时无法核对本次目标。可再次核对，或按原内容重试。' }));

  const persistUnassignedTargetCard = async (target, draft, newCard, shouldFocus) => {
    if (!draft || draft.cardId === (target.cardId ?? null)) return;
    setUnassignedTargetFeedback({ targetId: target.id, message: '正在保存关联…' });
    let saved;
    try {
      saved = await readWithDeadline(() => adapter.updateUnassignedTargetCard({ targetId: target.id,
        cardId: draft.cardId, expectedCardId: draft.expectedCardId }));
      if (adapter !== currentSaveAdapter.current) return;
      if (saved?.id !== target.id || (saved.cardId ?? null) !== draft.cardId) throw new Error('暂时无法核对关联结果。');
    } catch (reason) {
      if (adapter !== currentSaveAdapter.current) return;
      if (messageOf(reason).includes('unassigned-target-version-conflict')) {
        const latest = await readWithDeadline(() => adapter.getWorkspace());
        if (adapter !== currentSaveAdapter.current) return;
        const current = (latest.unassignedTargets ?? []).find((item) => item.id === target.id);
        if (!current) throw new Error('目标记录暂时无法读取。已保留本次选择，请刷新工作台后核对。');
        setWorkspace((old) => ({ ...old, unassignedTargets: old.unassignedTargets.map((item) => item.id === current.id ? current : item) }));
        throw new Error('归属已变化。已显示当前归属并保留本次选择。取消修改后可重新选择。');
      }
      throw new Error(`暂未确认关联已保存。已保留选择，可以重试。 ${messageOf(reason)}`);
    }
    setWorkspace((old) => ({ ...old, unassignedTargets: old.unassignedTargets.map((item) => item.id === saved.id ? { ...item, ...saved,
      handoffId: target.handoffId ?? saved.handoffId ?? null } : item) }));
    let teamReadbackFailed = false;
    if (saved.teamFormation) {
      try {
        const latest = await readWithDeadline(() => adapter.getWorkspace());
        if (adapter !== currentSaveAdapter.current) return;
        setWorkspace(workspaceWithDefaults(latest));
      }
      catch { teamReadbackFailed = true; }
    }
    if (adapter !== currentSaveAdapter.current) return;
    if (shouldFocus()) unassignedTargetFocus.current = { targetId: target.id, action: 'handoff' };
    setUnassignedTargetCardDrafts((old) => { const next = { ...old }; delete next[target.id]; return next; });
    const card = newCard ?? workspace.cards.find(item => item.id === saved.cardId);
    const agent = workspace.agents.find(item => item.id === card?.responsibleAgentId);
    const assigneeReady = card && describeCardAssignee(card, agent).state === 'assigned';
    const message = saved.teamFormation
      ? `关联已保存。${saved.teamFormation.projectName}团队建议：${saved.teamFormation.agents.map((agent) => agent.name).join('、') || '暂无匹配的可用成员'}。${saved.teamFormation.pendingQuestion ?? ''}${saved.teamFormation.missingRoles?.length ? `待确认岗位：${saved.teamFormation.missingRoles.join('、')}。` : ''}${teamReadbackFailed ? '项目读取失败，可刷新后查看。' : ''}`
      : saved.cardId ? '已选好业务卡片。' + (assigneeReady ? '可以创建交办。' : '请先确认卡片负责人。') : '已取消卡片关联，目标仍保留。';
    setUnassignedTargetFeedback({ targetId: target.id, message });
  };

  const saveUnassignedTargetCard = (target, button) => run(() => persistUnassignedTargetCard(
    target, unassignedTargetCardDrafts[target.id], null, () => button === document.activeElement,
  ), undefined, (error) => setUnassignedTargetFeedback({ targetId: target.id, error }));

  const createTaskForUnassignedTarget = async (target, button, action, deskPlan = null) => {
    const isAttribution = action === 'attribution';
    const label = isAttribution ? ' CEO 归属任务' : '交办';
    const method = isAttribution ? 'createUnassignedTargetAttributionHandoff' : 'createUnassignedTargetHandoff';
    const field = isAttribution ? 'attributionHandoffId' : 'handoffId';
    const returnOrigin = deskPlan ? captureDetailOrigin(button) : null;
    let created;
    const saved = await run(async () => {
      setUnassignedTargetFeedback({ targetId: target.id, message: `正在创建${label}…` });
      const handoff = await adapter[method]({ targetId: target.id });
      if (adapter !== currentSaveAdapter.current) return;
      if (deskPlan && (!handoff?.id || handoff.cardId !== target.cardId || handoff.snapshot?.purpose === 'query')) {
        throw new Error('暂时无法核对交办归属。');
      }
      created = handoff;
      if (!isAttribution) recordDeskUsage(handoff, 'ceo');
      if (button === document.activeElement) unassignedTargetFocus.current = { targetId: target.id, action };
      setWorkspace((old) => ({
        ...old,
        handoffs: mergeHandoff(old.handoffs, handoff),
        unassignedTargets: old.unassignedTargets.map((item) => item.id === target.id ? { ...item, [field]: handoff.id } : item),
      }));
      setUnassignedTargetFeedback({ targetId: target.id, message: isAttribution
        ? `已关联${label}，状态为${executionStatusText(handoff.execution?.status, handoff)}。`
        : deskPlan ? '交办已创建。正在打开分工。' : '交办已创建。可以打开任务。' });
    }, undefined, (error) => {
      const attributionChanged = isAttribution && /unassigned-target-(already-attributed|attribution-changed)/.test(error);
      setUnassignedTargetFeedback({
        targetId: target.id,
        error: attributionChanged ? '目标归属已变化。请刷新工作台后核对。' : `暂未确认${label}已创建。可在此重试同一目标。 ${error}`,
      });
    });
    if (saved && deskPlan && created && adapter === currentSaveAdapter.current) {
      const opened = await viewOverviewHandoff(created, { preserveSameCardDraft: true, trigger: button,
        overviewTaskSource: 'desk', returnOrigin, deskArchiveFile: deskPlan.archiveFile, openTaskSection: 'workflow' });
      if (!opened) setUnassignedTargetFeedback({ targetId: target.id, message: '交办已创建。分工暂时未打开，可从原处重试。' });
    }
    return saved;
  };

  const viewHandoff = (handoff, { preserveSameCardDraft = false, openDeliverables = false, openDouyinEvidence = false, openTaskSection, workflowStepId, openMemory = false, openWorkspace = false, deliveryAcceptance = null,
    returnOrigin = captureDetailOrigin(), returningFromLink = null, cardHistoryView, overviewTaskSource, workflowSourceResultId } = {},
    cards = workspace.cards) => {
    const card = cards.find((item) => item.id === handoff.cardId);
    if (handoff.id !== selectedHandoffId && hasUnsavedDraft && !(preserveSameCardDraft && card?.id === selectedId)) { setError('当前有未保存草稿；保存或放弃后再查看其他交办'); return; }
    setWorkflowStepFocus(workflowStepId ? { handoffId: handoff.id, stepId: workflowStepId, sourceResultId: workflowSourceResultId } : null);
    const fromTodoList = activeTab === 'todo' && returnOrigin?.element.closest('.todo-page');
    if (fromTodoList || !selectedCard && !archivedHandoff) detailOrigin.current = returnOrigin;
    if (handoff.cardId === null && handoff.snapshot?.purpose === 'query') {
      setSelectedId(null); selectedIdRef.current = null; setDraft(emptyCard()); setEditingCard(false);
      showQuestionDetails(handoff, { openMemory, openTaskSection });
      setError('');
      return true;
    }
    if (!card) {
      if (fromTodoList || !archivedHandoff) archivedHandoffOriginRef.current = returnOrigin;
      setLinkedTaskTrail([]);
      setArchivedHandoff(handoff);
      setSelectedId(null);
      selectedIdRef.current = null;
      setSelectedHandoffId(null);
      setEditingCard(false);
      setActiveTab('todo');
      setHandoffFocusRequest({ handoffId: handoff.id, openDouyinEvidence, openMemory, openTaskSection });
      setError('');
      return true;
    }
    setArchivedHandoff(null);
    const sourceTask = activeTab === 'todo' && selectedHandoffId !== handoff.id && returnOrigin?.element
      && handoffRefs.current.get(selectedHandoffId)?.contains(returnOrigin.element)
      ? workspace.handoffs.find((item) => item.id === selectedHandoffId) : null;
    if (card.id !== selectedId && !selectCard(card, { keepCardHistory: Boolean(sourceTask || returningFromLink) })) return;
    setLinkedTaskTrail((trail) => {
      if (returningFromLink) return trail.at(-1) === returningFromLink ? trail.slice(0, -1) : trail;
      if (!sourceTask) return trail.length ? [] : trail;
      const activeTrail = trail.at(-1)?.destinationId === sourceTask.id ? trail : [];
      return [...activeTrail, { task: sourceTask, destinationId: handoff.id, origin: returnOrigin }];
    });
    setSelectedHandoffId(handoff.id);
    setOpenedHandoffDetailIds(old => old.has(handoff.id) ? old : new Set(old).add(handoff.id));
    setDeliveryFocusByTask(old => {
      const prior = old[handoff.id];
      if (!deliveryAcceptance && !prior?.target) return old;
      const revision = deliveryAcceptance ? (prior?.revision ?? 0) + 1 : prior.revision;
      return { ...old, [handoff.id]: { revision, target: deliveryAcceptance } };
    });
    setHandoffFocusRequest({ handoffId: handoff.id, openDeliverables, openDouyinEvidence, openTaskSection, openMemory, openWorkspace,
      openRecord: Boolean(deliveryAcceptance || sourceTask || cardHistoryView), linkedOrigin: returningFromLink?.origin });
    if (['desk', 'overview', 'aiWork'].includes(activeTab) || cardHistoryView || openMemory
      || overviewTaskSource === 'agent-archive' || overviewTaskSource === 'videoEditing') setActiveTab('todo');
    return true;
  };
  const restoreTaskReadOrigin = ({ returnOrigin, cardHistoryView, overviewTaskView, overviewTaskSource, overviewTaskFallback }, task) => {
    const fromCard = overviewTaskSource === 'card';
    const origin = fromCard && !matchesOverviewCardTask(returnOrigin?.element, task.id, task.cardId) ? null : returnOrigin;
    return restoreDetailOrigin(origin, () => {
      if (overviewTaskSource === 'desk') {
        deskTasksHeading.current?.focus();
      } else if (overviewTaskSource === 'report' || overviewTaskSource === 'patrol') {
        focusCeoTaskSource(overviewTaskSource);
      } else if (overviewTaskSource === 'card-archive') {
        (overviewListPane.current?.querySelector('.overview-card-archives > summary') ?? overviewListControl.current)?.focus();
      } else if (overviewTaskSource === 'agent-archive') {
        (overviewTaskFallback?.isConnected ? overviewTaskFallback : workbenchNav.current?.querySelector('[aria-current="page"]'))?.focus();
      } else if (overviewTaskView) {
        const viewControl = (overviewTaskView === 'projects' ? overviewProjectControl : overviewListControl).current;
        const projectPeriod = overviewTaskFallback?.getClientRects().length ? overviewTaskFallback : null;
        const pane = overviewTaskView === 'projects' ? overviewProjectPane.current : overviewListPane.current;
        (projectPeriod ?? (fromCard ? pane?.querySelector('input[type=search]') : null) ?? viewControl)?.focus();
      } else {
        const fallback = cardHistoryView
          ? detailRef.current?.querySelector('.card-run-history-search input') ?? cardDetailHeadingRef.current
          : todoResultsRef.current;
        fallback?.focus();
      }
    }, () => clearStickyCeoToolbar(origin.element, overviewSupportRef.current));
  };

  const viewOverviewHandoff = async (summary, options) => {
    if (busyRef.current || workspaceBootPending) return false;
    const fromOverviewRow = options?.overviewTaskSource === 'card' || options?.overviewTaskSource === 'project';
    const fromDesk = options?.overviewTaskSource === 'desk';
    const fromCeoTaskSource = options?.overviewTaskSource === 'report' || options?.overviewTaskSource === 'patrol';
    options = { returnOrigin: captureDetailOrigin(options?.trigger), overviewTaskView: fromOverviewRow ? overviewView : undefined, ...options };
    const open = (handoff, cards, detailWorkspace) => {
      let navigation = options;
      if ((fromOverviewRow || fromDesk) && !handoff.githubUpgradeStatus) {
        const deliveryList = detailWorkspace?.pendingDeliveryAcceptances;
        const workflowIds = detailWorkspace?.completedWorkflowHandoffIds;
        const activeSteps = detailWorkspace?.activeWorkflowSteps;
        const completed = workflowIds ? new Set(workflowIds) : completedWorkflowIds;
        const steps = activeSteps ? new Map(activeSteps.map(step => [step.handoffId, step])) : activeWorkflowByTask;
        const deliveryIds = deliveryList ? new Set(deliveryList.map(item => item.handoffId)) : pendingDeliveryIds;
        const status = taskDisplayStatus(handoff, completed, deliveryIds, steps);
        const review = fromDesk && handoff.execution?.status === 'completed' && (detailWorkspace?.reviewRequests ?? workspace.reviewRequests)
          .find(item => item.handoffId === handoff.id && item.resultBinding !== 'stale');
        if (review?.status === 'pending_user') {
          navigation = { ...options, openTaskSection: 'review' };
        } else if (status === 'awaiting_acceptance') {
          const deliveries = (deliveryList ?? workspace.pendingDeliveryAcceptances ?? []).filter(item => item.handoffId === handoff.id);
          const delivery = deliveries.length === 1 ? deliveries[0] : null;
          navigation = { ...options, openTaskSection: 'workflow',
            deliveryAcceptance: delivery ? { stepId: delivery.stepId, attempt: delivery.attempt }
              : deliveries.length > 1 ? { choosePending: true } : null };
        } else if (status === 'workflow_followup') {
          const step = steps.get(handoff.id);
          const ceoTarget = detailWorkspace
            ? detailWorkspace.unassignedTargets?.find(target => target.handoffId === handoff.id)
            : ceoTargetsByHandoff.get(handoff.id);
          navigation = { ...options, openTaskSection: 'workflow',
            workflowStepId: step?.status === 'planned' && ceoAuthorizationPending(ceoTarget)
              ? undefined : step?.stepId };
        } else if (fromDesk && (options.openDeskDecision || canArrangeSavedAssignment(handoff))) {
          navigation = { ...options, openTaskSection: 'workflow' };
        } else if (fromDesk && status === 'completed') {
          if (review && (!options.deskArchiveFile || !completed.has(handoff.id))) {
            navigation = { ...options, openTaskSection: 'review' };
          } else if (completed.has(handoff.id)) {
            const receipts = detailWorkspace?.completedWorkflowDeliverySummaries ?? workspace.completedWorkflowDeliverySummaries;
            navigation = { ...options, openTaskSection: 'workflow',
              deliveryAcceptance: options.deskArchiveFile && receipts?.some(item => item.handoffId === handoff.id) ? { latestReceipt: true } : null };
          } else if (!options.deskArchiveFile && hasReviewableTaskResult(handoff)) {
            navigation = { ...options, openTaskSection: 'review' };
          } else if (completedResultForHandoff(handoff)) {
            navigation = { ...options, openTaskSection: 'deliverables' };
          }
        }
      }
      const opened = viewHandoff(handoff, navigation, cards);
      if (opened && options.cardHistoryView) {
        setCardHistoryOrigin({ tab: activeTab, cardId: summary.cardId, view: { ...options.cardHistoryView, taskId: summary.id } });
      } else if (opened && (['card', 'agent-archive'].includes(options.overviewTaskSource) || options.returnOrigin?.element.closest('.todo-page'))) {
        setCardHistoryOrigin(null);
      }
      if (opened && options.overviewTaskSource) {
        const task = fromOverviewRow ? { view: options.overviewTaskView,
          section: options.overviewTaskSource, taskId: summary.id, cardId: summary.cardId, goal: summary.goal } : null;
        if (task && !options.overviewReturnShortcut) setOverviewTaskReturn(null);
        setOverviewTaskOrigin({ section: options.overviewTaskSource, location: options.returnOrigin, fallback: options.overviewTaskFallback,
          task, deskArchiveFile: options.deskArchiveFile, deskHandoffId: fromDesk ? handoff.id : null,
          deskReturnGoal: options.deskReturnGoal });
      }
      else if (opened && options.returnOrigin?.element.closest('.todo-page')) setOverviewTaskOrigin(null);
      return opened;
    };
    setTaskOpenFeedback(null);
    const { expectedAgentId, expectedCardId, sourceTaskAction } = options;
    const sourceMismatch = '来源任务的原执行请求或会话已变化。请刷新工作台后再核对。';
    const cardMismatch = '任务所属卡片与当前来源不一致。';
    const agentMismatch = options.overviewTaskSource === 'agent-archive' ? '任务不属于该归档成员。' : '任务归属与返工回执不一致。';
    const bindingError = (task) => {
      if (options.cardHistoryView && task.cardId !== summary.cardId) return '任务所属卡片与当前历史记录不一致。';
      if (((fromOverviewRow || fromCeoTaskSource || fromDesk) && task.cardId !== summary.cardId)
        || (expectedCardId !== undefined && task.cardId !== expectedCardId)) return cardMismatch;
      if (expectedAgentId && (task.cardId !== summary.cardId || task.agentId !== expectedAgentId)) return agentMismatch;
      if (sourceTaskAction && !todoActionMatchesTask(sourceTaskAction, task)) return sourceMismatch;
      return null;
    };
    const readCurrentArchiveTask = Boolean(options.deskArchiveFile && canUseTaskScope);
    if (!readCurrentArchiveTask && !options.requireTaskRead && !hasPartialWorkspace && !expectedAgentId && expectedCardId === undefined && !bindingError(summary)) return open(summary);
    if (!readCurrentArchiveTask && (!hasPartialWorkspace || (detailCardId !== undefined && workspace.detailCardId === detailCardId))) {
      const saved = workspace.handoffs.find((task) => task.id === summary.id
        && (!hasPartialWorkspace || task.cardId === workspace.detailCardId));
      if (saved && !bindingError(saved)) return open(saved);
    }
    const controller = new AbortController();
    taskOpenAttempt.current = controller;
    const sourceTaskId = activeTab === 'todo' && detailRef.current?.contains(options.returnOrigin?.element) ? selectedHandoffId : null;
    const attempt = { summary, options, sourceTaskId };
    setTaskOpenFeedback({ ...attempt, status: 'loading' });
    let result;
    let readError;
    const found = await run(async () => {
      result = await readWithDeadline(async (signal) => {
        let detailWorkspace;
        let handoff;
        if (canUseTaskScope) {
          const cardId = summary.cardId ?? null;
          const currentIds = workspace.detailCardId === cardId
            ? workspace.handoffs.filter(task => task.cardId === cardId).map(task => task.id) : [];
          const next = await readTaskHistory(cardId, [...currentIds, summary.id]);
          signal.throwIfAborted();
          if (!hasWorkspaceHistory(next, cardId)) throw new Error('当前任务详情不可用。');
          handoff = next.handoffs.find((task) => task.id === summary.id);
          if (handoff) detailWorkspace = next;
          else if (next.unreadableHandoffs?.some((task) => task.handoffId === summary.id)) throw new Error('当前任务详情不可用。');
        }
        if (!handoff) handoff = await adapter.getHandoff(summary.id);
        if (handoff?.id !== summary.id || typeof handoff.requestId !== 'string' || !handoff.snapshot?.agent || !handoff.execution) {
          throw new Error('当前任务详情不可用。');
        }
        const mismatch = bindingError(handoff);
        if (mismatch) throw new Error(mismatch);
        return { handoff, detailWorkspace };
      }, controller);
    }, undefined, (reason) => { readError = reason; });
    if (taskOpenAttempt.current !== controller) return false;
    taskOpenAttempt.current = null;
    if (controller.signal.reason?.name === 'AbortError') {
      setTaskOpenFeedback(null);
      restoreTaskReadOrigin(options, summary);
      return false;
    }
    if (!found) {
      const reason = readError ?? '当前任务详情不可用。';
      const knownReason = ['读取超过 15 秒', '当前任务详情不可用。', '任务所属卡片与当前历史记录不一致。', cardMismatch, agentMismatch, sourceMismatch].includes(reason);
      const message = !knownReason && options.deskArchiveFile ? '暂时无法读取原任务。可以重试，当前档案会保留。'
        : !knownReason && (options.cardHistoryView || fromOverviewRow || fromDesk || fromCeoTaskSource
        || ['card-archive', 'agent-archive'].includes(options.overviewTaskSource)) ? '暂时无法读取这条交办。可以在此重试，当前筛选会保留。'
        : !knownReason && sourceTaskId ? '暂时无法读取关联任务。可以重试，当前详情会保留。' : reason;
      setTaskOpenFeedback({ ...attempt, status: 'failed', reason: message });
      return false;
    }
    setTaskOpenFeedback(null);
    const { handoff, detailWorkspace } = result;
    const opened = open(handoff, detailWorkspace?.cards ?? options?.cards ?? workspace.cards, detailWorkspace);
    if (opened && detailWorkspace) setWorkspace((old) => workspaceWithDefaults({
      ...detailWorkspace, archiveBindingId: detailWorkspace.archiveBindingId ?? old.archiveBindingId,
    }));
    else if (opened && (expectedAgentId || expectedCardId !== undefined || sourceTaskAction)) setWorkspace((old) => ({ ...old, handoffs: mergeHandoff(old.handoffs, handoff),
      ...(old.detailCardId === handoff.cardId && Array.isArray(old.detailHandoffIds)
        ? { detailHandoffIds: [...new Set([...old.detailHandoffIds, handoff.id])] } : {}) }));
    return opened;
  };
  const openHistoryBody = async (item) => {
    setOpenedHandoffDetailIds(old => old.has(item.id) ? old : new Set(old).add(item.id));
    if (item.execution?.status === 'pending' && item.snapshot?.purpose !== 'query') {
      setManagedSessionChoices((old) => {
        const previous = old[item.id];
        if (!previous?.refreshOnOpen) return old;
        return { ...old, [item.id]: { ...previous, refreshOnOpen: false, refreshVersion: previous.refreshVersion + 1 } };
      });
    }
    const requests = historyEntryRequests.current;
    if (!Array.isArray(workspace.detailHandoffIds) || typeof item.requestId === 'string'
      || busyRef.current || requests.has(item.id)) return;
    const controller = new AbortController();
    requests.set(item.id, controller);
    const writeEpoch = writeEpochRef.current;
    const revision = workspace.workspaceRevision;
    setHistoryEntryReads((old) => new Map(old).set(item.id, { status: 'loading' }));
    try {
      const readEntry = workspace.taskHistoryEntryCapability === true && typeof adapter.getTaskHistoryEntry === 'function';
      const entry = await readWithDeadline(async () => readEntry ? adapter.getTaskHistoryEntry(item.id)
        : { handoff: await adapter.getHandoff(item.id) }, controller);
      if (requests.get(item.id) !== controller || historyScopeRef.current !== historyScope) return;
      const { handoff: full, reviewRequests, executionPermissionRequests, nativeTextAuthorization } = entry ?? {};
      if (full?.id !== item.id || full.cardId !== item.cardId || full.agentId !== item.agentId
        || typeof full.requestId !== 'string' || !full.snapshot?.agent || !full.execution
        || (readEntry && [reviewRequests, executionPermissionRequests].some(records =>
          !Array.isArray(records) || records.some(record => record?.handoffId !== full.id)))
        || (readEntry && nativeTextAuthorization !== null && nativeTextAuthorization?.handoffId !== full.id)) {
        throw new Error('当前任务详情不可用。');
      }
      if (writeEpochRef.current !== writeEpoch || workspaceRef.current.workspaceRevision !== revision) {
        throw new Error('task-history-scope-changed');
      }
      const row = handoffRefs.current.get(item.id);
      const trigger = row?.querySelector('button[data-history-entry-read]');
      if (trigger && trigger.ownerDocument.activeElement === trigger) revealTaskControl(row.querySelector(':scope > summary'), detailRef.current, 'nearest');
      historyMergeEpoch.current += 1;
      setWorkspace(old => {
        if (historyScopeRef.current !== historyScope || writeEpochRef.current !== writeEpoch
          || old.detailCardId !== item.cardId || old.workspaceRevision !== revision
          || old.handoffs.some(task => task.id === item.id && typeof task.requestId === 'string')) return old;
        const next = { ...old, handoffs: mergeHandoff(old.handoffs, full) };
        if (readEntry) {
          next.reviewRequests = mergeTaskHistoryRecords(old.reviewRequests, reviewRequests, full.id);
          next.executionPermissionRequests = mergeTaskHistoryRecords(old.executionPermissionRequests, executionPermissionRequests, full.id);
          next.nativeTextAuthorizations = (old.nativeTextAuthorizations ?? []).filter(grant => grant.handoffId !== full.id)
            .concat(nativeTextAuthorization ? [nativeTextAuthorization] : []);
        }
        return next;
      });
      setHistoryEntryReads((old) => {
        const next = new Map(old);
        next.delete(item.id);
        return next;
      });
    } catch (reason) {
      if (requests.get(item.id) !== controller) return;
      const error = reason?.name === 'TimeoutError' ? '任务详情读取超过 15 秒。可以重试。'
        : reason?.message === 'task-history-scope-changed' ? '工作台数据已更新。请重新读取这条任务。'
          : '暂时无法读取这条任务的详情。可以重试。';
      setHistoryEntryReads((old) => new Map(old).set(item.id, { status: 'failed', error }));
    } finally {
      if (requests.get(item.id) === controller) requests.delete(item.id);
    }
  };
  const finishDeliveryFocus = useCallback((handoffId, target) => setDeliveryFocusByTask(old => {
    const entry = old[handoffId];
    return entry?.target === target ? { ...old, [handoffId]: { ...entry, target: null } } : old;
  }), []);
  const finishWorkflowStepFocus = useCallback(target => setWorkflowStepFocus(old => old === target ? null : old), []);
  const viewDouyinHandoff = (handoff) => {
    if (!viewHandoff(handoff, { preserveSameCardDraft: true, openDouyinEvidence: true })) return false;
    setWorkspace(old => old.handoffs.some(item => item.id === handoff.id) ? old
      : { ...old, handoffs: mergeHandoff(old.handoffs, handoff) });
    return true;
  };

  const returnFromArchivedHandoff = () => {
    const origin = archivedHandoffOriginRef.current;
    archivedHandoffOriginRef.current = null;
    setArchivedHandoff(null);
    if (returnToOverviewTaskSource()) return;
    if (archivedFromCardHistory) {
      setCardHistoryOrigin(null);
      detailOrigin.current = null;
      returnToMissingHistoryCardSource();
      return;
    }
    restoreDetailOrigin(origin, () => todoResultsRef.current?.focus());
  };

  const syncWorkflowTodo = useCallback((workflow) => {
    if (workflow.status === 'child' || workflow.parentHandoffId) {
      setWorkflowChildren(previous => {
        const tasks = new Map(previous?.adapter === adapter ? previous.tasks : undefined);
        tasks.set(workflow.handoffId, workflow);
        return { adapter, tasks };
      });
      return;
    }
    const current = pendingWorkflowDeliveryAcceptances(workflow);
    const receipt = completedWorkflowDeliverySummary(workflow);
    const active = activeWorkflowStep(workflow);
    const manualDeliveries = new Set(workflow.manualDeliveryChildIds);
    const project = tasks => tasks?.map(task => manualDeliveries.has(task.id) ? projectManualDeliveryStatus(task) : task);
    setWorkspace(old => {
      if (!Array.isArray(old.pendingDeliveryAcceptances)) return old;
      const completed = old.completedWorkflowHandoffIds?.filter(id => id !== workflow.handoffId);
      if (completed && ['complete', 'archived'].includes(workflow.status)) completed.push(workflow.handoffId);
      const summaries = (old.completedWorkflowDeliverySummaries ?? []).filter(item => item.handoffId !== workflow.handoffId);
      if (receipt) summaries.push(receipt);
      const activeSteps = (old.activeWorkflowSteps ?? []).filter(item => item.handoffId !== workflow.handoffId);
      if (active) {
        const prior = old.activeWorkflowSteps?.find(item => item.handoffId === active.handoffId && item.stepId === active.stepId
          && item.attempt === active.attempt && item.status === active.status);
        const recordedAt = !active.recordedAt || Date.parse(prior?.recordedAt) > Date.parse(active.recordedAt)
          ? prior?.recordedAt ?? active.recordedAt : active.recordedAt;
        const step = workflow.steps.find(item => item.id === active.stepId);
        const readTask = id => old.handoffs.find(item => item.id === id) ?? old.overviewHandoffs?.find(item => item.id === id);
        const root = readTask(active.handoffId);
        const progress = active.status === 'dispatched' && workflowExecutionProgress(step, root, readTask(step?.childHandoffId));
        const returnedReviewHandoffId = active.status === 'rework'
          && workflowReturnedReviewHandoffId(step, root, readTask(step?.review?.reviewTask?.handoffId));
        activeSteps.push({ ...active, recordedAt, ...(progress && { executionProgress: progress }),
          ...(returnedReviewHandoffId && { returnedReviewHandoffId }) });
      }
      return {
        ...old, pendingDeliveryAcceptances: [...current, ...old.pendingDeliveryAcceptances.filter(item => item.handoffId !== workflow.handoffId)],
        completedWorkflowDeliverySummaries: summaries, activeWorkflowSteps: activeSteps,
        ...(manualDeliveries.size ? { handoffs: project(old.handoffs), overviewHandoffs: project(old.overviewHandoffs) } : {}),
        // Keep the Host's projection for live refreshes. Publishing a detail read or a write receipt
        // to the task list must not start another read of that same workflow.
        workflowReadSource: old.workflowReadSource ?? {
          activeWorkflowSteps: old.activeWorkflowSteps,
          pendingDeliveryAcceptances: old.pendingDeliveryAcceptances,
          completedWorkflowDeliverySummaries: old.completedWorkflowDeliverySummaries,
        },
        ...(completed ? { completedWorkflowHandoffIds: completed } : {}),
      };
    });
  }, [adapter]);
  const readCurrentTaskWorkspace = async (additionalHandoffId) => {
    const current = workspaceRef.current;
    const cardId = current.detailCardId;
    const epoch = writeEpochRef.current;
    const scoped = cardId !== undefined && cardId === detailCardIdRef.current;
    const ids = scoped ? current.handoffs.filter(task => task.cardId === cardId).map(task => task.id) : [];
    if (additionalHandoffId && !ids.includes(additionalHandoffId)) ids.push(additionalHandoffId);
    const next = scoped ? await readTaskHistory(cardId, ids) : await adapter.getWorkspace();
    if (!hasWorkspaceHistory(next, cardId)) throw new Error('完整任务记录不可用。');
    if (scoped && (cardId !== detailCardIdRef.current || epoch !== writeEpochRef.current)) throw new Error('工作区已变化，请重新读取。');
    return next;
  };
  const readVisibleWorkspace = () => useOverviewForTabRef.current
    ? adapter.getWorkspaceOverview(undefined, includeCatalogRef.current, workspaceRef.current) : readCurrentTaskWorkspace();
  const runGoalWorkflowAction = async (input) => {
    let saved = null;
    let planError;
    let receiptError;
    let assignmentError;
    let assignment;
    let recoveredAssignment = false;
    let assignmentDetailUnavailable = false;
    let dispatchError;
    let dispatch;
    let dispatchDetailUnavailable = false;
    const planning = input.action === 'plan';
    const returningDelivery = input.action === 'return-delivery';
    const savingOwnerStep = input.ownerSave != null;
    const recheckingArchive = input.action === 'read-archive';
    const archiving = input.action === 'archive' || recheckingArchive;
    const recheckingDispatch = input.action === 'read-dispatch';
    const dispatching = input.action === 'dispatch' || recheckingDispatch;
    const recheckingReview = input.action === 'read-review-assignment';
    const assigningReview = input.action === 'assign-review' || recheckingReview;
    const ok = await run(async () => {
      try {
        if (input.action === 'accept-delivery') {
          const { action, ...acceptance } = input;
          saved = await readWithDeadline(() => adapter.recordGoalWorkflowDeliveryAcceptance(acceptance));
          const step = saved?.handoffId === acceptance.handoffId && Array.isArray(saved.steps)
            ? saved.steps.find(item => item.id === acceptance.stepId) : null;
          const attempt = reviewedDeliveryAttempt(step, step?.review);
          const receipt = attempt?.deliveryAcceptance;
          if (attempt?.attempt !== acceptance.attempt || attempt?.resultDigest !== acceptance.resultDigest
            || receipt?.resultDigest !== acceptance.resultDigest || typeof receipt?.acceptedAt !== 'string'
            || (receipt.note ?? null) !== (acceptance.note ?? null)
            || JSON.stringify(receipt.fileEvidence ?? null) !== JSON.stringify(acceptance.fileEvidence ?? null)) {
            throw new Error('goal-workflow-delivery-acceptance-unconfirmed');
          }
        } else if (returningDelivery) {
          const hasReturnReceipt = (value) => {
            const step = value?.handoffId === input.handoffId && Array.isArray(value.steps) ? value.steps.find(item => item.id === input.stepId) : null;
            const attempt = step?.attempts?.at(-1);
            return value?.status === 'active' && step?.status === 'rework' && attempt?.attempt === input.attempt
              && attempt.resultDigest === input.resultDigest && attempt.review?.ownerDeliveryReturn === true && attempt.review.note === input.note;
          };
          try { saved = await readWithDeadline(() => adapter.updateGoalWorkflow(input)); }
          catch { /* Reconcile the current result without writing again. */ }
          if (!hasReturnReceipt(saved)) saved = await readWithDeadline(() => adapter.getGoalWorkflow(input.handoffId));
          if (!hasReturnReceipt(saved)) throw new Error('goal-workflow-delivery-return-unconfirmed');
        } else if (archiving) {
          saved = await readWithDeadline(() => recheckingArchive
            ? adapter.getGoalWorkflow(input.handoffId) : adapter.updateGoalWorkflow(input));
          const archived = saved?.status === 'archived' && typeof saved.archivedAt === 'string' && Number.isFinite(Date.parse(saved.archivedAt));
          if (saved?.handoffId !== input.handoffId || !Array.isArray(saved.steps)
            || !(archived || (recheckingArchive && saved.status === 'complete'))) {
            throw new Error('goal-workflow-archive-unconfirmed');
          }
        } else if (planning || savingOwnerStep || input.action === 'dispatch' || input.action === 'assign-review') {
          saved = await readWithDeadline(() => adapter.updateGoalWorkflow(input));
        } else if (!recheckingReview && !recheckingDispatch) {
          saved = await adapter.updateGoalWorkflow(input);
        }
      }
      catch (reason) {
        if (planning) {
          planError = goalWorkflowPlanError(reason);
          return;
        }
        if (input.action === 'accept-delivery' || returningDelivery || archiving || savingOwnerStep) {
          receiptError = reason || new Error(archiving ? 'goal-workflow-archive-unconfirmed' : 'goal-workflow-delivery-acceptance-unconfirmed');
          return;
        }
        if (dispatching) dispatchError = reason;
        else if (assigningReview) assignmentError = reason;
        else throw reason;
        // Let the user decide when to read the original operation after a write timeout.
        if (reason?.name === 'TimeoutError') return;
      }
      if (dispatching) {
        dispatch = matchingWorkflowDispatch(workflowDispatchStep(saved, input), input);
        if (!dispatch) {
          let latest;
          try { latest = await readWithDeadline(() => adapter.getGoalWorkflow(input.handoffId)); }
          catch (reason) { if (reason?.name === 'TimeoutError') dispatchError = reason; }
          const current = workflowDispatchStep(latest, input);
          dispatch = matchingWorkflowDispatch(current, input);
          const stillDispatchable = current && current.attempt === input.attempt && ['planned', 'rework'].includes(current.status);
          saved = current && (recheckingDispatch || !stillDispatchable) ? latest : null;
        }
        if (!dispatch) return;
      }
      if (assigningReview) {
        assignment = matchingWorkflowReviewAssignment(saved, input);
        if (!assignment) {
          let latest;
          try { latest = await readWithDeadline(() => adapter.getGoalWorkflow(input.handoffId)); }
          catch (reason) { if (reason?.name === 'TimeoutError') assignmentError = reason; }
          saved = latest?.handoffId === input.handoffId && Array.isArray(latest.steps) ? latest : null;
          assignment = matchingWorkflowReviewAssignment(saved, input);
          if (!assignment) return;
          recoveredAssignment = true;
        }
      }
      if (dispatching || assigningReview) {
        try {
          const relatedTaskId = dispatch?.childHandoffId ?? assignment.handoffId;
          const latest = await readWithDeadline(() => readCurrentTaskWorkspace(relatedTaskId));
          const relatedTask = latest.handoffs.find(item => item.id === relatedTaskId);
          const source = workspaceRef.current.handoffs.find(item => item.id === input.handoffId);
          if (!source || relatedTask?.agentId !== (dispatch ? input.agentId : input.reviewerAgentId)
            || relatedTask?.cardId !== source.cardId) {
            throw new Error('goal-workflow-related-task-read-unconfirmed');
          }
          const unreadableHandoffs = latest.unreadableHandoffs ?? [];
          const unreadableIds = new Set(unreadableHandoffs.map(({ handoffId }) => handoffId));
          setWorkspace((old) => old.detailCardId !== undefined
            ? workspaceWithDefaults({ ...latest, archiveBindingId: latest.archiveBindingId ?? old.archiveBindingId })
            : { ...old, unreadableHandoffs, handoffs: mergeHandoffLists(
            old.handoffs.filter((handoff) => !unreadableIds.has(handoff.id)), latest.handoffs,
          ) });
        } catch {
          if (assignment) assignmentDetailUnavailable = true;
          else dispatchDetailUnavailable = true;
        }
      }
    }, planning || savingOwnerStep || input.action === 'accept-delivery' || returningDelivery || archiving || assigningReview || dispatching ? undefined : '目标工作流已更新');
    if (planError) throw planError;
    if (receiptError) throw receiptError;
    if (ok) {
      if (!savingOwnerStep && saved?.handoffId === input.handoffId && Array.isArray(saved.steps)) syncWorkflowTodo(saved);
      if (dispatching) {
        if (dispatchDetailUnavailable) setMessage('子任务派发已确认，任务详情暂不可用。');
        else if (dispatch) setMessage('已确认本轮子任务派发');
        else if (saved) setMessage('已读取当前步骤，请核对轮次和执行 Agent。');
        else if (dispatchError?.name === 'TimeoutError') setError('派发结果暂未确认。请使用「核对派发状态」。');
        else setError(dispatchError ? `${messageOf(dispatchError)}。派发结果待核对，请使用「核对派发状态」。`
          : '派发结果待核对，请使用「核对派发状态」。');
      } else if (assigningReview) {
        if (assignmentDetailUnavailable) setMessage('复核分配已确认，任务详情暂不可用。请使用「读取复核任务详情」。');
        else if (assignment) setMessage(recoveredAssignment ? '已核对本轮独立复核任务' : '已创建独立复核任务');
        else setError(['goal-workflow-review-binding-changed', 'goal-workflow-reviewer-binding-conflict', 'goal-workflow-reviewer-unavailable',
          'goal-workflow-continuation-owns-review', 'goal-workflow-step-not-reviewable'].includes(assignmentError?.message)
          ? messageOf(assignmentError) : saved ? '已读取当前工作流，尚未核对到本次复核分配。'
            : '独立复核任务创建结果暂未确认。请使用「核对复核分配」。');
      } else if (input.action === 'accept-delivery') {
        // The saved workflow already contains the acceptance receipt.
        setMessage('已保存本轮交付的用户验收');
      } else if (returningDelivery) {
        setMessage('已保存退回意见，相关步骤待返工。');
      } else if (archiving) {
        setMessage(saved.status === 'archived' ? '工作流已归档' : '工作流尚未归档，可核对后再提交。');
      } else if (!planning && !savingOwnerStep) {
        setGoalWorkflowRefreshNonce((value) => value + 1);
      }
    }
    return ok ? saved : null;
  };

  const readManualPatrolWorkspace = async () => {
    const latest = await readWithDeadline(() => adapter.getWorkspace());
    if (!Array.isArray(latest?.cards) || !Array.isArray(latest?.agents) || !Array.isArray(latest?.handoffs)) {
      throw new Error('工作台返回的记录不完整。');
    }
    setWorkspace(workspaceWithDefaults(latest));
  };

  const runCeoManualPatrol = () => run(async () => {
    setManualPatrolFeedback({ status: 'saving' });
    let snapshot;
    try {
      snapshot = await readWithDeadline(() => adapter.runCeoManualPatrol());
      if (!snapshot?.id) throw new Error('巡查回执缺失');
    } catch {
      setManualPatrolFeedback({ status: 'needs-read', confirmed: false });
      return;
    }
    setWorkspace((old) => ({ ...old, ceoManualPatrol: snapshot,
      ceoManualReviewHandoff: old.ceoManualReviewHandoff?.id === snapshot.analysisHandoffId ? old.ceoManualReviewHandoff : null,
    }));
    setManualPatrolFeedback({ status: 'reading', confirmed: true });
    try {
      await readManualPatrolWorkspace();
      setManualPatrolFeedback({ status: 'ready', confirmed: true });
    } catch {
      setManualPatrolFeedback({ status: 'needs-read', confirmed: true });
    }
  });

  const refreshCeoManualPatrol = () => run(async () => {
    const confirmed = manualPatrolFeedback?.confirmed;
    setManualPatrolFeedback({ status: 'reading', confirmed, retried: true });
    try {
      await readManualPatrolWorkspace();
      setManualPatrolFeedback({ status: 'ready', confirmed, retried: true });
    } catch {
      setManualPatrolFeedback({ status: 'needs-read', confirmed, retried: true });
    }
  });

  const createCeoManualReviewHandoff = async () => {
    let handoff = null;
    await run(async () => {
      handoff = await adapter.createCeoManualReviewHandoff();
      const latest = await adapter.getWorkspace();
      setWorkspace(workspaceWithDefaults(latest));
    }, 'CEO 分析任务已创建，需手动开始');
    if (handoff) viewHandoff(handoff);
  };

  const prepareCeoScheduleIntake = async () => {
    await run(async () => {
      await adapter.prepareCeoScheduleIntake();
      setWorkspace(workspaceWithDefaults(await adapter.getWorkspace()));
    }, '定时接收会话状态已更新');
  };

  const createCeoSchedule = async (selector, maxOccurrences) => {
    await run(async () => {
      await adapter.createCeoSchedule({ selector, maxOccurrences });
      setWorkspace(workspaceWithDefaults(await adapter.getWorkspace()));
    }, 'DSH Schedule 已创建并绑定');
  };

  const disableCeoSchedule = async () => {
    await run(async () => {
      await adapter.disableCeoSchedule();
      setWorkspace(workspaceWithDefaults(await adapter.getWorkspace()));
    }, '已停用工作台 Schedule 接收');
  };

  const runLocalTextAction = async (method, input, success) => {
    let saved = null;
    const ok = await run(async () => {
      saved = await adapter[method](input);
      if (!saved?.id || saved.id !== input.handoffId) throw new Error('本机文本执行未返回有效任务回执');
      setWorkspace((old) => ({ ...old, handoffs: mergeHandoff(old.handoffs, saved) }));
    }, success);
    return { ok, saved: ok ? saved : null };
  };

  const changeComposerCard = (cardId) => {
    if (busyRef.current) return false;
    const unavailableAssignment = temporaryAssignmentDirty && temporaryAssignmentDraft.cardId === composerCardId &&
      !workspace.cards.some((card) => card.id === composerCardId);
    if (hasOtherDraft || (temporaryAssignmentDirty && !unavailableAssignment)) {
      setError('当前有未保存草稿；保存或放弃后再更换卡片');
      return false;
    }
    if (unavailableAssignment) setTemporaryAssignmentDraft({ cardId: null, agentId: '', reason: '' });
    setComposerFixedCard(false);
    setComposerCardId(cardId);
    setSelectedHandoffId(null);
    setError(''); setMessage('');
    return true;
  };

  const cancelHandoffDraft = () => {
    pendingDouyinDraftRef.current = null;
    setHandoffSave(null);
    setGoal(''); setTemporaryAssignmentDraft({ cardId: null, agentId: '', reason: '' }); requestId.current = null; setError(''); setMessage('');
    requestAnimationFrame(() => composerRef.current?.querySelector('textarea')?.focus());
  };

  const changeTemporaryAssignment = (cardId, value) => setTemporaryAssignmentDraft(
    value.agentId || value.reason
      ? { cardId, agentId: value.agentId, reason: value.reason }
      : { cardId: null, agentId: '', reason: '' },
  );

  const openCardSettings = (card, { assignmentOnly = false } = {}) => {
    if (editingCard) {
      setError('请先完成当前卡片编辑，再设置负责人。');
      return false;
    }
    if (cardReferenceDirty) { setError('请先保存或清空资料引用草稿'); return false; }
    cardEditorOrigin.current = globalThis.document?.activeElement;
    if (card.id !== selectedId) {
      if (activeTab === 'todo' && goal.trim() && card.id === composerCardId && !hasNonGoalDraft) {
        setSelectedId(card.id); selectedIdRef.current = card.id; setDraft(card); setEditingCard(false);
      } else if (!selectCard(card)) return false;
    }
    setTaskOpenFeedback(null);
    setCardAssignmentOnly(assignmentOnly); setCreatingComposerCard(false); setCardCancelConfirm(false);
    cardEditBaseline.current = cardBaseline(card);
    setEditingCard(true);
    return true;
  };

  const executeHandoff = (handoffId, success = '执行状态已更新') => run(async () => {
    if (queueCancellation.get(handoffId)?.adapter === adapter) throw new Error('请先核对本任务的取消结果。');
    const handoff = await adapter.executeHandoff(handoffId);
    setWorkspace((old) => ({ ...old, handoffs: old.handoffs.map((item) => item.id === handoff.id ? handoff : item) }));
  }, success);

  const readQueueTask = async (source) => {
    try {
      const latest = await readWithDeadline(async () => typeof adapter.getHandoff === 'function' ? adapter.getHandoff(source.id)
        : (await readCurrentTaskWorkspace(source.id)).handoffs.find(task => task.id === source.id));
      return matchesQueueTask(source, latest) ? latest : null;
    } catch { return null; }
  };

  const applyQueueTask = (handoff) => {
    setWorkspace(old => ({ ...old, handoffs: old.handoffs.map(item => matchesQueueTask(item, handoff) ? handoff : item) }));
    if (handoff.execution.status === 'pending') return;
    setUnconfirmedNativeStarts(old => {
      if (!old.has(handoff.id)) return old;
      const next = new Set(old);
      next.delete(handoff.id);
      return next;
    });
  };

  const applyNativeStartReadback = (handoff) => {
    applyQueueTask(handoff);
    setMessage(`已核对任务状态：${formatExecutionStatus(handoff.execution.status, handoff)}。`);
  };

  const reportNativeStart = (source, message) => setNativeStartFeedback({ adapter, taskId: source.id, requestId: source.requestId, message });
  const nativeStartMessage = (source) => nativeStartFeedback?.adapter === adapter && nativeStartFeedback?.taskId === source?.id
    && nativeStartFeedback?.requestId === source?.requestId ? nativeStartFeedback?.message : null;

  const startNativeHandoff = (source) => {
    if (unconfirmedNativeStarts.has(source.id) || queueCancellation.get(source.id)?.adapter === adapter) return;
    return run(async () => {
      const authorization = (workspaceRef.current.nativeTextAuthorizations ?? []).find((grant) => grant.handoffId === source.id);
      if (nativeTextAuthorizationStatus(authorization) !== 'active') throw new Error('当前执行授权不可用，请核对并重新授权。');
      let response;
      let startError;
      reportNativeStart(source, '正在等待启动回执…');
      try {
        try { response = await readWithDeadline(() => adapter.executeHandoff(source.id)); }
        catch (error) { startError = error; }
        if (matchesQueueTask(source, response) && response.execution.status !== 'pending') {
          applyNativeStartReadback(response);
          return;
        }
        reportNativeStart(source, '正在读取当前任务的启动状态…');
        const latest = await readQueueTask(source);
        if (latest && latest.execution.status !== 'pending') {
          applyNativeStartReadback(latest);
        } else if (latest && NATIVE_START_PRECHECK_FAILURES.has(startError?.message)) {
          throw startError;
        } else {
          setUnconfirmedNativeStarts(old => new Set(old).add(source.id));
        }
      } finally { setNativeStartFeedback(null); }
    });
  };

  const checkNativeHandoffStart = (source) => run(async () => {
    reportNativeStart(source, '正在读取当前任务的启动状态…');
    const latest = await readQueueTask(source);
    if (latest?.execution.status === 'pending') {
      reportNativeStart(source, '当前任务仍显示待启动，原请求结果仍待确认。可在此继续核对。');
      return;
    }
    setNativeStartFeedback(null);
    if (!latest) throw new Error('暂时无法核对当前任务的启动状态。');
    applyNativeStartReadback(latest);
  });

  const nativeStartCheck = (source) => <>
    <p role="status">{nativeStartMessage(source) ?? '启动结果待核对。请先读取当前任务状态。'}</p>
    <button className="button" type="button" aria-disabled={busy} onClick={busy ? undefined : () => checkNativeHandoffStart(source)}>核对启动状态</button>
  </>;

  const setQueryFollowupSave = (parentId, save) => setQueryFollowupSaves(old => {
    const next = new Map(old);
    if (save) next.set(parentId, save);
    else next.delete(parentId);
    return next;
  });

  const readOrSaveQueryFollowup = async (attempt, phase) => {
    const { adapter: source, input, cardId, agentId, turnNumber } = attempt;
    const parentId = input.expectedParentHandoffId;
    const checking = phase === 'checking';
    setQueryFollowupSave(parentId, { attempt, phase });
    try {
      const saved = await readWithDeadline(() => checking ? source.getHandoffCreateReceipt({ requestId: input.requestId })
        : source.createQueryFollowup(input));
      if (source !== currentSaveAdapter.current) return;
      if (checking && saved === null) {
        setQueryFollowupSave(parentId, { attempt, phase: 'unconfirmed', message: '目前未查到原追问。可重试原保存。' });
        return;
      }
      if (!saved?.id || saved.requestId !== input.requestId || saved.goal !== input.goal || saved.cardId !== cardId
        || saved.agentId !== agentId || saved.snapshot?.purpose !== 'query' || !saved.execution
        || saved.snapshot.queryThread?.threadId !== input.threadId || saved.snapshot.queryThread.turnNumber !== turnNumber) {
        throw new Error('追问回执与本次保存不一致。');
      }
      setWorkspace(old => ({ ...old, handoffs: mergeHandoff(old.handoffs, saved) }));
      setQueryFollowupSave(parentId, null);
      showQuestionDetails(saved);
      setMessage('追问已保存。可查看下一轮的问答授权。');
    } catch (error) {
      if (source !== currentSaveAdapter.current) return;
      if (!checking && messageOf(error) === 'query-thread-parent-changed') {
        setQueryFollowupSave(parentId, { attempt, phase: 'rejected', message: '线程已有更新。本次追问未保存，草稿保留在这里。请刷新后核对最新轮次。' });
        return;
      }
      setQueryFollowupSave(parentId, { attempt, phase: 'unconfirmed', message: checking
        ? '暂时无法核对原追问。可再次核对或重试原保存。' : '尚未确认追问是否保存。草稿已保留。' });
    }
  };

  const createQueryFollowup = (handoff, question) => {
    if (queryFollowupSaves.get(handoff.id)?.attempt.adapter === adapter) return;
    void run(async () => {
      if (typeof adapter.createQueryFollowup !== 'function') throw new Error('当前宿主不支持同一问答线程追问');
      const { threadId, turnNumber } = handoff.snapshot.queryThread;
      const input = { threadId, goal: question, expectedParentHandoffId: handoff.id, requestId: globalThis.crypto.randomUUID() };
      await readOrSaveQueryFollowup({ adapter, input, cardId: handoff.cardId, agentId: handoff.agentId, turnNumber: turnNumber + 1 }, 'saving');
    });
  };

  const renderQueryConversation = (handoff) => {
    if (handoff.snapshot?.purpose !== 'query' || !handoff.snapshot.queryThread) return null;
    const turns = taskHistory.filter((turn) => turn.cardId === handoff.cardId
      && turn.snapshot?.queryThread?.threadId === handoff.snapshot.queryThread.threadId)
      .sort((left, right) => left.snapshot.queryThread.turnNumber - right.snapshot.queryThread.turnNumber);
    const pending = queryFollowupSaves.get(handoff.id);
    const saveRecovery = pending?.attempt.adapter === adapter ? pending : null;
    if (turns.at(-1)?.id !== handoff.id && !saveRecovery) return null;
    const authorization = (workspace.nativeTextAuthorizations ?? []).find((value) => value.handoffId === handoff.id);
    return <QueryConversationPanel key={handoff.id} handoff={handoff} turns={turns} authorization={authorization}
      saveRecovery={saveRecovery} onDiscard={() => setQueryFollowupSave(handoff.id, null)}
      onCheckSave={saveRecovery && typeof adapter.getHandoffCreateReceipt === 'function'
        ? () => run(() => readOrSaveQueryFollowup(saveRecovery.attempt, 'checking')) : undefined}
      onRetrySave={saveRecovery ? () => run(() => readOrSaveQueryFollowup(saveRecovery.attempt, 'retrying')) : undefined}
      busy={busy || preview} onSubmit={(question) => createQueryFollowup(handoff, question)} />;
  };

  const refreshGoalWorkflowWorkspace = async (requiredHandoffId, signal) => {
    const next = await readCurrentTaskWorkspace(requiredHandoffId);
    signal?.throwIfAborted();
    if (requiredHandoffId && !next.handoffs.some((handoff) => handoff.id === requiredHandoffId)) {
      throw new Error('暂时无法读取当前任务状态。');
    }
    setWorkspace((old) => workspaceWithDefaults({ ...next, archiveBindingId: old.archiveBindingId }));
    setGoalWorkflowRefreshNonce((value) => value + 1);
  };

  const runArchiveSummarySample = async () => {
    let handoff;
    const submitted = await run(async () => {
      handoff = await adapter.runPreviewArchiveSummarySample({ requestId: crypto.randomUUID() });
      const next = await adapter.getWorkspace();
      setWorkspace((old) => ({ ...old, ...next }));
    }, '只读样例任务已提交');
    if (submitted && handoff?.id) viewHandoff(handoff);
  };

  const refreshArchiveSummarySample = () => run(async () => {
    const requestId = workspaceRef.current.previewArchiveSummary?.requestId;
    if (requestId) await adapter.refreshPreviewArchiveSummary({ requestId });
    const next = await adapter.getWorkspace();
    setWorkspace((old) => ({ ...old, ...next }));
  }, '样例状态已刷新');

  const runProjectPilotResult = (handoffId) => run(async () => {
    await adapter.runProjectPilotResult({ handoffId });
    const next = await adapter.getWorkspace();
    setWorkspace((old) => workspaceWithDefaults({ ...next, archiveBindingId: old.archiveBindingId }));
  }, '合成试点结果已保存，可查看结果');

  const updateQueueCancellation = (source, status) => setQueueCancellation((old) => {
    const next = new Map(old);
    if (status) next.set(source.id, { adapter, requestId: source.requestId, status });
    else next.delete(source.id);
    return next;
  });
  const queueCancellationStatus = (source) => {
    const entry = queueCancellation.get(source?.id);
    return entry && entry.adapter === adapter && entry.requestId === source.requestId ? entry.status : null;
  };
  const reconcileQueueCancellation = async (source, response, manualRead = false) => {
    const direct = matchesQueueTask(source, response);
    let latest = direct ? response : null;
    if (!direct) {
      updateQueueCancellation(source, 'checking');
      latest = await readQueueTask(source);
    }
    if (!latest) {
      updateQueueCancellation(source, 'unconfirmed');
      return;
    }
    applyQueueTask(latest);
    if (!direct && ['pending', 'queued', 'queued_paused'].includes(latest.execution.status)) {
      updateQueueCancellation(source, manualRead && isUnstartedHandoffExecution(latest) ? 'retryable' : 'unconfirmed');
      return;
    }
    updateQueueCancellation(source, null);
    if (latest.execution.status === 'cancelled') setMessage('未启动任务已取消');
    else throw new Error(['starting', 'running', 'interrupted', 'completed', 'failed'].includes(latest.execution.status)
      ? '本次未取消，任务已开始或已结束，请核对任务状态' : '本次未取消，请核对最新任务状态');
  };
  const cancelQueuedHandoff = (source) => run(async () => {
    updateQueueCancellation(source, 'submitting');
    let response;
    try { response = await readWithDeadline(() => adapter.cancelQueuedHandoff(source.id)); } catch {}
    await reconcileQueueCancellation(source, response);
  });
  const queueCancelControls = (source) => {
    const status = queueCancellationStatus(source);
    const check = status && status !== 'submitting';
    return <>
      {status && <p role="status">{{
        submitting: '正在等待取消回执…', checking: '正在核对当前任务的取消状态…',
        unconfirmed: '取消结果待核对。可在原处重新读取当前任务。',
        retryable: '当前任务仍未启动。可继续核对，或再次取消此任务。',
      }[status]}</p>}
      <button className="button" type="button" aria-disabled={busy || preview} onClick={busy || preview ? undefined : check
        ? () => run(() => reconcileQueueCancellation(source, undefined, true)) : () => cancelQueuedHandoff(source)}>
        {preview ? '预览队列操作已禁用' : check ? '核对取消结果' : '取消未启动任务'}
      </button>
      {status === 'retryable' && <button className="button" type="button" disabled={busy} onClick={() => cancelQueuedHandoff(source)}>再次取消此任务</button>}
    </>;
  };

  const getSessionReadback = (handoff) => {
    const pending = sessionReadbacks.get(handoff?.id);
    return pending && pending.adapter === adapter && pending.cardId === handoff.cardId && pending.agentId === handoff.agentId
      && pending.sessionId === handoff.execution?.sessionId && pending.requestId === handoff.execution?.requestId ? pending.status : null;
  };

  const refreshHandoff = async (source) => {
    const readback = getSessionReadback(source);
    let started = false;
    const rememberReadback = (status) => setSessionReadbacks((old) => new Map(old).set(source.id, {
      status, adapter, cardId: source.cardId, agentId: source.agentId, sessionId: source.execution?.sessionId, requestId: source.execution?.requestId,
    }));
    const refreshed = await run(async () => {
      started = true;
      if (!readback) {
        setSessionFollowupProgress({ id: source.id, message: '正在等待追读回执…' });
        try {
          await readWithDeadline(() => adapter.refreshHandoff(source.id));
        } catch (reason) {
          if (reason?.name === 'TimeoutError') {
            rememberReadback('unconfirmed');
            throw new Error('等待追读回执超过 15 秒。');
          }
          throw reason;
        }
      }
      setSessionFollowupProgress({ id: source.id, message: '正在读取原任务状态…' });
      let next;
      try {
        next = await readWithDeadline(() => readCurrentTaskWorkspace(source.id));
        if (!next.handoffs.some((task) => task.id === source.id && task.cardId === source.cardId && task.agentId === source.agentId)) {
          throw new Error('当前任务详情不可用。');
        }
      } catch (reason) {
        rememberReadback(readback ?? 'confirmed');
        throw reason;
      }
      setSessionReadbacks((old) => {
        if (!old.has(source.id)) return old;
        const remaining = new Map(old);
        remaining.delete(source.id);
        return remaining;
      });
      setWorkspace((old) => workspaceWithDefaults({ ...next, archiveBindingId: old.archiveBindingId }));
      setDraft((old) => {
        const selected = next.cards.find((card) => card.id === selectedId);
        return selected ? { ...old, metrics: selected.metrics } : old;
      });
    }, readback === 'unconfirmed' ? '已读取原任务状态，本次追读回执仍未确认。' : '执行状态已刷新');
    if (started) setSessionFollowupProgress(null);
    return refreshed === true && readback !== 'unconfirmed';
  };

  const exploreTopic = async (input) => {
    const connectorSearch = input.mode === 'public_connector';
    if (connectorSearch && (preview || workspace.publicTopicSearchAvailable !== true)) {
      setMessage('当前 Host 的公开主题连接器不可用；未发送请求。请切换模式后再提交。');
      return null;
    }
    let receipt = null;
    const saved = await run(async () => {
      try {
        receipt = connectorSearch
          ? await adapter.searchPublicTopicOnce({ topic: input.topic })
          : await adapter.exploreTopic(input);
      } catch (reason) {
        if (connectorSearch) {
          const message = ({
            'public-topic-search-unavailable': '当前 Host 的公开主题连接器不可用；未发送请求。请切换模式后再提交。',
            'public-topic-search-not-approved': 'Host 未授权本次主题检索；未保存结果。',
            'public-topic-search-approval-expired': '本次主题检索批准已过期，未发送请求；请重新批准后手动提交。',
            'public-topic-search-approval-consumed': '本次主题检索批准已使用；请重新批准后手动提交。',
            'public-topic-search-approval-scope-mismatch': '本次主题检索批准已绑定其他主题；请为当前主题重新批准。',
            'public-topic-search-approval-storage-failed': '无法核对本次主题检索批准，未发送请求；请重新批准后再试。',
            'public-topic-search-failed': 'Host 主题检索失败；本次批准已使用，须重新批准后手动重试。',
            'invalid-public-topic-search-result': 'Host 拒绝了不符合约束的检索结果；本次批准已使用，须重新批准后重试。',
            'public-topic-search-host-not-allowed': 'Host 拒绝了未获准域名的检索结果；本次批准已使用，须重新批准后重试。',
          })[reason?.message];
          if (message) throw new Error(message);
        }
        throw reason;
      }
      if (connectorSearch && (receipt?.topic !== input.topic || receipt?.mode !== 'public_connector')) throw new Error('检索回执与当前主题不匹配；未更新候选列表。');
      setWorkspace((old) => ({ ...old, topicCandidates: mergeTopicCandidates(old.topicCandidates ?? [], receipt.candidates ?? []) }));
    });
    if (!saved) return null;
    setMessage(receipt.createdCount
      ? '已加入 ' + receipt.createdCount + ' 个候选，均处于待评估状态。'
      : receipt.sourceAddedCount
        ? '已为既有候选追加 ' + receipt.sourceAddedCount + ' 条来源，未产生新任务。'
        : receipt.duplicateCount
          ? '记录已存在；' + receipt.duplicateCount + ' 项未重复生成。'
          : connectorSearch && receipt.outcomes?.some((item) => item.result === 'receipt_added')
            ? '已为既有来源补充连接器回执；未新增候选。'
            : connectorSearch ? '连接器没有返回匹配项；没有新增候选。' : '本地合成目录没有匹配项；没有访问外部来源。');
    return receipt;
  };

  const adoptTopicCandidate = async ({ candidateId, cardId }) => {
    let handoff = null;
    const ok = await run(async () => {
      handoff = await adapter.createTopicCandidateHandoff({ candidateId, cardId });
      const latest = await adapter.getWorkspace();
      setWorkspace(workspaceWithDefaults({ ...latest, archiveBindingId: workspaceRef.current.archiveBindingId }));
    }, '已采纳候选并创建待启动任务');
    if (ok && handoff) viewHandoff(handoff);
    return ok ? handoff : null;
  };

  const prepareModelTrial = async (input) => {
    let receipt = null;
    const saved = await run(async () => {
      receipt = await adapter.prepareModelTrial(input);
      if (!receipt?.id || receipt.status !== 'preflight_blocked' || receipt.requestSent !== false || receipt.requestCount !== 1) {
        throw new Error('试跑条件未返回有效的预检拒绝回执');
      }
      setModelTrialWorkspace((old) => ({ ...old, modelTrialPreparations: mergeModelTrialPreparations(old.modelTrialPreparations ?? [], [receipt]) }));
    }, '条件已记录；预检拒绝，未调用模型，也未发送请求');
    return saved ? receipt : null;
  };

  const refreshModelTrialWorkspace = async () => {
    const next = await readModelTrialWorkspace();
    setModelTrialWorkspace((old) => ({
      ...old,
      modelTrialPreparations: next.modelTrialPreparations,
      modelTrialTransportDiagnostics: Array.isArray(next.modelTrialTransportDiagnostics) ? next.modelTrialTransportDiagnostics : [],
      modelTrialAttempts: next.modelTrialAttempts,
      modelTrialConditionConfirmations: Array.isArray(next.modelTrialConditionConfirmations) ? next.modelTrialConditionConfirmations : [],
      modelTrialRunAvailable: next.modelTrialRunAvailable,
      modelTrialReconcileAvailable: next.modelTrialReconcileAvailable === true,
    }));
    return next;
  };

  const runPreparedModelTrial = async (preparationId) => {
    if (preview || modelTrialWorkspace?.modelTrialRunAvailable !== true) return { rejected: true, message: '当前环境暂不支持安全发送测试请求。未发送。' };
    if (modelTrialWorkspace.modelTrialAttempts?.some((item) => item.preparationId === preparationId)) return { rejected: true, message: '此测试请求已使用，不能再次发送。' };
    if (uncertainModelTrialIds.includes(preparationId)) return { uncertain: true, message: '上次请求结果暂未确认。请先查询请求状态，不要重试。' };
    let receipt = null;
    let rejected = null;
    let uncertain = false;
    const saved = await run(async () => {
      const refresh = async () => (await refreshModelTrialWorkspace()).modelTrialAttempts;
      const preSendMessages = {
        'owner-required': '只有工作区所有者可以发送测试请求。当前请求未发送。',
        'invalid-model-trial-run-request': '测试请求信息不完整，请重新打开这条已保存的条件。',
        'invalid-model-trial-preparation-id': '找不到这条测试条件，请刷新页面后重试。',
        'model-trial-capability-unavailable': '当前环境暂不支持安全发送测试请求。未发送。',
        'model-trial-preparation-not-found': '找不到这条测试条件，请刷新后重新选择。请求未发送。',
        'model-trial-preparation-invalid': '测试条件已变化，请重新检查并确认。请求未发送。',
        'model-trial-condition-confirmation-required': '请先确认本次测试所用的服务条件。请求未发送。',
        'model-trial-condition-digest-mismatch': '服务条件已变化或服务商不匹配。请重新检查并确认，测试请求未发送。',
        'model-trial-condition-confirmation-changed': '服务条件在发送前发生变化。请重新检查并确认，测试请求未发送。',
        'model-trial-condition-changed-before-send': '服务条件在发送前发生变化或确认已撤回。测试请求未发送。',
        'model-trial-condition-cleanup-failed': '服务条件在发送前发生变化，系统无法确认测试请求状态。请查询状态，不要重试。',
        'model-trial-authorization-denied': '本次测试请求未获批准，因此没有发送。',
        'model-trial-authorization-invalid': '本次批准、报价或隔离条件不符合要求。测试请求未发送。',
        'model-trial-approval-expired': '批准或报价已过期。请获取有效批准后重新提交，当前请求未发送。',
        'model-trial-approval-expired-before-send': '批准或报价在发送前过期。当前请求未发送，请获取新的批准后重新提交。',
        'model-trial-expired-before-send-cleanup-failed': '批准或报价在发送前过期，系统无法确认请求状态。请查询状态，不要重试。',
        'model-trial-authorization-must-be-synchronous': '系统未能及时确认本次授权，因此没有发送请求。',
        'model-trial-reservation-failed': '系统未能登记本次请求，因此没有发送。',
        'model-trial-already-consumed': '这条一次性批准已使用。请查看原请求状态。',
        'model-trial-slot-busy': '上一条测试请求结果仍待确认。请先查询状态，不要重复提交。',
      };
      try {
        receipt = await adapter.runPreparedModelTrialOnce({ preparationId });
      } catch (reason) {
        const code = reason instanceof Error ? reason.message : String(reason);
        rejected = Object.hasOwn(preSendMessages, code) ? preSendMessages[code] : null;
        let attempts = null;
        try { attempts = await refresh(); } catch {}
        if (rejected) {
          if (code === 'model-trial-already-consumed' && !attempts?.some((item) => item.preparationId === preparationId)) {
            setUncertainModelTrialIds((old) => old.includes(preparationId) ? old : [...old, preparationId]);
          }
          return;
        }
        uncertain = true;
        if (!attempts?.some((item) => item.preparationId === preparationId)) {
          setUncertainModelTrialIds((old) => old.includes(preparationId) ? old : [...old, preparationId]);
        }
        return;
      }
      const allowedStatuses = ['reserved', 'transport_accepted', 'outcome_unknown'];
      if (!receipt || Object.keys(receipt).length !== 2 || receipt.preparationId !== preparationId || !allowedStatuses.includes(receipt.status)) {
        uncertain = true;
        let attempts = null;
        try { attempts = await refresh(); } catch {}
        if (!attempts?.some((item) => item.preparationId === preparationId)) {
          setUncertainModelTrialIds((old) => old.includes(preparationId) ? old : [...old, preparationId]);
        }
        return;
      }
      setModelTrialWorkspace((old) => ({
        ...old,
        modelTrialAttempts: [...(old.modelTrialAttempts ?? []).filter((item) => item.preparationId !== preparationId), receipt],
      }));
    });
    if (!saved) return null;
    if (rejected) { setError(rejected); return { rejected: true, message: rejected }; }
    if (uncertain) {
      const message = '尚未确认测试请求结果。为避免重复发送，此条件已锁定。请查询原请求状态，不要重试。';
      setError(message);
      return { uncertain: true, message };
    }
    return receipt;
  };

  const recheckModelTrial = async (preparationId) => {
    const saved = await run(async () => {
      await refreshModelTrialWorkspace();
      setUncertainModelTrialIds((old) => old.filter((id) => id !== preparationId));
    }, '测试请求状态已更新');
    return saved;
  };

  const saveLongTermModelContractDraft = async (input) => {
    let receipt = null;
    let latestDraft;
    let conflicted = false;
    const saved = await run(async () => {
      try {
        receipt = await adapter.saveLongTermModelContractDraft(input);
      } catch (reason) {
        if (!messageOf(reason).includes('long-term-model-contract-version-conflict')) throw reason;
        const latest = await readModelTrialWorkspace();
        latestDraft = latest.longTermServiceContractDraft ?? null;
        conflicted = true;
        setModelTrialWorkspace((old) => ({ ...old, longTermServiceContractDraft: latestDraft, modelTrialConditionConfirmations: Array.isArray(latest.modelTrialConditionConfirmations) ? latest.modelTrialConditionConfirmations : [] }));
        return;
      }
      if (!receipt?.id || receipt.supplierName !== input.supplierName || receipt.providerId !== input.providerId
        || receipt.chargePolicy !== input.chargePolicy || receipt.retentionPolicy !== input.retentionPolicy
        || receipt.contentScope !== 'synthetic_only' || receipt.credentialPolicy !== 'local_user_configuration'
        || receipt.verificationStatus !== 'pending_verification' || receipt.approvalStatus !== 'pending_approval'
        || typeof receipt.updatedAt !== 'string') throw new Error('长期服务接入条件没有返回有效的草稿回执');
      setModelTrialWorkspace((old) => ({ ...old, longTermServiceContractDraft: receipt, modelTrialConditionConfirmations: [] }));
      let latest = null;
      try { latest = await readModelTrialWorkspace(); } catch {}
      if (Array.isArray(latest?.modelTrialConditionConfirmations)) {
        setModelTrialWorkspace((old) => ({ ...old, modelTrialConditionConfirmations: latest.modelTrialConditionConfirmations }));
      }
    });
    if (conflicted) return { conflict: true, latestDraft };
    return saved ? receipt : null;
  };
  const confirmModelTrialConditions = async ({ preparationId, expectedContractContentDigest }) => {
    let receipt = null;
    const saved = await run(async () => {
      receipt = await adapter.confirmModelTrialConditions({ preparationId, expectedContractContentDigest });
      if (!receipt?.id || receipt.preparationId !== preparationId || receipt.contractContentDigest !== expectedContractContentDigest || receipt.revokedAt) {
        throw new Error('当前试跑未收到精确版本确认回执');
      }
      await refreshModelTrialWorkspace();
    }, '已确认：仅绑定这条合成试跑与当前条件摘要；仍需独立单次批准');
    return saved ? receipt : null;
  };
  const revokeModelTrialConditionConfirmation = async (confirmationId) => {
    let receipt = null;
    const saved = await run(async () => {
      receipt = await adapter.revokeModelTrialConditionConfirmation({ confirmationId });
      if (!receipt?.id || receipt.id !== confirmationId || !receipt.revokedAt) throw new Error('当前条件确认撤回状态未核实');
      await refreshModelTrialWorkspace();
    }, '已撤回该条件确认；若已有请求发出，其结果仍需另行核对');
    return saved ? receipt : null;
  };
  const reconcileModelTrialAttempt = async (preparationId) => {
    if (preview || modelTrialWorkspace?.modelTrialReconcileAvailable !== true) return { message: '当前环境暂不支持查询测试请求状态。' };
    const current = modelTrialWorkspace.modelTrialAttempts?.find((item) => item.preparationId === preparationId);
    if (!current || !['reserved', 'outcome_unknown'].includes(current.status)) return { message: '这条请求当前无需查询，请先刷新状态。' };
    let result = null;
    let message = '';
    let reconciled = false;
    const saved = await run(async () => {
      let receipt = null;
      try { receipt = await adapter.reconcileModelTrialAttempt({ preparationId }); } catch {}
      const receiptValid = receipt && Object.keys(receipt).length === 2
        && receipt.preparationId === preparationId && ['reserved', 'transport_accepted'].includes(receipt.status);
      let next;
      try { next = await refreshModelTrialWorkspace(); }
      catch { message = '请求状态暂未确认。请稍后再次查询，不要重试。'; return; }
      const attempt = next.modelTrialAttempts.find((item) => item.preparationId === preparationId);
      if (!attempt || !['reserved', 'transport_accepted', 'outcome_unknown'].includes(attempt.status)) {
        message = '暂时无法确认原请求状态。请稍后再次查询，不要重试。';
        return;
      }
      result = { preparationId, status: attempt.status };
      if (attempt.status === 'reserved') message = '原请求仍未完成确认。请稍后查询，不要重试。';
      else if (attempt.status === 'outcome_unknown') message = '原请求结果仍未知。请联系支持人员核查，不要重试。';
      else if (receiptValid && receipt.status === 'transport_accepted') reconciled = true;
      else message = '请求已发出，但无法确认服务商是否已处理或收费。请勿重试。';
    });
    if (!saved) return null;
    if (reconciled) setMessage('原请求状态已更新。此请求已使用，请勿再次发送。');
    if (message) setError(message);
    return result ? { ...result, ...(message ? { message } : {}) } : { message: message || '当前占位状态未确认；禁止重试。' };
  };
  const createExecutionPermissionRequest = async (input) => {
    let receipt = null;
    const saved = await run(async () => {
      receipt = await adapter.createExecutionPermissionRequest(input);
      if (!receipt?.id || receipt.handoffId !== input.handoffId || receipt.status !== 'recorded_unverified') throw new Error('权限范围记录未返回有效的持久化回执');
      setWorkspace((old) => ({ ...old, executionPermissionRequests: [receipt, ...(old.executionPermissionRequests ?? []).filter((item) => item.id !== receipt.id)] }));
      updateExecutionPermissionDraftDirty(receipt.handoffId, false);
    }, '权限范围已记录；这不是授权，相关额外动作仍待审批，需要系统隔离时再核验');
    return saved ? receipt : null;
  };

  const chooseExecutionProjectRoot = async (input) => {
    let result = null;
    const saved = await run(async () => { result = await adapter.chooseExecutionProjectRoot(input); }, '已选择Host文件夹；仍需核对精确命令和路径后单独批准');
    return saved ? result : null;
  };
  const previewExecutionPermissionApproval = async (input) => {
    let result = null;
    const saved = await run(async () => { result = await adapter.previewExecutionPermissionApproval(input); }, '权限范围预览已由Host重新核对');
    return saved ? result : null;
  };
  const readExecutionPermissionRequest = async ({ handoffId, permissionRequestId }) => {
    if (workspace.executionPermissionReadCapability === true && typeof adapter.getExecutionPermissionRequest === 'function') {
      const request = await adapter.getExecutionPermissionRequest(handoffId, permissionRequestId);
      if (request?.id !== permissionRequestId || request.handoffId !== handoffId) throw new Error('当前任务的权限记录无法读回，请核对任务与权限请求。');
      setWorkspace((old) => ({ ...old, executionPermissionRequests: old.executionPermissionRequests.map((item) =>
        item.id === permissionRequestId && item.handoffId === handoffId ? request : item) }));
      return request;
    }
    const latest = workspaceWithDefaults(await adapter.getWorkspace());
    const request = latest.executionPermissionRequests.find((item) => item.id === permissionRequestId && item.handoffId === handoffId);
    setWorkspace(latest);
    if (!request) throw new Error('当前任务的权限记录无法读回，请核对任务与权限请求。');
    return request;
  };
  const refreshExecutionPermissionRequest = (input) => run(async () => {
    await readExecutionPermissionRequest(input);
  }, '已重新读取持久化权限状态');
  const rememberExecutionPermissionGrant = (grant) => setWorkspace((old) => ({ ...old,
    executionPermissionRequests: old.executionPermissionRequests.map((item) => {
      if (item.id !== grant.permissionRequestId || item.handoffId !== grant.handoffId) return item;
      if (item.grant && item.grant.grantId !== grant.grantId && item.grant.createdAt >= grant.createdAt) return item;
      return { ...item, grant };
    }),
  }));
  const approveExecutionPermissionRequest = async (input, preview) => {
    let result = null;
    const matchesApproval = (grant) => grant?.grantId === input.selectionId
      && grant.handoffId === input.handoffId && grant.permissionRequestId === input.permissionRequestId
      && grant.expiresAt === input.expiresAt && grant.planDigest === preview.planDigest
      && grant.scopeSignature === preview.scopeSignature && grant.snapshotDigest === preview.snapshotDigest
      && ['active', 'consumed', 'revoked'].includes(grant.status);
    const saved = await run(async () => {
      try {
        result = await adapter.approveExecutionPermissionRequest(input);
        if (!matchesApproval(result)) throw new Error('execution-permission-grant-invalid');
      } catch (reason) {
        const request = await readExecutionPermissionRequest(input).catch(() => null);
        const grant = request?.grant;
        result = matchesApproval(grant) ? grant : null;
        if (!result) {
          const knownReason = ({
            'execution-project-root-selection-expired': '目录选择已到期，请重新预览后确认批准。',
            'execution-permission-approval-preview-stale': '任务范围或执行计划已变化，请重新预览。',
            'execution-permission-approval-replay-mismatch': '本次批准参数与已保存回执不同，请重新读取权限状态。',
            'execution-permission-grant-already-active': '此权限请求已有授权，请查看当前状态。',
            'execution-permission-handoff-grant-already-active': '同一任务已有另一条授权，请先核对现有授权。',
          })[messageOf(reason)];
          throw new Error(knownReason ?? '本次批准结果待核对。可重新读取权限状态，原申请仍可查回。');
        }
      }
      rememberExecutionPermissionGrant(result);
      await readExecutionPermissionRequest(input).catch(() => null);
    });
    if (saved) setMessage(({ active: result.expired ? '已查回原批准，该授权已过期' : '已取得本次授权回执，启动仍需隔离预检',
      consumed: '已查回原批准，该一次性授权已使用', revoked: '已查回原批准，该授权已撤回' })[result.status]);
    return saved ? result : null;
  };
  const revokeExecutionPermissionGrant = async (input) => {
    let result = null;
    const saved = await run(async () => {
      try {
        result = await adapter.revokeExecutionPermissionGrant(input);
        if (result?.revoked !== true || result.grant?.grantId !== input.grantId || result.grant.status !== 'revoked') throw new Error('execution-permission-grant-not-revoked');
      } catch {
        const request = await readExecutionPermissionRequest(input).catch(() => null);
        result = request?.grant?.grantId === input.grantId && request.grant.status === 'revoked'
          ? { revoked: true, grant: request.grant, alreadyRevoked: true } : null;
        if (!result) throw new Error('本次撤回结果待核对。请重新读取权限状态。');
      }
      rememberExecutionPermissionGrant(result.grant);
      await readExecutionPermissionRequest(input).catch(() => null);
    });
    if (saved) setMessage(result.grant.requestId ? '授权已撤回，原执行请求结果请在任务详情核对' : '已取得授权撤回回执');
    return saved ? result : null;
  };
  const revokeOsActionProposal = (proposalId) => run(async () => {
    await adapter.revokeOsActionProposal({ proposalId, confirmed: true });
    setWorkspace(workspaceWithDefaults(await adapter.getWorkspace()));
  }, '未批准的本机动作提案已撤回');

  const staffingRoster = [...workspace.agents, ...(workspace.teamProposalAgents ?? []).filter(agent => !workspace.agents.some(active => active.id === agent.id))];
  const cardAgentRoster = [...staffingRoster, ...(workspace.organizationCatalog?.inactiveAgents ?? []).filter(agent => !staffingRoster.some(member => member.id === agent.id))];
  const selectedCardAssignee = selectedCard && describeCardAssignee(selectedCard, cardAgentRoster.find((agent) => agent.id === selectedCard.responsibleAgentId));
  const attributionTasksWithActions = useMemo(() => new Set([
    ...unconfirmedNativeStarts, ...queueCancellation.keys(), ...activeWorkflowByTask.keys(), ...completedWorkflowIds, ...pendingDeliveryIds,
    ...(workspace.nativeTextAuthorizations ?? []).map(grant => grant.handoffId),
    ...(workspace.executionPermissionRequests ?? []).map(request => request.handoffId),
    ...(workspace.osActionProposals ?? []).map(proposal => proposal.childHandoffId),
    ...(workspace.reviewRequests ?? []).map(review => review.handoffId),
    ...pendingWorkflowDecisions(workspace.workflowDecisions).flatMap(decision => [decision.handoffId, decision.rootHandoffId]),
  ]), [unconfirmedNativeStarts, queueCancellation, activeWorkflowByTask,
    completedWorkflowIds, pendingDeliveryIds, workspace.nativeTextAuthorizations, workspace.executionPermissionRequests, workspace.osActionProposals,
    workspace.reviewRequests, workspace.workflowDecisions]);
  const attributionHistory = useMemo(() => attributionHistoryIds(todoHandoffs, workspace.unassignedTargets, workspace.cards, attributionTasksWithActions),
    [todoHandoffs, workspace.unassignedTargets, workspace.cards, attributionTasksWithActions]);
  const savedGoalAttribution = useMemo(() => savedGoalAttributionIds(todoHandoffs, workspace.unassignedTargets, attributionTasksWithActions),
    [todoHandoffs, workspace.unassignedTargets, attributionTasksWithActions]);
  const pendingTargetRows = workspace.unassignedTargets.filter(item => !item.handoffId && !item.ceoDecisionDeclined);
  const declinedTargetRows = workspace.unassignedTargets.filter(item => item.ceoDecisionDeclined);
  const arrangedTargetRows = workspace.unassignedTargets.filter(item => item.handoffId && !item.ceoDecisionDeclined);
  const goalsToArrange = pendingTargetRows.filter(item => !savedGoalAutomaticProgress(item)).length;
  const workflowActionChildren = useMemo(() => workflowActionChildIds(visibleTodoHandoffs, workspace.workflowTaskRelations, activeWorkflowByTask),
    [visibleTodoHandoffs, workspace.workflowTaskRelations, activeWorkflowByTask]);
  const pendingCount = useMemo(() => goalsToArrange + todoBadgeCount(
    visibleTodoHandoffs.filter(task => !attributionHistory.has(task.id) && !savedGoalAttribution.has(task.id)),
    workspace.reviewRequests, workspace.workflowDecisions, workspace.pendingDeliveryAcceptances, completedWorkflowIds, activeWorkflowByTask, workflowActionChildren),
  [goalsToArrange, visibleTodoHandoffs, attributionHistory, savedGoalAttribution, workspace.reviewRequests, workspace.workflowDecisions, workspace.pendingDeliveryAcceptances, completedWorkflowIds, activeWorkflowByTask, workflowActionChildren]);
  const deskWorkflowDecisions = useMemo(() => new Set(pendingWorkflowDecisions(workspace.workflowDecisions).map(item => item.rootHandoffId)),
    [workspace.workflowDecisions]);
  const showCardDetail = !['aiWork', 'devAcceptance', ...directionTabs].includes(activeTab)
    && !(activeTab === 'agentSettings' && graphAgentJourney && !graphAgentJourney.showCard);
  const returnFromGraphAgent = () => {
    if (!graphAgentJourney || activeTab !== 'agentSettings' || busyRef.current || archivePathDirty || hasUnsavedDraft) return false;
    const { origin } = graphAgentJourney;
    if (graphAgentJourney.showCard) closeDetails({ restoreFocus: false });
    setAgentManagementDraft(null);
    setGraphAgentJourney(null);
    setActiveTab('overview');
    setError(''); setMessage('');
    restoreDetailOrigin(origin, () => overviewGraphControl.current?.focus({ preventScroll: true }));
    return true;
  };
  const changeTab = (tabId) => {
    if (tabId === activeTab) return true;
    if (busyRef.current) { setError('操作处理中，完成后再切换视图'); return false; }
    if (deskPersonalOpen) { setError('请先关闭建档编辑，再切换页面。'); return false; }
    if (agentModelDraftStatus) {
      setError(AGENT_MODEL_NAVIGATION_MESSAGE[agentModelDraftStatus]);
      return false;
    }
    if (archivePathDirty) { setError('档案位置尚未保存。请绑定新位置，或点击“恢复原位置”后再切换。'); return false; }
    if (workspaceTabChangeBlocked(hasUnsavedDraft)) { setError('当前有未保存草稿；保存或放弃后再切换视图'); return false; }
    if (activeTab === 'agentSettings') setWorkflowAgentReturn(null);
    if (activeTab === 'aiWork') { setArchiveSourceOrigin(null); setArchiveOpenRequest(null); }
    setTaskOpenFeedback(null);
    if (activeTab === 'agentSettings' && graphAgentJourney) {
      if (tabId === 'overview') return returnFromGraphAgent();
      setGraphAgentJourney(null);
    }
    if (selectedCard || editingCard || selectedHandoffId || archivedHandoff) closeDetails({ restoreFocus: false });
    if (tabId !== 'todo') {
      setArchivedHandoff(null);
      setDeskTarget(null);
      if (activeTab === 'todo') {
        setComposerOpen(false);
        setTaskAcceptanceOpen(false);
      }
    }
    setDeskReturnHandoffId(null);
    setActiveTab(tabId);
    setError(''); setMessage('');
    return true;
  };

  const openOverviewView = (view) => {
    if (view !== overviewView && projectProgressDraftDirty) {
      setError('请先保存项目进展或取消编辑，再切换总览。');
      return;
    }
    if (!changeTab('overview') || !chooseOverviewView(view)) return;
    if (view === 'projects') setProjectOverviewVisited(true);
    return true;
  };

  const openOperatingIssue = (issue, openSource = false) => {
    if (!openOverviewView('projects')) return false;
    setOverviewProjectSearch('');
    setOperatingFocus({ cardId: issue.cardId, source: issue.source, issueId: issue.id, openSource });
    return true;
  };

  const openTodoComposer = () => {
    if (!composerOpen) {
      if (hasOtherDraft) { setError('请先保存或放弃当前草稿，再新建交办。'); return; }
      if (!composerHasDraft) {
        detailOrigin.current = captureDetailOrigin();
        selectedIdRef.current = null;
        setSelectedId(null);
        setSelectedHandoffId(null);
        setArchivedHandoff(null);
        setDraft(emptyCard());
        setComposerCardId('');
        setComposerFixedCard(false);
      }
      setComposerOpen(true);
      setError('');
    }
    requestAnimationFrame(() => {
      if (detailRef.current?.querySelector('[data-card-editor-focus]')) return;
      const goalControl = composerRef.current?.querySelector('[data-handoff-save-recovery]:not([disabled]), textarea:not([readonly]):not([disabled])');
      goalControl?.focus({ preventScroll: true });
      goalControl?.scrollIntoView({ block: 'nearest' });
    });
  };

  const openFirstUsePage = (tabId, findControl) => {
    if (!changeTab(tabId)) return;
    requestAnimationFrame(() => {
      (findControl?.() ?? workbenchNav.current?.querySelector('[aria-current="page"]'))?.focus();
    });
  };

  const openTodoSearch = () => {
    if (!changeTab('todo')) return;
    setTaskAcceptanceOpen(false);
    todoEntryFocus.current = 'search';
    setTodoSearchState(old => ({ ...old, filter: 'all' }));
  };

  const prepareTaskNavigation = () => {
    if (activeTab !== 'todo') return changeTab('todo');
    if (busyRef.current) return false;
    if (hasUnsavedDraft) { setError('请先保存或放弃当前草稿，再切换任务视图。'); return false; }
    if (selectedCard || editingCard || selectedHandoffId || archivedHandoff) closeDetails({ restoreFocus: false });
    setOverviewTaskOrigin(null);
    setComposerOpen(false);
    return true;
  };

  const openTaskQueue = (acceptance) => {
    if (!prepareTaskNavigation()) return;
    setDeskTarget(null);
    setTaskAcceptanceOpen(acceptance);
    if (!acceptance) setSavedTargetsOpen(true);
  };

  const openManualHandoff = () => {
    if (changeTab('todo')) openTodoComposer();
  };

  useEffect(() => {
    if (activeTab === 'agentSettings' && workflowAgentReturn?.adapter === adapter && document.activeElement === document.body) {
      workbenchNav.current?.querySelector('[aria-current="page"]')?.focus();
    }
  }, [activeTab, adapter, workflowAgentReturn]);

  const configureWorkflowAgent = (task, stepId, role) => {
    if (role === 'execution' && companyHierarchyEnabled) {
      const proposal = teamWorkflowForGoal(task.goal, task.snapshot?.card?.projectName, staffingRoster);
      if (proposal?.projectName && proposal.staffing.some(item => item.candidates.length === 0)) {
        openTeamProposal(proposal, task.goal, { task, stepId });
        return;
      }
    }
    if (!changeTab('agentSettings')) return;
    setWorkflowAgentReturn({ adapter, task, stepId });
  };

  const returnToWorkflowStep = async (event) => {
    if (workflowAgentReturn?.adapter !== adapter || busyRef.current) return;
    const { task, stepId, target } = workflowAgentReturn;
    if (hasUnsavedDraft) { setError(`请先保存或放弃 Agent 草稿，再返回${stepId ? '步骤' : '任务'}。`); return; }
    if (target) {
      if (!workspace.unassignedTargets.some(item => item.id === target.id)) { setError('原目标暂不可用。刷新工作台后重试。'); return; }
      if (changeTab('todo')) showDeskTarget(target.id, target.archiveFile, target.fromTaskList);
      return;
    }
    const opened = await viewOverviewHandoff(task, { ...(stepId && { openTaskSection: 'workflow', workflowStepId: stepId }),
      expectedCardId: task.cardId, trigger: event.currentTarget });
    if (!opened) { setError(`暂时无法打开原${stepId ? '步骤' : '任务'}，可以重试。`); return; }
    setWorkflowAgentReturn(null);
    setActiveTab('todo');
  };

  const openReleaseCenter = (checkMetadata) => {
    if (busyRef.current) return;
    if (archivePathDirty) {
      setError('档案位置尚未保存。请绑定新位置，或点击“恢复原位置”后再切换。');
      return;
    }
    if (!changeTab('aiWork')) return;
    setArchiveOpenRequest(null);
    setSettingsReleaseOpenRequest(checkMetadata ? 'check' : 'open');
  };
  const openReleaseFromShell = useRef(null);
  openReleaseFromShell.current = () => {
    if (adapter.takeReleaseOpenRequest?.()) openReleaseCenter(false);
  };
  useEffect(() => {
    if (typeof adapter.takeReleaseOpenRequest !== 'function') return;
    const open = () => openReleaseFromShell.current();
    window.addEventListener('dsh-workbench:open-release-center', open);
    open();
    return () => window.removeEventListener('dsh-workbench:open-release-center', open);
  }, [adapter]);
  const openArchiveSource = (relativePath, passage = null, expectedBindingId = passage?.bindingId ?? null, { task = null, sourceKind = null, cardReturnSelector = null } = {}) => {
    if (hasUnsavedDraft) { setError('当前有未保存草稿；保存或放弃后再查看档案来源'); return; }
    setArchiveSourceOrigin(task ? { task } : cardReturnSelector && selectedCard
      ? { cardId: selectedCard.id, tab: activeTab, selector: cardReturnSelector } : null);
    setArchiveOpenRequest({ key: globalThis.crypto.randomUUID(), relativePath, passage, expectedBindingId, sourceKind });
    setActiveTab('aiWork');
    setError(''); setMessage('');
  };
  const returnFromArchiveSource = async (event) => {
    if (!archiveSourceOrigin || busyRef.current) return;
    if (archivePathDirty) {
      setError(archiveSourceOrigin.tab === 'desk'
        ? '档案设置尚未保存。请确认绑定，或点击「恢复原位置」后返回交办台。'
        : '档案设置尚未保存。请保存或恢复后再返回。');
      return;
    }
    if (archiveSourceOrigin.task) {
      const originalTask = archiveSourceOrigin.task;
      const task = workspace.handoffs.find(item => item.id === originalTask.id && item.requestId) ?? originalTask;
      if (!await viewOverviewHandoff(task, { preserveSameCardDraft: true, openMemory: true, trigger: event.currentTarget })) return;
    } else if (archiveSourceOrigin.tab === 'desk') {
      if (!changeTab('desk')) return;
      deskArchiveReturnFocus.current = true;
    } else {
      const card = workspace.cards.find(item => item.id === archiveSourceOrigin.cardId);
      if (card && selectedId !== card.id && !selectCard(card)) return;
      archiveCardReturnFocus.current = card ? archiveSourceOrigin : null;
      setActiveTab(archiveSourceOrigin.tab);
      setError(card ? '' : '原卡片已不在当前列表。');
    }
    setArchiveSourceOrigin(null);
    setArchiveOpenRequest(null);
  };
  const archiveOpenRequestHandled = (key) => setArchiveOpenRequest((current) => current?.key === key ? null : current);
  const openAgentArchiveSettings = () => {
    if (!changeTab('aiWork')) return;
    setArchiveOpenRequest({ key: globalThis.crypto.randomUUID(), openSettings: true });
  };
  const openDeskArchiveSettings = (action) => {
    if (!changeTab('aiWork')) return false;
    setArchiveSourceOrigin({ tab: 'desk' });
    setArchiveOpenRequest({ key: globalThis.crypto.randomUUID(), openSettings: action });
    return true;
  };
  const acknowledgeDeskArchive = (requestId, bindingId) => {
    shownArchiveReceipt.current = bindingId;
    setRecoveredArchive(null);
    if (requestId) void Promise.resolve().then(() => adapter.acknowledgePersonalArchiveCreateReceipt?.(requestId)).catch(() => {});
  };
  const openDeskArchiveShortcut = () => {
    const summary = deskGenericArchiveDisclosure.current;
    if (deskArchiveState === 'unbound' && summary) {
      summary.parentElement.open = true;
      revealTaskControl(summary, null, 'start');
      return;
    }
    if (openDeskArchiveSettings(deskArchiveState === 'ready' ? 'browse' : 'location') && recoveredDeskArchive) {
      acknowledgeDeskArchive(recoveredDeskArchive.requestId, recoveredDeskArchive.bindingId);
    }
  };
  const closeDeskArchive = () => {
    deskArchiveReturnFocus.current = true;
    setDeskPersonalOpen(false);
  };
  const onDeskArchiveSaved = (result, hasProjects, requestId) => {
    closeDeskArchive();
    if (result?.bindingId) {
      acknowledgeDeskArchive(requestId, result.bindingId);
      archiveBindingSequence.current += 1;
      setArchiveBindingRead({ adapter, status: 'loaded', bindingId: result.bindingId, root: result.root, unavailable: false });
      setWorkspace(old => ({ ...old, archiveBindingId: result.bindingId }));
      setDeskProjectsAwaitingSync(hasProjects && typeof adapter.syncArchiveCards === 'function' ? result.bindingId : null);
      setMessage('协作档案已新建并绑定。');
    } else {
      void reload(true, readVisibleWorkspace).catch(() => setError('档案已保存。请在档案设置中核对绑定状态。'));
      setMessage('档案已创建，可在「协作档案」核对绑定状态。');
    }
  };
  const openDeskArchive = () => {
    if (busyRef.current || archivePathDirty || hasUnsavedDraft) {
      setError('请先保存或放弃当前编辑，再打开建档。');
      return false;
    }
    if (deskArchiveState !== 'unbound' || typeof adapter.createPersonalArchive !== 'function') {
      return openDeskArchiveSettings(deskArchiveState === 'ready' ? 'browse' : 'location');
    }
    setDeskPersonalOpen(true);
    return true;
  };
  const submitDeskGoal = () => {
    if (!ceoOperatingDraft && PERSONAL_ARCHIVE_GOAL.test(ceoGoal.trim())) {
      const opened = openDeskArchive();
      if (opened) setCeoGoal('');
      return;
    }
    void saveCeoGoal();
  };
  const showDeskTarget = (targetId, archiveFile = null, fromTaskList = false, openWorkspaceOnNeeded = false) => {
    setActiveTab('todo');
    setUnassignedCardQuery('');
    setDeskTarget({ id: targetId, archiveFile, fromTaskList, openWorkspaceOnNeeded });
    setCeoSavedTargetId(targetId);
  };
  const openDeskTarget = (targetId, archiveFile = null) => {
    if (changeTab('todo')) showDeskTarget(targetId, archiveFile);
  };
  const openGoalFromTaskList = (targetId) => {
    if (prepareTaskNavigation()) showDeskTarget(targetId, null, true);
  };
  const returnToTaskGoalList = (targetId) => {
    setDeskTarget(null);
    setSavedTargetsOpen(true);
    requestAnimationFrame(() => {
      const row = document.getElementById(`unassigned-target-${targetId}`);
      const disclosure = row?.closest('details');
      if (disclosure) disclosure.open = true;
      (row?.querySelector('.unassigned-target-goal') ?? todoResultsRef.current)?.focus();
    });
  };
  const changeTaskLifecycle = (task, action) => run(async () => {
    if (hasUnsavedDraft) throw new Error('task-lifecycle-draft-open');
    await readWithDeadline(() => adapter.changeTaskArchive({ kind: task.kind, id: task.id, action }));
    setTaskArchiveRevision(n => n + 1);
    if (action !== 'restore' && activeTab === 'todo') {
      if (task.kind === 'target' && task.id === deskTargetId) setDeskTarget(null);
      if (task.kind === 'handoff' && task.id === archivedHandoff?.id) returnFromArchivedHandoff();
      else if (task.kind === 'handoff' && task.id === selectedHandoffId) closeDetails({ restoreFocus: false });
      requestAnimationFrame(() => todoResultsRef.current?.focus());
    }
    try {
      const fresh = typeof adapter.getWorkspaceOverview === 'function'
        ? await readWithDeadline(() => adapter.getWorkspaceOverview(undefined, includeCatalogRef.current))
        : await readWithDeadline(() => adapter.getWorkspace());
      setWorkspace(workspaceWithDefaults(fresh));
    } catch {
      setRefreshStatus('操作已确认，任务列表暂时无法刷新。请刷新工作台。');
    }
  }, { archive: '任务已归档。', restore: '任务已还原。', delete: '任务已删除。' }[action], code => {
    setError({
      'task-lifecycle-busy': '此任务或关联的执行仍在运行、排队、收尾或等待核对。请处理后再试。',
      'task-lifecycle-draft-open': '请先保存或放弃当前草稿。',
      'task-lifecycle-missing': '任务已不存在，请刷新列表。',
      'task-lifecycle-deleted': '任务已经删除，无法还原。',
    }[code] ?? '暂时无法确认任务操作结果。请刷新列表后重试。');
  });
  const renderTaskGoalRow = (item) => <li className={taskArchiveEnabled ? 'saved-goal-with-actions' : undefined} key={item.id} id={`unassigned-target-${item.id}`}>
    <button className="unassigned-target-goal saved-goal-row" type="button" disabled={todoBusy || editingCard}
      onClick={() => openGoalFromTaskList(item.id)}>
      <strong>{item.goal}</strong>
      <span>{item.ceoDecisionDeclined ? '查看原方案' : item.handoffId ? '查看安排' : savedGoalAutomaticProgress(item) ?? '继续安排'}</span>
    </button>
    {taskArchiveEnabled && <TaskArchiveActions task={{ kind: 'target', id: item.id }}
      busy={todoBusy || hasUnsavedDraft} onChange={changeTaskLifecycle} />}
  </li>;
  const viewCompletedDeskTasks = () => {
    if (!changeTab('todo')) return;
    todoEntryFocus.current = 'results';
    setTodoSearchState({ filter: 'completed', query: '' });
  };
  const openTeamProposal = (workflow, goal, returnTo) => {
    if (!changeTab('agentSettings')) return;
    setWorkflowAgentReturn({ ...returnTo, adapter });
    setTeamProposalRequest({ templateId: workflow.id, projectName: workflow.projectName, goal });
  };
  const refreshWorkbench = () => run(async () => {
    setManualRefresh({ status: 'loading', lastRead: latestWorkspaceRead.current });
    let active = true;
    const readEpoch = writeEpochRef.current;
    const slow = setTimeout(() => setManualRefresh((old) => ({ ...old, status: 'slow' })), WORKSPACE_READ_SLOW_MS);
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('读取超过 15 秒')), MANUAL_WORKSPACE_REFRESH_TIMEOUT_MS);
      });
      const applied = await Promise.race([reload(true, readVisibleWorkspace, () => active && writeEpochRef.current === readEpoch), deadline]);
      if (!applied) throw new Error('工作区已变化，请重新读取。');
      setCardArchiveRevision(old => old + 1);
      setRecoveryRefreshRevision(old => old + 1);
      latestWorkspaceRead.current = new Date();
      setScheduleSave(previous => previous?.adapter === adapter && previous.status === 'unknown' ? null : previous);
      setRefreshStatus(null);
      setManualRefresh(null);
    } finally {
      active = false;
      clearTimeout(timer);
      clearTimeout(slow);
    }
    const pending = workspaceRef.current.handoffs.filter((item) => item.execution?.status === 'pending' && item.snapshot?.purpose !== 'query')
      .map(({ id }) => ({ id, open: handoffRefs.current.get(id)?.open === true }));
    if (pending.length) setManagedSessionChoices((old) => {
      let next = old;
      for (const { id, open } of pending) {
        const previous = old[id];
        if (!open && !previous && !openedHandoffDetailIds.has(id)) continue;
        if (next === old) next = { ...old };
        next[id] = { ...previous, mode: 'unselected', refreshOnOpen: !open,
          refreshVersion: (previous?.refreshVersion ?? 0) + (open ? 1 : 0) };
      }
      return next;
    });
  }, '已从 DSH 刷新工作台数据', (reason) => setManualRefresh({
    status: 'failed', reason, lastRead: latestWorkspaceRead.current,
  }));

  const reloadAfterArchiveSync = async () => {
    setDeskProjectsAwaitingSync(current => current === archiveBindingId ? null : current);
    await reload(true, readVisibleWorkspace);
    setArchiveSourcesRefreshNonce((nonce) => nonce + 1);
  };

  const renderCardMetric = (metric) => {
    const historyKey = selectedCard.id + ":" + metric.id;
    const historyOpen = metricHistory.adapter === adapter && metricHistory.key === historyKey && metricHistory.open;
    return <div key={metric.id} className="metric-history-block">
      <div className="metric-row metric-readonly"><span><b>{metric.name}</b></span><strong>{metric.value == null ? "暂无数据" : metric.value + (metric.unit ? " " + metric.unit : "")}</strong>
        <details className="metric-record-details"><summary>记录与历史</summary>
          <small>{metric.period || "未标统计期间"} · {metric.source === "agent" ? "Agent 回写" : "手动记录"} · {metric.sourceLabel || "来源未说明"}</small>
          <small>记录更新 {formatDate(metric.updatedAt)}</small>
          <button className="button" type="button" data-metric-history-toggle aria-expanded={historyOpen} onClick={() => {
            if (historyOpen) setMetricHistory((old) => ({ ...old, open: false }));
            else readMetricHistory(metric);
          }}>{historyOpen ? '收起历史' : '查看历史'}</button>
          {historyOpen && <div className="metric-history" aria-label={metric.name + '历史记录'}>
            {metricHistory.status === 'loading' ? <p className="empty" role="status">正在读取历史…</p>
              : metricHistory.status === 'failed' ? <div className="history-read-feedback">
                <p className="notice notice-error" role="alert">{metricHistory.error}</p>
                <button className="button" type="button" onClick={(event) => {
                  revealTaskControl(event.currentTarget.closest('details')?.querySelector('[data-metric-history-toggle]'), detailRef.current, 'nearest');
                  readMetricHistory(metric);
                }}>重试读取指标历史</button>
              </div> : metricHistory.items.length === 0 ? <p className="empty">暂无更早版本记录。</p>
                : metricHistory.items.map((item) => <div key={item.id} className="metric-history-row"><span>{item.name}：{item.value == null ? '暂无数据' : item.value + (item.unit ? ' ' + item.unit : '')}</span><small>{item.period || '未标统计期间'} · {item.source === 'agent' ? 'Agent 回写' : '手动记录'} · {item.sourceLabel || '来源未说明'}</small><small>原记录更新时间 {formatDate(item.updatedAt)} · 留存于 {formatDate(item.capturedAt)}</small></div>)}
          </div>}
        </details>
      </div>
    </div>;
  };

  const archivedTodoDetail = !needsFullWorkspace && archivedHandoff
    && !workspace.unreadableHandoffs.some(({ handoffId }) => handoffId === archivedHandoff.id);
  const todoSplit = activeTab === 'todo' && !editingCard && (!selectedCard || Boolean(selectedHandoffId));
  const selectedTask = selectedHandoffId ? workspace.handoffs.find((item) => item.id === selectedHandoffId) : null;
  const selectedCeoTarget = ceoTargetsByHandoff.get(selectedTask?.id);
  const selectedQuestion = selectedTask?.snapshot?.purpose === 'query';
  const direction = WORK_DIRECTION_TABS.find(tab => tab.id === (activeTab === 'todo' && overviewTaskOrigin?.section === 'videoEditing' ? 'videoEditing' : activeTab));
  const selectedAttribution = attributionGoals.has(selectedTask?.id);
  const standaloneQuestion = activeTab === 'todo' && selectedQuestion && selectedTask.cardId === null;
  const showTaskDetail = Boolean(selectedCard || standaloneQuestion);
  const canSaveQuestion = !preview && typeof adapter.executeHandoff === 'function' && typeof adapter.getNativeTextAuthorization === 'function'
    && typeof adapter.getNativeTextAuthorizationPreview === 'function' && typeof adapter.issueNativeTextAuthorization === 'function';
  const composerQuestion = selectedQuestion && selectedTask.cardId === (composerCardId || null) ? selectedTask : null;
  const unassignedCardMatches = useMemo(() => unassignedCardQuery.trim()
    ? cardsForSearch(workspace.cards, cardAgentRoster, unassignedCardQuery) : workspace.cards, [workspace.cards, cardAgentRoster, unassignedCardQuery]);
  const todoDetailActive = todoSplit && Boolean(archivedTodoDetail || !needsFullWorkspace && selectedHandoffId && showTaskDetail && showCardDetail);
  const todoTaskGoal = todoDetailActive && selectedHandoffId && !archivedTodoDetail
    ? taskGoalText(selectedHandoffs.find(item => item.id === selectedHandoffId), attributionGoals) : null;
  const todoTaskHeading = todoTaskGoal ? taskGoalPreview(todoTaskGoal) : null;
  const archivedTaskGoal = taskGoalText(archivedHandoff, attributionGoals);
  const lastLinkedTask = linkedTaskTrail.at(-1);
  const returnLink = lastLinkedTask?.destinationId === selectedHandoffId ? lastLinkedTask : null;
  const deliveryPlanningAvailable = workspace.goalWorkflowCapability === true && typeof adapter.getGoalWorkflow === 'function';
  const canArrangeSavedAssignment = useCallback(handoff => deliveryPlanningAvailable && savedAssignmentIds.has(handoff?.id)
    && handoff.snapshot?.purpose !== 'query' && statusForCardTask(handoff) === 'pending'
    && !handoff.execution?.queue && !handoff.execution?.slotPark && isUnstartedHandoffExecution(handoff)
    && workspace.cards.some(card => card.id === handoff.cardId)
    && !unconfirmedNativeStarts.has(handoff.id) && !queueCancellation.has(handoff.id)
    && !workspace.nativeTextAuthorizations?.some(grant => grant.handoffId === handoff.id)
    && !workspace.executionPermissionRequests?.some(request => request.handoffId === handoff.id && request.status === 'recorded_unverified' && !request.grant)
    && !workspace.osActionProposals?.some(proposal => proposal.childHandoffId === handoff.id),
  [deliveryPlanningAvailable, savedAssignmentIds, statusForCardTask, workspace.cards, unconfirmedNativeStarts, queueCancellation,
    workspace.nativeTextAuthorizations, workspace.executionPermissionRequests, workspace.osActionProposals]);
  const selectedWorkflowChild = workflowChildren?.adapter === adapter ? workflowChildren.tasks.get(selectedTask?.id) : null;
  const selectedTaskWorkflowAvailable = Boolean(selectedTask && !selectedWorkflowChild && selectedTask.snapshot?.purpose !== 'query'
    && !selectedTask.snapshot?.archiveRecovery && deliveryPlanningAvailable);
  const selectedTaskReviews = (workspace.reviewRequests ?? []).filter((request) => request.handoffId === selectedTask?.id);
  const selectedTaskReview = selectedTaskReviews.find((request) => request.resultBinding !== 'stale');
  const selectedTaskDecision = selectedTask && pendingWorkflowDecisions(workspace.workflowDecisions ?? [])
    .find((decision) => workflowDecisionAppliesToTask(decision, selectedTask));
  const selectedTaskResult = completedResultForHandoff(selectedTask);
  const selectedResultWorkflowLink = deliveryPlanningAvailable && selectedTaskResult && selectedWorkflowChild
    ? workflowParentLink(selectedTask, selectedWorkflowChild) : null;
  const selectedQueryConversation = todoTaskHeading && selectedQuestion ? renderQueryConversation(selectedTask) : null;
  const workflowProgressFor = (handoff) => {
    const deliveries = (workspace.pendingDeliveryAcceptances ?? []).filter((delivery) => delivery.handoffId === handoff.id);
    const workflowRoot = deliveries.length > 0 || completedWorkflowIds.has(handoff.id);
    const completedDelivery = completedDeliveryByTask.get(handoff.id);
    const activity = isIdleWorkflowRoot(handoff, workflowRoot) ? describeTodoActivity(handoff, { deliveries, completedWorkflowIds, completedDelivery }) : null;
    const activeStep = statusForCardTask(handoff) === 'workflow_followup' ? activeWorkflowByTask.get(handoff.id) : null;
    return { deliveries, activity, completedDelivery, activeStep };
  };
  const selectedWorkflow = selectedTask ? workflowProgressFor(selectedTask) : null;
  const activeSessionStep = selectedTask && activeWorkflowByTask.get(selectedTask.id);
  const sessionSteps = [...(activeSessionStep ? [activeSessionStep] : []), ...(selectedWorkflow?.deliveries ?? [])];
  const parallelWorkflowActivity = activeSessionStep && selectedWorkflow.deliveries.length
    ? describeTodoActivity(selectedTask, { activeStep: activeSessionStep }) : null;
  const activeSessionTasks = sessionSteps.flatMap(step => {
    const relations = (workspace.workflowTaskRelations ?? []).filter(relation =>
      relation.parentHandoffId === selectedTask.id && relation.stepId === step.stepId && relation.attempt === step.attempt);
    const reviewRound = step.reviewProgress?.reviewRound
      ?? (step === activeSessionStep ? 0 : Math.max(0, ...relations.map(relation => relation.reviewRound ?? 0)));
    return relations.flatMap(relation => {
      const reviewer = relation.role === 'reviewer';
      if (reviewer && (step.returnedReviewHandoffId ? relation.handoffId !== step.returnedReviewHandoffId
        : !reviewRound || relation.reviewRound !== reviewRound)) return [];
      const task = relatedHandoffs.find(item => item.id === relation.handoffId && item.cardId === selectedTask.cardId);
      const action = reviewer ? '打开复核 DSH 会话' : '打开执行 DSH 会话';
      const label = sessionSteps.length > 1 ? `${step.stepTitle ?? step.title} · ${action}` : action;
      return task?.execution?.sessionId ? [{ task, label, agentRole: reviewer ? '复核 Agent' : '执行 Agent' }] : [];
    });
  });
  const renderTaskSession = (task, action = '打开 DSH 会话', agentRole) => {
    const sessionId = task.execution?.sessionId;
    if (!sessionId) return null;
    const syntheticPilot = sessionId.startsWith('synthetic-project-pilot:');
    const sessionName = syntheticPilot ? '合成会话' : task.execution.sessionKind === 'local-text' ? '本机文本会话'
      : task.execution.sessionKind === 'archive-summary' ? '预览归档会话' : 'DSH 会话';
    const openable = !sessionId.startsWith('synthetic-') && !['local-text', 'archive-summary'].includes(task.execution.sessionKind)
      && typeof adapter.openHandoffSession === 'function';
    return <p className="task-session-entry" key={task.id}>
      {agentRole && task.snapshot?.agent?.name && <><span>{agentRole} · {task.snapshot.agent.name}</span>{' · '}</>}
      <b>{sessionName}：</b>{syntheticPilot ? '合成试点，不连接 DSH' : <code>{sessionId}</code>}
      {openable && <button type="button" className="button" onClick={() => run(
        () => adapter.openHandoffSession(task.id), '已打开 DSH 会话')}>{action}</button>}
    </p>;
  };
  const workflowReadSource = workspace.workflowReadSource ?? workspace;
  const selectedWorkflowStep = selectedTask && workflowReadSource.activeWorkflowSteps?.find(step => step.handoffId === selectedTask.id);
  const selectedWorkflowRevision = JSON.stringify([
    selectedWorkflowStep?.stepId, selectedWorkflowStep?.attempt, selectedWorkflowStep?.status, selectedWorkflowStep?.reviewProgress,
    selectedTask && workflowReadSource.pendingDeliveryAcceptances?.filter(step => step.handoffId === selectedTask.id)
      .map(step => [step.stepId, step.attempt]),
    selectedTask && workflowReadSource.completedWorkflowDeliverySummaries?.find(receipt => receipt.handoffId === selectedTask.id)?.acceptedAt,
    (workspace.workflowTaskRelations ?? []).filter(relation => relation.parentHandoffId === selectedTask?.id)
      .map(relation => [relation.handoffId, relatedHandoffs.find(item => item.id === relation.handoffId)?.execution?.status]),
  ]);
  const pendingWorkflowDeliveries = selectedWorkflow?.deliveries ?? [];
  const hasWorkflowReceipt = selectedTaskWorkflowAvailable && Boolean(selectedWorkflow?.completedDelivery)
    && pendingWorkflowDeliveries.length === 0;
  const archivedWorkflow = archivedTodoDetail ? workflowProgressFor(archivedHandoff) : null;
  const selectedTaskStatus = selectedTask && (selectedWorkflow.activity?.label ?? executionStatus(selectedTask.execution?.status ?? 'pending', selectedTask));
  const selectedAuthorization = (workspace.nativeTextAuthorizations ?? []).find(grant => grant.handoffId === selectedTask?.id);
  const selectedTaskActivity = selectedTask ? describeTodoActivity(selectedTask, { decision: selectedTaskDecision, review: selectedTaskReview,
    proposal: osActionProposalFor(selectedTask), authorization: selectedAuthorization, deliveries: selectedWorkflow.deliveries,
    completedWorkflowIds, completedDelivery: selectedWorkflow.completedDelivery, activeStep: selectedWorkflow.activeStep,
    executionQueueWait: workspace.executionQueueWait, arrangeSavedAssignment: canArrangeSavedAssignment(selectedTask),
    attributionHistory: attributionHistory.has(selectedTask.id), ceoTarget: selectedCeoTarget }) : null;
  const arrangeSelectedAssignment = selectedTaskActivity?.nextAction?.kind === 'assignment-plan';
  const selectedTaskPhase = selectedTask?.execution?.status;
  const canSetDeliveryPlan = !selectedAttribution && selectedTaskWorkflowAvailable && selectedTaskPhase === 'pending'
    && !selectedWorkflow?.activity && !selectedWorkflow?.activeStep;
  const activeWorkflowShortcut = selectedTaskActivity?.displayStatus === 'workflow_followup' ? selectedTaskActivity.nextAction : null;
  const workflowAuthorizationPending = activeWorkflowShortcut?.kind === 'workflow-authorization';
  const selectedTaskStartUnconfirmed = selectedTaskPhase === 'pending' && unconfirmedNativeStarts.has(selectedTask.id);
  const selectedTaskPaused = selectedTaskPhase === 'queued_paused';
  const selectedTaskInterrupted = selectedTaskPhase === 'interrupted';
  const canOpenTaskContinuation = (handoff) => !osActionProposalFor(handoff)
    && workspace.taskContinuationCapability === true && typeof adapter.inspectTaskContinuation === 'function'
    && canInspectTaskContinuation(handoff, workspace.workflowDecisions ?? []);
  const selectedTaskFailure = summarizeTaskFailure(selectedTask?.execution);
  const originalSessionKnown = Boolean(selectedTask?.execution?.sessionId && selectedTask.execution.requestId);
  const confirmOriginalSession = originalSessionKnown && !preview && adapter.sharedBridge !== true && typeof adapter.refreshHandoff === 'function';
  const selectedSessionReadback = confirmOriginalSession ? SESSION_READBACK_COPY[getSessionReadback(selectedTask)] : null;
  const selectedSessionProgress = sessionFollowupProgress?.id === selectedTask?.id ? sessionFollowupProgress?.message : null;
  const cancelPausedTask = selectedTaskPaused && isUnstartedHandoffExecution(selectedTask)
    && !preview && typeof adapter.cancelQueuedHandoff === 'function';
  const nativeStartup = selectedTaskPhase === 'pending' && !workflowAuthorizationPending && !selectedWorkflow?.activity && !osActionProposalFor(selectedTask)
    && !selectedTask.snapshot?.temporaryAssignment && !isProjectPilotHandoff(selectedTask)
    && !queueCancellationStatus(selectedTask) && isUnstartedHandoffExecution(selectedTask) && typeof adapter.getNativeTextAuthorization === 'function';
  const selectedAuthorizationActive = nativeTextAuthorizationStatus(selectedAuthorization) === 'active';
  const checkAuthorization = nativeStartup && (selectedQuestion || !selectedAuthorizationActive);
  const checkSession = nativeStartup && !selectedQuestion && selectedAuthorizationActive && supportsManagedSessionChoice(adapter);
  const managedSessionModeFor = (handoff, authorization) => {
    const choice = managedSessionChoices[handoff.id];
    return choice?.binding === managedSessionChoiceBinding(handoff, authorization) ? choice.mode : 'unselected';
  };
  const nativeLaunchStage = (authorization, mode) => {
    if (!authorization?.provider || !authorization?.model) return {
      label: '待核对模型', next: '查看执行授权，核对本次模型。', needsAuthorizationRead: true,
    };
    if (workspace.nativeTextExecutionReadiness?.ready !== true) return { label: '等待执行环境', next: '任务已授权。恢复 DSH 执行环境后，刷新工作台。' };
    if (!['new', 'reuse'].includes(mode)) return { label: '待核对会话', next: '任务已授权。请确认本次会话和权限。' };
    return { label: '待你启动', next: '本次授权和会话已确认。', ready: true };
  };
  const selectedLaunchStage = checkSession && !preview && !activeWorkflowShortcut && !arrangeSelectedAssignment
    ? nativeLaunchStage(selectedAuthorization, managedSessionModeFor(selectedTask, selectedAuthorization)) : null;
  const selectedTaskHandler = selectedTaskActivity?.responsible;
  const selectedTaskReviewPending = Boolean(selectedTaskReview && ['pending_review', 'pending_user'].includes(selectedTaskReview.status));
  const awaitingOwnerReview = selectedTaskReview?.status === 'pending_user' || pendingWorkflowDeliveries.length > 0;
  const selectedTaskCanRequestReview = !selectedResultWorkflowLink && !selectedWorkflow?.activity && hasReviewableTaskResult(selectedTask)
    && (!selectedTaskReviews.length || workspace.reviewHistoryCapability === true);
  const selectedTaskReviewAction = selectedQuestion ? null
    : selectedTaskReviewPending ? '查看验收请求'
      : selectedTaskReview ? '查看验收回执'
        : selectedTaskCanRequestReview ? '发起成果验收'
          : selectedTaskReviews.length ? '查看历史验收' : null;
  const selectedTaskReviewSummary = selectedWorkflow?.completedDelivery && selectedTaskActivity?.acceptanceLabel
    ? selectedTaskActivity.acceptanceLabel : selectedTaskReview && !selectedTaskReviewPending
    ? (taskReviewLabels[selectedTaskReview.status] ?? '验收状态待核对')
    : selectedResultWorkflowLink ? '见所属交付步骤'
    : selectedTaskPhase === 'completed' && !selectedQuestion && !selectedTaskReview && !selectedWorkflow?.activity
      ? selectedTaskReviews.length
        ? '旧验收不适用于当前成果' : '尚未记录验收'
      : null;
  const needsWorkflowExecutor = ['planned', 'rework'].includes(selectedWorkflow?.activeStep?.status)
    && !workspace.agents.some(agent => canAssignWorkflowAgent(agent, selectedTask.snapshot?.card));
  const selectedTaskNext = activeWorkflowShortcut
    ? (!workflowAuthorizationPending && needsWorkflowExecutor ? '请先配置执行人，再回来派发这一步。' : selectedTaskActivity.next)
    : selectedWorkflow?.deliveries.length ? '复核已通过，可以查看成果并验收。'
    : arrangeSelectedAssignment ? selectedTaskActivity.next
    : attributionHistory.has(selectedTask?.id) ? '可查阅原归属判断。'
    : selectedAttribution && checkAuthorization ? '核对本次归属授权，再决定是否启动。'
    : selectedQuestion && checkAuthorization ? '先查看本次问答范围，再决定是否授权并回答。'
    : selectedLaunchStage ? selectedLaunchStage.next
    : checkSession ? '执行授权有效。启动前请核对会话和权限。'
    : selectedResultWorkflowLink ? '查看成果后，可前往所属交付步骤查看复核和验收。'
    : canSetDeliveryPlan && !checkAuthorization ? '在分工计划里确认步骤和验收要求。'
    : selectedTaskFailure && ['执行失败', '中断，结果待核对'].includes(selectedTaskActivity?.label) ? selectedTaskFailure.nextAction
      : selectedTaskActivity?.next ?? (selectedTaskResult ? '查看本次保存的成果' : null);
  const currentTaskHistory = todoTaskHeading
    ? [...visibleHistory].sort((left, right) => Number(right.id === selectedHandoffId) - Number(left.id === selectedHandoffId))
    : visibleHistory;
  const showEvidenceShortcut = Boolean(todoTaskHeading && selectedTask && !selectedQuestion && !selectedTask.githubUpgradeStatus);
  const otherHistoryCount = todoTaskHeading ? selectedHandoffs.filter(({ id }) => id !== selectedHandoffId).length : 0;
  const historyLabel = selectedCard ? '同卡交办记录' : '普通问答记录';
  const CardContext = todoTaskHeading ? 'details' : 'div';
  const focusPlanControl = useCallback((field, region) => revealTaskControl(field, detailRef.current,
    region ? 'start' : 'nearest', region ?? field, { withinTaskPane: Boolean(region) }), []);
  const focusTaskRegionControl = useCallback((target, region, options) =>
    revealTaskControl(target, detailRef.current, options?.block ?? 'start', region, options), []);
  const focusTaskOverview = () => {
    detailRef.current?.scrollTo({ top: 0, behavior: 'instant' });
    cardDetailHeadingRef.current?.focus({ preventScroll: true });
  };
  const returnFromTaskSection = (section) => {
    const control = taskSectionOrigins.current[section];
    delete taskSectionOrigins.current[section];
    if (!control?.isConnected || !control.getClientRects().length) { focusTaskOverview(); return; }
    revealTaskControl(control, detailRef.current, 'nearest');
  };
  const focusTaskSection = (section, taskId = selectedTask?.id) => {
    const taskRow = handoffRefs.current.get(taskId);
    if (taskRow) taskRow.open = true;
    const region = document.getElementById(section === 'continuation'
      ? `task-continuation-${taskId}` : `task-diagnostic-${section}-${taskId}`);
    if (!region) return false;
    const summary = region.querySelector(':scope > summary');
    if (summary) region.open = true;
    const heading = region.querySelector(section === 'continuation'
      ? ':scope > .section-title h4' : ':scope > h3, :scope > .task-evidence-heading > h3');
    if (!summary && !heading && !region.hasAttribute('tabindex')) region.tabIndex = -1;
    const target = summary ?? heading ?? region;
    const reveal = () => {
      for (let parent = region.parentElement; parent && parent !== taskRow; parent = parent.parentElement) {
        if (parent.tagName === 'DETAILS') parent.open = true;
      }
      revealTaskControl(target, detailRef.current, 'start', undefined,
        { withinTaskPane: ['workflow', 'progress', 'continuation'].includes(section) });
    };
    if (region.closest('.task-technical-history')) requestAnimationFrame(reveal);
    else reveal();
    return true;
  };
  const focusTaskShortcut = (section, control) => {
    if (focusTaskSection(section)) taskSectionOrigins.current[section] = control;
  };
  const registerTaskContinuationCheck = useCallback((taskId, check) => {
    const checks = taskContinuationChecks.current;
    checks.set(taskId, check);
    return () => checks.delete(taskId);
  }, []);
  const checkTaskContinuation = (taskId = selectedTask?.id) => {
    if (focusTaskSection('continuation', taskId)) taskContinuationChecks.current.get(taskId)?.();
  };
  const focusSelectedWorkflow = (delivery) => {
    if (!focusTaskSection('workflow')) return;
    if (delivery) {
      const id = selectedTask.id;
      setDeliveryFocusByTask(old => ({ ...old, [id]: {
        revision: (old[id]?.revision ?? 0) + 1, target: { ...delivery },
      } }));
    } else if (activeWorkflowShortcut?.stepId) {
      setWorkflowStepFocus({ handoffId: selectedTask.id, stepId: activeWorkflowShortcut.stepId });
    }
  };
  const cardDiscardPrompt = cardCancelConfirm && <div className="notice" role="group" aria-label="放弃卡片修改">
    <p>{activeRecordSave
      ? '放弃草稿会结束核对。先前提交仍可能已保存，可返回卡片列表查看。'
      : '放弃卡片编辑中尚未保存的内容？已保存的内容和交办目标会保留。'}</p>
    <div className="card-edit-actions">
      <button ref={keepEditingCardRef} className="button" type="button" onClick={() => {
        setCardCancelConfirm(false);
        detailRef.current?.querySelector('[data-card-editor-focus]')?.focus();
      }}>继续编辑</button>
      <button className="button" type="button" onClick={discardEdits}>放弃未保存修改</button>
    </div>
  </div>;
  const pendingAgentSave = agentSaveIntent.current;
  const recoveringNewCardOwner = editingCard && creatingHandoffCard && !selectedCard && pendingAgentSave.pending()
    && newCardOwnerSaveRequest.current === pendingAgentSave.receiptRequest().requestId;
  const assignmentSaveBlocked = cardAssignmentOnly && (cardCancelConfirm || (pendingAgentSave.pending()
    && (pendingAgentSave.hasPayload() || pendingAgentSave.cardId() !== selectedCard?.id)));
  const renderAgentCreateForm = (buttonLabel) => <div className="agent-form">
    <label>名称<input data-card-editor-focus={cardAssignmentOnly && !availableAgents.length ? true : undefined} disabled={recordEditingLocked} readOnly={recoveringNewCardOwner} maxLength={80} value={agentDraft.name} onChange={(event) => setAgentDraft({ ...agentDraft, name: event.target.value })} placeholder="Agent 名称" /></label>
    <label>职责说明<input disabled={recordEditingLocked} readOnly={recoveringNewCardOwner} maxLength={600} value={agentDraft.description} onChange={(event) => setAgentDraft({ ...agentDraft, description: event.target.value })} placeholder="描述职责，将作为交办上下文" /></label>
    <button className={cardAssignmentOnly ? 'button button-primary' : 'button'} disabled={recordEditingLocked || recoveringNewCardOwner || !agentDraft.name.trim() || Boolean(selectedCard && cardDirty) || assignmentSaveBlocked} onClick={createAgent} type="button">{buttonLabel}</button>
  </div>;
  const agentSaveNotices = <>
    {agentSaveState==='waiting' && <div className="notice" role="status">正在保存并核对成员状态…<button className="button" onClick={()=>agentSaveController.current.stop()}>停止等待</button><span>仅结束本地等待，不取消服务端请求。</span></div>}
    {pendingAgentSave.pending() && !busy && <div className="notice" role="status">上次成员保存结果尚未确认。<button className="button" onClick={()=>retryAgentSave('refresh')}>只刷新保存结果</button><button className="button" onClick={()=>retryAgentSave()}>核对并重试原保存</button><span>先查保存回执；尚未保存时才重试。</span></div>}
  </>;
  const recordSaveFeedback = (state) => {
    if (!state) return null;
    const { attempt, phase, message, latestCard } = state;
    const label = attempt.kind === 'card' ? '卡片' : '指标';
    if (phase === 'saving' || phase === 'checking') return <p role="status">
      {phase === 'checking' ? `正在核对${label}保存结果…` : `正在保存${label}…`}
    </p>;
    return <div className="notice">
      <p role="alert">{message}</p>
      {latestCard && <details>
        <summary data-record-save-focus={attempt.input.createOnly ? attempt.kind : undefined}>查看当前卡片记录</summary>
        <p>{latestCard.title} · {latestCard.projectName || '未归属项目'} · {latestCard.groupName || '未分组'}</p>
        <p>负责人 {workspace.agents.find(agent => agent.id === latestCard.responsibleAgentId)?.name || '未指定或不可用'}</p>
        {latestCard.description && <p>{latestCard.description}</p>}
      </details>}
      <div className="button-row">
        {phase !== 'conflict' && <button className="button button-primary" type="button" data-record-save-focus={attempt.kind}
          disabled={busy || cardCancelConfirm} onClick={event => startRecordSave(attempt, 'checking', event.currentTarget)}>核对{label}保存结果</button>}
        {phase === 'retryable' && <button className="button" type="button" disabled={busy || cardCancelConfirm}
          onClick={event => startRecordSave(attempt, 'retrying', event.currentTarget)}>重试原保存</button>}
        {phase === 'conflict' && latestCard && !attempt.input.createOnly
          && <button className="button" type="button" data-record-save-focus={attempt.kind}
            disabled={busy || cardCancelConfirm} onClick={useLatestCardBaseline}>以当前卡片为基线继续编辑</button>}
        {phase === 'conflict' && !latestCard && <button className="button" type="button" data-record-save-focus={attempt.kind}
          disabled={busy || cardCancelConfirm} onClick={event => startRecordSave(attempt, 'checking', event.currentTarget)}>重新读取卡片</button>}
      </div>
    </div>;
  };
  const refreshFeedback = manualRefresh ?? refreshStatus;
  const refreshBlocked = busy || workspaceBootPending || Boolean(workspaceBootError) || hasUnsavedDraft || archivePathDirty;
  const manualRefreshFailed = manualRefresh?.status === 'failed';
  const refreshFeedbackText = manualRefreshFailed ? '本次刷新失败。已保留当前页面，可再次刷新工作台。'
    : manualRefresh?.status === 'slow' ? '仍在从 DSH 读取，当前页面保留。'
    : manualRefresh ? '正在刷新工作台…' : refreshStatus?.text;
  const taskReadFromCardHistory = Boolean(taskOpenFeedback?.options.cardHistoryView);
  const taskReadFromArchivedCard = activeTab === 'overview' && showOverview && overviewView === 'list'
    && !overviewCardAgentId && cardArchiveAvailable && taskOpenFeedback?.options.overviewTaskSource === 'card-archive';
  const taskReadFromArchivedAgent = activeTab === 'taskArchive' && taskOpenFeedback?.options.overviewTaskSource === 'agent-archive';
  const taskReadFromDetail = Boolean(taskOpenFeedback?.sourceTaskId && taskOpenFeedback.sourceTaskId === selectedHandoffId
    && activeTab === 'todo' && showTaskDetail && showCardDetail && !needsFullWorkspace && !editingCard);
  const taskReadNotice = taskOpenFeedback && <section ref={taskOpenNotice} className="notice task-read-notice" aria-label="任务详情读取">
    <p role={taskOpenFeedback.status === 'loading' ? 'status' : 'alert'}>
      {taskOpenFeedback.status === 'loading' ? '正在读取任务详情' : '无法打开任务详情'} · {taskGoalPreview(taskGoalText(taskOpenFeedback.summary, attributionGoals) || `任务 ${taskOpenFeedback.summary.id}`)}
    </p>
    {taskOpenFeedback.status === 'loading'
      ? <button className="button" type="button" onClick={() => taskOpenAttempt.current?.abort()}>停止等待读取</button>
      : <>
        <p>{taskOpenFeedback.reason}</p>
        <div className="button-row">
          <button className="button" type="button" disabled={busy} onClick={() => viewOverviewHandoff(taskOpenFeedback.summary, taskOpenFeedback.options)}>重试读取任务</button>
          <button className="button" type="button" onClick={() => {
            setTaskOpenFeedback(null);
            restoreTaskReadOrigin(taskOpenFeedback.options, taskOpenFeedback.summary);
          }}>关闭读取提示</button>
        </div>
      </>}
  </section>;
  const deskRowReadFeedback = activeTab === 'desk' && showOverview && !deskPersonalOpen
    && taskOpenFeedback?.options.overviewTaskSource === 'desk' && !taskOpenFeedback.options.deskArchiveFile
    ? { taskId: taskOpenFeedback.summary.id, content: taskReadNotice } : null;
  const overviewRowFeedback = activeTab === 'overview' && showOverview && taskOpenFeedback?.options.overviewTaskView === overviewView
    ? { source: taskOpenFeedback.options.overviewReturnShortcut ? 'overview-return' : taskOpenFeedback.options.overviewTaskSource,
      taskId: taskOpenFeedback.summary.id, cardId: taskOpenFeedback.summary.cardId, content: taskReadNotice }
    : null;
  const ceoReadSource = activeTab === 'overview' && showOverview ? taskOpenFeedback?.options.overviewTaskSource : undefined;
  const ceoReadFeedback = ceoReadSource === 'report' || ceoReadSource === 'patrol'
    ? { source: ceoReadSource, ...taskOpenFeedback.options.ceoReadLocation, ...taskOpenFeedback.options.taskReadRow, content: taskReadNotice }
    : null;
  const todoRowReadFeedback = activeTab === 'todo' && !taskReadFromDetail && taskOpenFeedback?.options.taskReadRow
    ? { ...taskOpenFeedback.options.taskReadRow, content: taskReadNotice }
    : null;
  const todoReviewReadFeedback = activeTab === 'todo' && !taskReadFromDetail && taskOpenFeedback?.options.todoReviewReadKey
    ? { key: taskOpenFeedback.options.todoReviewReadKey, content: taskReadNotice }
    : null;
  const CardSettings = guidedCardSetup ? 'details' : React.Fragment;
  const cardExtraFields = editingCard && !cardAssignmentOnly && <>
    <label>卡片分组<input disabled={recordEditingLocked} maxLength={80} list="workbench-card-groups" value={draft.groupName || ''} onChange={(event) => setDraft({ ...draft, groupName: event.target.value })} placeholder="可留空" /><datalist id="workbench-card-groups">{[...new Set(workspace.cards.map((card) => card.groupName).filter(Boolean))].map((name) => <option key={name} value={name} />)}</datalist></label>
    <label className="wide-field">资料说明 / 指标口径<textarea disabled={recordEditingLocked} maxLength={4000} rows={3} value={draft.description || ''} onChange={(event) => setDraft({ ...draft, description: event.target.value })} placeholder="账号说明、统计口径或后续 Agent 所需资料" /></label>
  </>;
  const navigationBusy = busy || workspaceBootPending || Boolean(workspaceBootError);
  const acceptanceQueue = activeTab === 'todo' && !guidedTarget && !composerOpen && taskAcceptanceOpen;
  const onOverview = activeTab === 'overview';
  return <main className={`workbench command-workbench ${preview ? 'workbench-preview' : ''}`}>
    {preview && adapter.persistentPreview && <p className="preview-banner">{adapter.operationsTrial ? '经营工作台候选 · 本机独立试用数据。'
      : adapter.githubTrial ? 'GitHub 流程试用 · GitHub 发行来自公开仓库，任务保存在独立试用库。'
      : '模拟预览 · 使用独立数据。只有确认运行本机 AI 任务，才会调用所选模型。'}</p>}
    <header ref={workbenchHeader} className="workbench-head workbench-command-header wb-ui-surface">
      <div className="workbench-brand">
        <svg className="command-brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6 17V8.5a2 2 0 0 1 2-2h8.5M18 7v8.5a2 2 0 0 1-2 2H7.5M10 14l4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
          <circle cx="12" cy="12" r="2.2" fill="currentColor"/>
        </svg>
        <h1>{ACTIVE_PROJECT_NAME}</h1>
      </div>
      <nav ref={workbenchNav} className="workbench-nav wb-ui-surface" aria-label="工作台主导航">
        <div className="workbench-tabs">
          {WORK_DIRECTION_TABS.map(tab => <button key={tab.id} className={`workbench-tab ${activeTab === tab.id ? 'is-active' : ''}`} type="button"
            disabled={navigationBusy} aria-current={activeTab === tab.id ? 'page' : undefined} onClick={() => changeTab(tab.id)}>{tab.label}</button>)}
          {assignmentDeskEnabled && <button className={`workbench-tab ${activeTab === 'desk' ? 'is-active' : ''}`} type="button"
            disabled={navigationBusy} aria-current={activeTab === 'desk' ? 'page' : undefined} onClick={() => changeTab('desk')}>交办</button>}
          <button className={`workbench-tab ${activeTab === 'todo' && !acceptanceQueue ? 'is-active' : ''}`} type="button"
            disabled={navigationBusy} aria-current={activeTab === 'todo' && !acceptanceQueue ? 'page' : undefined} onClick={() => openTaskQueue(false)}>
            任务{pendingCount > 0 && <span className="tab-badge" aria-label={`${pendingCount} 项待处理`}>{pendingCount}</span>}
          </button>
          <button className={`workbench-tab ${acceptanceQueue ? 'is-active' : ''}`} type="button" disabled={navigationBusy}
            aria-current={acceptanceQueue ? 'page' : undefined} onClick={() => openTaskQueue(true)}>验收</button>
          <button ref={overviewGraphControl} className={`workbench-tab ${onOverview && overviewView === 'graph' ? 'is-active' : ''}`} type="button"
            disabled={navigationBusy} aria-current={onOverview && overviewView === 'graph' ? 'page' : undefined} onClick={() => openOverviewView('graph')}>关系画布</button>
          <button ref={overviewProjectControl} className={`workbench-tab ${onOverview && overviewView === 'projects' ? 'is-active' : ''}`} type="button"
            disabled={navigationBusy} aria-current={onOverview && overviewView === 'projects' ? 'page' : undefined} onClick={() => openOverviewView('projects')}>项目总览</button>
          {[{ id: 'agentSettings', label: 'Agent 设置' }, ...(taskArchiveEnabled ? [{ id: 'taskArchive', label: '归档' }] : []), { id: 'aiWork', label: '工作台设置' }, ...(developmentAcceptanceEnabled ? [DEV_ACCEPTANCE_TAB] : [])].map(tab =>
            <button key={tab.id} className={`workbench-tab ${activeTab === tab.id ? 'is-active' : ''}`} type="button" disabled={navigationBusy}
              aria-current={activeTab === tab.id ? 'page' : undefined} onClick={() => changeTab(tab.id)}>{tab.label}</button>)}
        </div>
      </nav>
      <div className="workbench-head-actions">
        {preview && !adapter.persistentPreview && <span className="command-preview-label" title="刷新后重置，不读取正式资料。">合成预览</span>}
        {(adapter.sharedBridge === true || workspace.sharedWorkspace === true) && <button className="button workbench-refresh-action"
          type="button" aria-disabled={refreshBlocked || undefined}
          title={hasUnsavedDraft ? '请先保存或放弃草稿' : archivePathDirty ? '请先保存或恢复档案位置' : undefined}
          onClick={() => { if (!refreshBlocked) void refreshWorkbench(); }}>刷新工作台</button>}
        {activeTab === 'overview' && <button ref={overviewCreateButton} className="button button-primary" disabled={busy || !showOverview} onClick={addCard} type="button">{firstWorkspace ? '创建第一张业务卡片' : '新建业务卡片'}</button>}
        <WorkbenchUpdateAction adapter={adapter} pageVisible={pageVisible} disabled={busy || workspaceBootPending || needsFullWorkspace} onOpen={openReleaseCenter} observation={releaseObservation} automaticDiscovery={automaticDiscovery} />
      </div>
    </header>
    {(workspaceBootPending || workspaceBootError) && <div className={workspaceBootError ? 'notice notice-error' : 'notice notice-loading'}>
      {workspaceBootError
        ? <p role="alert">{workspaceBootError.timedOut ? '读取工作台超时。' : '读取工作台失败。'}请确认 DSH 已就绪，再重试。</p>
        : <span role="status">{workspaceBootSlow ? '工作台仍在从本机读取数据。' : '正在读取工作台…'}</span>}
      {(workspaceBootSlow || workspaceBootError || workspaceRetryPending) && <button ref={workspaceRetryButton} type="button"
        className="button workspace-boot-retry" aria-disabled={workspaceRetryBlocked || undefined} onClick={retryWorkspaceBoot}>重新读取工作台</button>}
      {workspaceBootError && !workspaceBootError.timedOut && <details><summary>查看读取错误</summary><p>{workspaceBootError.message}</p></details>}
    </div>}
    {activeTab === 'overview' && showOverview && !editingCard && !selectedCard && <details className="notice workbench-first-use">
      <summary>快速上手</summary>
      <div className="workbench-first-use-start">
        {canSaveUnassignedTarget ? <button type="button" className="button button-primary"
          onClick={() => openFirstUsePage('desk', () => deskGoalInput.current)}>写一句目标</button>
          : <button type="button" className="button button-primary" onClick={openManualHandoff}>打开交办表单</button>}
        <p>{canSaveUnassignedTarget ? '保存目标后安排项目和分工。' : '选好卡片和负责人后保存。'}在「任务」跟进进度，到「验收」确认成果。</p>
      </div>
      <div className="workbench-first-use-links" role="group" aria-label="其他入口">
        {canSaveUnassignedTarget && <button type="button" className="text-link" onClick={openManualHandoff}>手动交办</button>}
        <button type="button" className="text-link" onClick={() => openFirstUsePage('agentSettings')}>前往 Agent 设置</button>
        {hasSearchableTasks && <button type="button" className="text-link"
          onClick={openTodoSearch}>按编号查找任务</button>}
        {workspace.archiveWorkspaceCapability && <button type="button" className="text-link" onClick={openAgentArchiveSettings}>
          {workspace.archiveBindingId ? '查看协作档案设置' : '绑定或新建协作档案'}
        </button>}
      </div>
    </details>}
    <div className={`workbench-feedback${error ? ' notice notice-error' : message ? ' notice notice-success' : ''}`} role="status">{error || message}</div>
    {!taskReadFromCardHistory && !taskReadFromArchivedCard && !taskReadFromArchivedAgent && !taskReadFromDetail && !deskRowReadFeedback && !overviewRowFeedback && !ceoReadFeedback && !todoReviewReadFeedback && !todoRowReadFeedback && taskReadNotice}
    {workspace.unreadableHandoffs.length > 0 && <details className="notice notice-error">
      <summary>{workspace.unreadableHandoffs.length} 条任务记录无法读取</summary>
      <p>原记录仍保留。以下任务的详情暂不可用。</p>
      <ul>{workspace.unreadableHandoffs.map(({ handoffId, goal }) => <li key={handoffId}>{goal} <code>{handoffId}</code></li>)}</ul>
    </details>}
    {!cardAssignmentOnly && agentSaveNotices}
    <div className={refreshFeedback ? `notice${manualRefreshFailed ? ' notice-error' : ''}` : ''}>
      <div className="workspace-refresh-feedback" role="status">{refreshFeedbackText}
        {refreshFeedback?.lastRead && <> 上次读取 <time dateTime={refreshFeedback.lastRead.toISOString()}>
          {workbenchDateTime.format(refreshFeedback.lastRead)}</time>。</>}
      </div>
      {manualRefresh?.reason && <details><summary>查看刷新错误</summary><p>{manualRefresh.reason}</p></details>}
    </div>
    {todoSplit && <style>{todoSplitLayout}</style>}
    <div className={needsFullWorkspace ? `notice${workspaceReadError ? ' notice-error' : ''}` : undefined}>
      <div className="workspace-scoped-read-feedback" role="status">{needsFullWorkspace && (workspaceReadError
        ? `${scopedReadLabel}读取${workspaceReadError.timedOut ? '超时' : '失败'}。`
        : `正在读取${scopedReadLabel}…${workspaceReadSlow ? '本机读取耗时较长，可先处理其他事项。' : ''}`)}</div>
      {needsFullWorkspace && (workspaceReadError || scopedRetryPending) && <button type="button" className="button workspace-boot-retry"
        aria-disabled={scopedRetryPending || undefined} onClick={(event) => {
          if (scopedRetryPending) return;
          scopedRetryOrigin.current = { adapter, tab: activeTab, cardId: detailCardId, element: event.currentTarget };
          setWorkspaceReadError(null);
          setWorkspaceReadRetry((old) => old + 1);
        }}>重新读取</button>}
      {needsFullWorkspace && workspaceReadError?.message && !workspaceReadError.timedOut
        && <details><summary>查看读取错误</summary><p>{workspaceReadError.message}</p></details>}
    </div>
    {activeTab === 'desk' && showOverview && <div className="assignment-desk">
      {deskPersonalOpen ? <ArchivePersonalIntake adapter={adapter} onClose={closeDeskArchive} onSaved={onDeskArchiveSaved} /> : <>
        <OwnerAttention adapter={adapter} items={[...taskAttentionItems, ...operatingAttention]}
          onOpen={(issue, trigger) => {
            if (issue.handoffId) {
              const summary = issue.task ?? { id: issue.handoffId, ...(issue.cardId ? { cardId: issue.cardId } : {}) };
              if (!issue.task && !changeTab('todo')) return;
              return viewOverviewHandoff(summary, { trigger, ...(issue.task && { overviewTaskSource: 'desk' }),
                ...(issue.section && { openTaskSection: issue.section }), requireTaskRead: !issue.task });
            }
            openOperatingIssue(issue);
          }} />
        <div className="operations-home-intake">
        {canSaveUnassignedTarget && <AssignmentGoal goal={ceoGoal} goalInput={deskGoalInput} busy={busy} feedback={ceoGoalSaveFeedback}
          saveButton={ceoGoalSaveButton} checkButton={ceoGoalCheckButton}
          clarificationAvailable={workspace.ceoGoalPlanningCapability === true}
          automaticAvailable={typeof adapter.beginCeoGoal === 'function'} onManualHandoff={ceoOperatingDraft ? null : openManualHandoff}
          projectLabel={ceoOperatingDraft && workspace.cards.find(card => card.id === ceoOperatingDraft.cardId)?.projectName}
          onClearProject={() => { setCeoOperatingDraft(null); setCeoGoalSaveFeedback(null); }}
          onConfigureModel={() => {
            if (!changeTab('agentSettings')) return;
            const ceo = workspace.agents.find(agent => agent.id === DEFAULT_CEO_AGENT_ID);
            if (ceo) startAgentManagementDraft(ceo);
          }} receiptButton={ceoGoalReceiptButton}
          savedStatus={ceoSavedTargetId && (deskGoalNextSteps.get(ceoSavedTargetId)?.label ?? '目标已保存')}
          onOpenSaved={() => showDeskTarget(ceoSavedTargetId, null, false, true)}
          onChange={value => { setCeoGoal(value); setCeoGoalSaveFeedback(null); setCeoSavedTargetId(null); }}
          onSave={submitDeskGoal} onCheck={checkCeoGoalSave} />}
        <div className="operations-home-sidebar">
          {workspace.archiveWorkspaceCapability && <HomeArchiveEntry state={deskArchiveState} name={deskArchiveFolder}
          canCreate={typeof adapter.createPersonalArchive === 'function'} disabled={busy}
          onOpen={openDeskArchiveShortcut} onCreate={openDeskArchive} onImport={() => openDeskArchiveSettings('location')} />}
        {adapter.operationsTrial && !workspace.archiveWorkspaceCapability && <section className="operations-home-archive wb-ui-surface" aria-label="协作档案">
          <h2>协作档案</h2><p>请在独立 DSH 中试用档案绑定与恢复。</p>
        </section>}
        <section className="assignment-overview wb-ui-surface" aria-label="业务概览">
          <div><h2>业务概览</h2><p>{new Set(workspace.cards.map(card => card.projectName).filter(Boolean)).size} 个项目 · {workspace.agents.filter(agent => agent.status === 'enabled').length} 位启用成员</p></div>
          <button className="button" type="button" disabled={busy} onClick={() => openOverviewView('graph')}>查看关系画布</button>
        </section>
        </div>
        </div>
        {recoveredDeskArchive && <div className="assignment-archive assignment-archive-hint wb-ui-surface">
          <span role="status">已找回上次建档结果。协作档案已保存并绑定。</span>
          <button className="text-link" type="button"
            onClick={() => acknowledgeDeskArchive(recoveredDeskArchive.requestId, recoveredDeskArchive.bindingId)}>知道了</button>
        </div>}
        <AssignmentTasks handoffs={visibleTodoHandoffs} workflowActionChildren={workflowActionChildren} targets={workspace.unassignedTargets} goalNextSteps={deskGoalNextSteps} attributionGoals={attributionGoals} statusForTask={statusForCardTask} activeWorkflowByTask={activeWorkflowByTask} completedWorkflowIds={completedWorkflowIds} needsWorkflowDecision={deskWorkflowDecisions} reviewRequests={workspace.reviewRequests} canArrangeSavedAssignment={canArrangeSavedAssignment}
          selectedGroup={deskFilter} onGroupChange={(group, keepReturnedTask) => {
            if (!keepReturnedTask) setDeskReturnHandoffId(null);
            if (group !== deskFilter) setDeskTaskLimit(undefined);
            setDeskFilter(group);
            saveOperatingPreference('desk-task-filter', group);
          }} visibleLimit={deskTaskLimit} onShowMore={(group, limit) => {
            setDeskFilter(group);
            setDeskTaskLimit(limit);
          }} headingRef={deskTasksHeading} busy={busy} returnHandoffId={deskReturnHandoffId} readFeedback={deskRowReadFeedback}
          onOpenTarget={target => openDeskTarget(target.id)} onViewCompleted={viewCompletedDeskTasks}
          onFindTasks={hasSearchableTasks ? openTodoSearch : undefined}
          onOpenTask={(handoff, trigger) => viewOverviewHandoff(handoff, {
            trigger, overviewTaskSource: 'desk', openDeskDecision: deskWorkflowDecisions.has(handoff.id),
          })} />
        {(workspace.archiveWorkspaceCapability || !canSaveUnassignedTarget) && <details className="assignment-utilities">
          <summary>更多操作</summary>
          <div className="assignment-shortcuts" role="group" aria-label="交办台快捷入口">
            {!canSaveUnassignedTarget && <button className="button" type="button" disabled={busy} onClick={openManualHandoff}>手动交办</button>}
             {workspace.archiveWorkspaceCapability && deskArchiveState === 'ready' && deskProjectsAwaitingSync === archiveBindingId &&
              <button className="button" type="button" disabled={busy} onClick={() => openDeskArchiveSettings('sync')}>去同步项目</button>}
          </div>
        </details>}
        <AssignmentArchive adapter={adapter} archiveState={deskArchiveState} revision={`${workspace.workspaceRevision ?? ''}:${deskArchiveGoalRevision}`} visible={pageVisible}
          targets={workspace.unassignedTargets} goalNextSteps={deskGoalNextSteps} onOpenTarget={openDeskTarget}
          archiveDisclosure={deskGenericArchiveDisclosure}
          returnFile={deskArchiveReturnFile} onReturnFileShown={() => setDeskArchiveReturnFile(null)}
          onOpenTask={(task, file, trigger) => viewOverviewHandoff(task, {
            trigger, expectedCardId: task.cardId, overviewTaskSource: 'desk', deskArchiveFile: file,
          })}
          onSettings={() => openDeskArchiveSettings('location')} onCreate={typeof adapter.createPersonalArchive === 'function' ? openDeskArchive : null}
          noticeDismissed={dismissedDeskArchiveState === deskArchiveState} onDismiss={() => setDismissedDeskArchiveState(deskArchiveState)} busy={busy} />
      </>}
    </div>}
    <div className={`workbench-grid ${(showTaskDetail || editingCard) && showCardDetail ? 'has-detail' : ''}${todoSplit ? ' todo-task-deck' : ''}${todoDetailActive ? ' todo-task-route' : ''}${activeTab === 'desk' ? ' assignment-grid-inactive' : ''}`}>
      {direction && <div className="operating-direction-view" hidden={activeTab !== direction.id}>
        {direction.id === 'videoEditing' && <VideoEditingPage settingsOnly />}
        <OperatingDirectionEntry adapter={adapter} cards={workspace.cards} registeredProjectCardIds={workspace.registeredProjectCardIds} capability={direction.capability}
          heading={direction.id === 'videoEditing' ? '项目与交办' : undefined}
          busy={busy} onHandoff={openOperatingHandoff}
          onProjectCreated={rememberOperatingProject}
          tasks={direction.id === 'videoEditing' ? overviewHandoffs.filter(isVideoTask) : []}
          onOpenTask={(task, trigger) => viewOverviewHandoff(task, { trigger, expectedCardId: task.cardId, overviewTaskSource: 'videoEditing' })} />
      </div>}
      {(activeTab === 'overview' || (activeTab === 'agentSettings' || readingAgentCardHistory) && graphAgentJourney
        || activeTab === 'todo' && (overviewTaskOrigin || cardHistoryOrigin?.tab === 'overview')) && showOverview && <div className="overview-content overview-command-deck" data-overview-view={overviewView} hidden={activeTab !== 'overview'}>
        <style>{overviewDesktopLayout}</style>
        <header className="overview-command-header">
          <div><span className="overview-command-kicker">组织与业务</span><h2>业务总览</h2></div>
          <div className="overview-header-actions wb-ui-surface">
            <div className="overview-view-switch wb-ui-surface">
              <button ref={overviewListControl} className={overviewView === 'list' ? 'is-active' : ''} type="button" disabled={busy} aria-pressed={overviewView === 'list'}
                aria-disabled={overviewView === 'projects' && projectProgressDraftDirty} title={overviewView === 'projects' && projectProgressDraftDirty ? '先保存记录或取消编辑' : undefined} onClick={() => chooseOverviewView('list')}>卡片列表</button>
            </div>
            <button ref={overviewSupportJump} className="button overview-support-jump" type="button" aria-controls={overviewSupportId}
              onClick={() => {
                const support = overviewSupportRef.current;
                if (support) support.dataset.navigationActive = '';
                focusOverviewControl(support?.querySelector(':scope > details[open] > summary') ?? support?.querySelector(':scope > details > summary'));
              }}>前往 CEO 工作区</button>
          </div>
        </header>
        <div className="overview-view overview-command-canvas" hidden={overviewView !== 'graph'}><GraphCanvas
          visible={activeTab === 'overview' && overviewView === 'graph'}
          groups={overviewGroups}
          starterCardIds={starterCardIds}
          agents={workspace.agents}
          handoffs={overviewHandoffs}
          displayGoals={attributionGoals}
          selectedId={selectedId}
          busy={busy}
          overviewRef={overviewRef}
          onSelectCard={openCardDetails}
          onOpenAgentCards={(agent, origin, restoreInspector) => {
            if (hasUnsavedDraft || busyRef.current) { setError('请先保存或放弃当前草稿，再查看负责卡片'); return false; }
            setOverviewCardJourney({ origin: captureDetailOrigin(origin), restoreInspector,
              previousOwnerId: overviewCardAgentId, previousQuery: overviewScopedSearch,
              selectedCardId: selectedId });
            setOverviewScopedSearch('');
            setOverviewCardAgentId(agent.id);
            chooseOverviewView('list');
            return true;
          }}
          onEditAgent={(agent, trigger) => {
            if (archivePathDirty || projectProgressDraftDirty) { setError('先保存或放弃当前草稿，再编辑 Agent'); return false; }
            return openAgentSettings(agent, startAgentManagementDraft, (tabId) => {
              setGraphAgentJourney({ origin: captureDetailOrigin(trigger), agentName: agent.name });
              setActiveTab(tabId);
            });
          }}
          executionStatus={overviewExecutionStatus}
          formatDate={formatDate}
        /></div>
        {overviewView === 'list' && <div ref={overviewListPane} className="overview-view wb-ui-surface"><OverviewCardList
          cards={workspace.cards} starterCardIds={starterCardIds} agents={cardAgentRoster} handoffs={overviewHandoffs} busy={busy} onSelectCard={openCardDetails} onViewHandoff={viewOverviewHandoff}
          displayGoals={attributionGoals}
          executionStatus={cardExecutionStatus} statusForTask={statusForCardTask}
          ownerId={overviewCardAgentId} onClearOwner={() => setOverviewCardAgentId(null)}
          onBackToGraph={overviewCardJourney && (() => {
            if (hasUnsavedDraft || busyRef.current) { setError('请先保存或放弃当前草稿，再返回关系画布'); return; }
            setOverviewCardAgentId(overviewCardJourney.previousOwnerId);
            setOverviewScopedSearch(overviewCardJourney.previousQuery);
            if (selectedId !== overviewCardJourney.selectedCardId) {
              const priorCard = workspace.cards.find((card) => card.id === overviewCardJourney.selectedCardId);
              detailOrigin.current = null;
              if (priorCard) selectCard(priorCard);
              else closeDetails();
            }
            setOverviewCardJourney(null);
            chooseOverviewView('graph');
            restoreDetailOrigin(overviewCardJourney.origin, () => overviewGraphControl.current?.focus({ preventScroll: true }), overviewCardJourney.restoreInspector);
          })}
          query={overviewCardAgentId ? overviewScopedSearch : overviewCardSearch} onQueryChange={overviewCardAgentId ? setOverviewScopedSearch : setOverviewCardSearch}
          scope={overviewCardScope} onScopeChange={setOverviewCardScope} readFeedback={overviewRowFeedback}
          archivedCards={!overviewCardAgentId && cardArchiveAvailable && <ArchivedCardsPanel adapter={adapter} agents={workspace.agents} searchAgents={cardAgentRoster}
            revision={cardArchiveRevision} busy={busy || hasUnsavedDraft} historyBusy={busy}
            handoffs={overviewHandoffs} displayGoals={attributionGoals} unreadableHandoffs={workspace.unreadableHandoffs} describeExecution={overviewExecutionStatus}
            historyReadFeedback={taskReadFromArchivedCard ? { cardId: taskOpenFeedback.options.expectedCardId,
              taskId: taskOpenFeedback.summary.id, content: taskReadNotice } : undefined}
            onRestore={(card, onError, check, restoreOwnerId) => changeCardArchive(card, false, onError, check, restoreOwnerId)}
            onViewTask={(task, trigger, card) => viewOverviewHandoff(task, { trigger, expectedCardId: card.id, overviewTaskSource: 'card-archive' })} />}
          returnedTask={overviewTaskReturn?.view === 'list' ? overviewTaskReturn : null} onDismissReturnedTask={() => setOverviewTaskReturn(null)}
        /></div>}
        {projectOverviewVisited && <div ref={overviewProjectPane} className="overview-view wb-ui-surface" hidden={overviewView !== 'projects'}><ProjectOverview
          adapter={adapter} githubUpgradeRevision={githubUpgradeRevision} operatingFocus={operatingFocus}
          onOperatingFocusHandled={() => setOperatingFocus(null)}
          onOperatingProjectSaved={rememberOperatingProject}
          onOperatingHandoff={openOperatingHandoff}
          renderOperatingProject={({ card, profile, builtinGitHub, refreshCapabilities }) => <>
            <ProjectSourceAttention adapter={adapter} items={operatingAttention.filter(issue => issue.cardId === card.id)}
              onChanged={refreshOperatingAttention} onOpen={issue => openOperatingIssue(issue, true)} />
            {(builtinGitHub || profile?.capabilities.some(item => item.capability === 'github')) && typeof adapter.getGitHubProjectBinding === 'function' &&
              <div data-operating-source="github" tabIndex={-1}>
                <GitHubProjectObservations adapter={adapter} projectId={card.id} cardId={card.id} formatDate={formatDate}
                  onStateChanged={() => { refreshOperatingAttention(); refreshCapabilities(); }}
                  defaultRepository={builtinGitHub ? RELEASE_REPOSITORY : undefined}
                  version={profile?.capabilities.find(item => item.capability === 'github')?.version ?? 2}
                  onOpenSuggestionHandoff={(goal, githubSource) => openOperatingHandoff(card, goal, 'github', { githubSource })} />
              </div>}
            {profile?.capabilities.some(item => item.capability === 'douyin') && workspace.douyinObservationCapability === true &&
              <div data-operating-source="douyin" tabIndex={-1}>
                <ProjectDouyin key={card.id} adapter={adapter} card={card} onAction={(sourceCard, text, snapshotId) => openOperatingHandoff(sourceCard, text, 'douyin', { sourceSnapshotId: snapshotId })}
                  onStateChanged={refreshOperatingAttention} onCreateHandoffDraft={useDouyinProjectDraft} onViewLinkedHandoff={viewDouyinHandoff} />
              </div>}
          </>}
          cards={workspace.cards} starterCardIds={starterCardIds} agents={cardAgentRoster} handoffs={overviewHandoffs} busy={busy} onSelectCard={openCardDetails} onViewHandoff={viewOverviewHandoff}
          displayGoals={attributionGoals}
          projectProgress={workspace.projectProgress} registeredProjectCardIds={workspace.registeredProjectCardIds} onSaveProjectProgress={saveProjectProgress} onProjectProgressDraftDirtyChange={setProjectProgressDraftDirty}
          cycleViews={projectCycleViews} onCycleViewChange={(key, changes) => setProjectCycleViews(old => ({
            ...old, [key]: { ...old[key], ...changes },
          }))}
          activeWorkflowByTask={activeWorkflowByTask} completedDeliveryByTask={completedDeliveryByTask} pendingDeliveryAcceptances={workspace.pendingDeliveryAcceptances}
          reviewRequests={workspace.reviewRequests} executionStatus={cardExecutionStatus} statusForTask={statusForCardTask} formatDate={formatDate} query={overviewProjectSearch} onQueryChange={setOverviewProjectSearch} readFeedback={overviewView === 'projects' ? overviewRowFeedback : null}
          returnedTask={overviewTaskReturn?.view === 'projects' ? overviewTaskReturn : null} onDismissReturnedTask={() => setOverviewTaskReturn(null)}
        /></div>}
        <section id={overviewSupportId} className="overview-command-support" aria-label="CEO 工作区" ref={overviewSupportRef}
          onFocusCapture={keepCeoKeyboardFocusVisible} onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) delete event.currentTarget.dataset.navigationActive;
          }}>
        <div className="overview-support-toolbar" role="group" aria-label="CEO 工作区导航">
          <button className="button overview-support-back" type="button" onClick={() => focusOverviewControl(overviewSupportJump.current)}>返回业务总览</button>
          <div className="overview-support-panel-links">
            {canSaveUnassignedTarget && <button className="button" type="button" onClick={() => focusCeoTaskSource('goal', true)}>前往交办目标</button>}
            <button className="button" type="button" onClick={() => focusCeoTaskSource('report', true)}>前往 CEO 日报</button>
            {!preview && workspace.ceoControlledPatrolCapability === true && <button className="button" type="button"
              onClick={() => focusCeoTaskSource('patrol', true)}>前往受控巡查</button>}
          </div>
        </div>
        {canSaveUnassignedTarget && <details className="ceo-goal-intake wb-ui-surface" aria-label="给 CEO 交办目标">
          <summary><span className="overview-support-copy"><b>给 CEO 交办</b><small>记录待推进的目标</small></span></summary>
          <div className="overview-intake-body">
          <form onSubmit={(event) => { event.preventDefault(); saveCeoGoal(); }}>
            <label htmlFor="ceo-goal-input">交办目标</label>
            <textarea id="ceo-goal-input" aria-describedby={`${overviewSupportId}-goal-hint`} rows={2} value={ceoGoal} maxLength={500} disabled={busy} placeholder="直接写下你希望推进的目标" onChange={(event) => {
              setCeoGoal(event.target.value);
              setCeoGoalSaveFeedback(null);
              setCeoSavedTargetId(null);
            }} />
            <button ref={ceoGoalSaveButton} className="button button-primary" type="submit" aria-disabled={busy || undefined}
              disabled={!ceoGoal.trim() || ceoGoal.trim().length > 500}>交给 CEO</button>
          </form>
          <p id={`${overviewSupportId}-goal-hint`}>CEO 会判断业务归属和岗位，并在现有授权范围内安排任务。普通任务最多使用 10 次模型请求，可能按 DSH 账户计费。剩余额度够用时，独立复核退回可在原范围内自动返工一次。使用任务和相关业务卡、岗位配置。项目文件仅在单独授权后使用。复核时可随任务保存必交文本的本地只读副本。此入口不会启用终端、联网或外发。需要新增权限、额外投入或超出范围时会暂停并说明原因。</p>
          <p className="task-save-feedback" role="status" aria-atomic="true">
            {ceoGoalSaveFeedback?.saving ? '正在保存目标…' : ceoGoalSaveFeedback?.checking ? '正在核对本次保存…' : ceoSavedTargetId ? '目标已记录。' : null}
          </p>
          <div className="notice notice-error task-save-feedback" role="alert">{ceoGoalSaveFeedback?.error}</div>
          {ceoGoalSaveFeedback?.canCheck && <button ref={ceoGoalCheckButton} className="button" type="button"
            aria-disabled={busy || undefined} onClick={checkCeoGoalSave}>核对本次保存</button>}
          {ceoSavedTargetId && <button ref={ceoGoalReceiptButton} className="button" type="button" onClick={() => openDeskTarget(ceoSavedTargetId)}>打开原交办</button>}
          </div>
        </details>}
        <DailyReport handoffs={overviewHandoffs} cards={workspace.cards} displayGoals={attributionGoals} reviewRequests={workspace.reviewRequests ?? []}
          readFeedback={ceoReadFeedback?.source === 'report' ? ceoReadFeedback : null}
          activeWorkflowByTask={activeWorkflowByTask} pendingDeliveryAcceptances={workspace.pendingDeliveryAcceptances} busy={busy}
          onViewHandoff={viewOverviewHandoff} executionStatus={cardExecutionStatus} statusForTask={statusForCardTask} formatDate={formatDate} ceoManualPatrol={workspace.ceoManualPatrol} ceoManualReviewHandoff={workspace.ceoManualReviewHandoff} ceoScheduleAdapter={workspace.ceoScheduleAdapter} ceoScheduleIntake={workspace.ceoScheduleIntake} runtimeDiagnostics={workspace.runtimeDiagnostics}
          manualPatrolFeedback={manualPatrolFeedback} onRunManualPatrol={typeof adapter.runCeoManualPatrol === 'function' ? runCeoManualPatrol : undefined} onRefreshManualPatrol={refreshCeoManualPatrol}
          onCreateCEOReview={createCeoManualReviewHandoff} onPrepareScheduleIntake={prepareCeoScheduleIntake} onCreateSchedule={createCeoSchedule} onDisableSchedule={disableCeoSchedule} />
        {!preview && workspace.ceoControlledPatrolCapability === true && <CeoControlledPatrolSection
          visible={activeTab === 'overview'} adapter={adapter} cards={workspace.cards} handoffs={overviewHandoffs} busy={busy} onViewHandoff={viewOverviewHandoff}
          readFeedback={ceoReadFeedback?.source === 'patrol' ? ceoReadFeedback : null}
          onUpdated={() => { void reload().catch((reason) => setError(messageOf(reason))); }} />}
        </section>
      </div>}
      {taskArchiveEnabled && !needsAgentCatalog && (activeTab === 'taskArchive' || readingAgentArchiveHistory) &&
        <section className="workbench-task-archive wb-ui-surface" aria-label="归档" hidden={activeTab !== 'taskArchive'}>
          <h2>归档</h2>
          <TaskArchiveSection adapter={adapter} active={activeTab === 'taskArchive'} busy={busy || hasUnsavedDraft}
            revision={taskArchiveRevision} onChange={changeTaskLifecycle} />
          {typeof adapter.previewAgentReactivation === 'function' && typeof adapter.reactivateAgent === 'function' &&
            <ArchivedAgentRoster organizationCatalog={workspace.organizationCatalog} busy={busy} blocked={hasUnsavedDraft}
              onPreview={previewAgentReactivation} onReactivate={(...args) => changeAgentLifecycle('reactivation', ...args)}
              renderHistory={agent => <CardRunHistory agentId={agent.id} handoffs={overviewHandoffs} displayGoals={attributionGoals}
                unreadableHandoffs={workspace.unreadableHandoffs} describeExecution={overviewExecutionStatus}
                readFeedback={taskReadFromArchivedAgent && taskOpenFeedback.options.expectedAgentId === agent.id
                  ? { taskId: taskOpenFeedback.summary.id, content: taskReadNotice } : undefined}
                busy={busy || hasUnsavedDraft} onOpen={(task, trigger) => viewOverviewHandoff(task, {
                  trigger, expectedAgentId: agent.id, expectedCardId: task.cardId, overviewTaskSource: 'agent-archive',
                  overviewTaskFallback: trigger.closest('.agent-archived-roster')?.querySelector(':scope > summary'),
                })} />} />}
        </section>}
      {!needsAgentCatalog && (activeTab === 'agentSettings' || readingAgentCardHistory) && <AgentSettingsPage hidden={activeTab !== 'agentSettings'}
        onOpenAgentArchive={taskArchiveEnabled ? () => changeTab('taskArchive') : undefined}
        onPreviewAgentReactivation={!taskArchiveEnabled && typeof adapter.previewAgentReactivation === 'function' ? previewAgentReactivation : undefined}
        onReactivateAgent={!taskArchiveEnabled && typeof adapter.reactivateAgent === 'function' ? (...args) => changeAgentLifecycle('reactivation', ...args) : undefined}
        initialTeamProposal={teamProposalRequest}
        onReturnToWorkflowStep={workflowAgentReturn?.adapter === adapter ? returnToWorkflowStep : undefined}
        workflowReturnLabel={workflowAgentReturn?.target ? '返回任务安排' : workflowAgentReturn?.stepId ? '返回原步骤' : '返回原任务'}
        canvasReturn={graphAgentJourney && { name: graphAgentJourney.agentName, onReturn: returnFromGraphAgent, blocked: hasUnsavedDraft || archivePathDirty }}
        adapter={adapter} preview={preview} companyHierarchyCapability={workspace.companyRolesCapability === true} agentAssistantCapability={workspace.agentAssistantCapability === true} localTextExecutionCapability={workspace.localTextExecutionCapability === true} dshAgentModelsCapability={workspace.dshAgentModelsCapability === true} archiveBindingId={workspace.archiveBindingId}
        onOpenArchiveSettings={workspace.archiveWorkspaceCapability === true || (preview && adapter?.persistentPreview === true) ? openAgentArchiveSettings : undefined} retirementBlocked={hasUnsavedDraft}
        agents={workspace.agents} teamProposalAgents={workspace.teamProposalAgents} cards={workspace.cards} organizationCatalog={workspace.organizationCatalog} busy={busy} onSelectCard={openCardDetails}
        onSavePosition={(input, reportError) => saveOrganizationRecord('position', input, reportError)}
        onSaveSkill={(input, reportError) => saveOrganizationRecord('skill', input, reportError)}
        agentManagementDraft={agentManagementDraft} onAgentDraftChange={setAgentManagementDraft}
        modelDraftStatus={agentModelDraftStatus} onModelDraftStatusChange={updateAgentModelDraft}
        agentEditSaveStatus={currentAgentEditSave?.status} agentEditConflictFields={currentAgentEditSave?.conflicts} onCheckAgentEdit={checkAgentManagementEdit}
        onStartAgentCreate={(initial) => startAgentManagementDraft(null, initial)} onStartAgentEdit={startAgentManagementDraft}
        onCancelAgentDraft={cancelAgentManagementDraft} onSaveAgentDraft={saveAgentManagementDraft}
        onCatalogDraftDirtyChange={setCatalogDraftDirty}
        previewHierarchy={companyHierarchyEnabled}
        onOrganizationSuggestionEdit={editAgentFromOrganizationSuggestion}
        onOrganizationSuggestionCreate={createAgentFromOrganizationSuggestion}
        onOrganizationSuggestionTemporaryTask={prepareTemporaryTaskFromOrganizationSuggestion}
        onPreviewAgentRetirement={typeof adapter.previewAgentRetirement === 'function' && (preview || workspace.companyRolesCapability === true) ? previewAgentRetirement : undefined}
        onRetireAgent={typeof adapter.retireAgent === 'function' && (preview || workspace.companyRolesCapability === true) ? (...args) => changeAgentLifecycle('retirement', ...args) : undefined}
        onListAgentProfileVersions={typeof adapter.listAgentProfileVersions === 'function' && (preview || workspace.companyRolesCapability === true) ? listAgentProfileVersions : undefined}
        onGetAgentProfileVersion={typeof adapter.getAgentProfileVersion === 'function' && (preview || workspace.companyRolesCapability === true) ? getAgentProfileVersion : undefined}
      />}
      {!needsFullWorkspace && activeTab === 'aiWork' && <AiWorkspacePage rememberedSection={rememberedSettingsSection} releaseOpenRequest={settingsReleaseOpenRequest}
        onReleaseOpenRequestHandled={() => setSettingsReleaseOpenRequest(false)} onReleaseUpdateState={observeReleaseState} releaseDiscovery={releaseDiscovery} globalUpdateDiscovery={automaticDiscovery}
        onOpenUpdateQueueTask={(task, trigger) => viewOverviewHandoff({ id: task.handoffId, cardId: task.cardId }, { trigger, expectedCardId: task.cardId })}
        onOpenRecoveredTask={(task, trigger) => viewOverviewHandoff(task, { trigger, expectedCardId: task.cardId })}
        adapter={adapter} preview={preview} busy={busy} executionSettings={workspace.executionSettings} onSetExecutionConcurrency={updateExecutionConcurrency}
        executionSaveStatus={scheduleSave?.adapter === adapter ? scheduleSave.status : undefined} onRefreshExecutionSettings={refreshWorkbench}
        executionLimitDraft={scheduleDraft?.adapter === adapter ? scheduleDraft.value : null}
        onExecutionLimitDraftChange={value => setScheduleDraft(value === null ? null : { adapter, value })} archiveWorkspaceCapability={workspace.archiveWorkspaceCapability === true} onArchiveBindingChanged={(bindingId, unavailable, root) => {
          archiveBindingSequence.current += 1;
          setArchiveBindingRead({ adapter, status: 'loaded', bindingId, root, unavailable });
          setWorkspace((old) => ({ ...old, archiveBindingId: bindingId ?? null }));
        }} onArchiveCardsSynced={reloadAfterArchiveSync} canSyncArchiveCards={!hasUnsavedDraft} archiveOpenRequest={archiveOpenRequest} onArchiveOpenRequestHandled={archiveOpenRequestHandled} onArchivePathDirtyChange={setArchivePathDirty} onArchivePassageSaved={() => setArchivePassageRevision((revision) => revision + 1)} cards={workspace.cards}
        archiveReturn={archiveSourceOrigin ? { label: archiveSourceOrigin.task ? '返回原任务'
          : archiveSourceOrigin.tab === 'desk' ? '返回交办台' : '返回原卡片', onClick: returnFromArchiveSource } : null}
      />}
      {activeTab === DEV_ACCEPTANCE_TAB.id && developmentAcceptanceEnabled && <DevelopmentAcceptancePage
        workspace={workspace} adapter={adapter} busy={busy} run={run} setWorkspace={setWorkspace} setMessage={setMessage} setError={setError}
        topicProps={{ candidates: workspace.topicCandidates ?? [], cards: workspace.cards, handoffs: workspace.handoffs, draft: topicExplorationDraft, onDraftChange: setTopicExplorationDraft, busy, onExplore: exploreTopic, onAdoptCandidate: adoptTopicCandidate, onViewHandoff: viewHandoff, onUpdated: () => reload(), authorizationAdapter: adapter, publicTopicSearchAvailable: workspace.publicTopicSearchAvailable === true }}
        modelTrialProps={{ records: workspace.modelTrialPreparations ?? [], transportDiagnostics: workspace.modelTrialTransportDiagnostics ?? [], draft: modelTrialDraft, onDraftChange: setModelTrialDraft, busy, onPrepare: prepareModelTrial, modelTrialRunAvailable: false, modelTrialReconcileAvailable: false, attempts: workspace.modelTrialAttempts ?? [], uncertainPreparationIds: uncertainModelTrialIds, onRunPrepared: runPreparedModelTrial, onRecheck: recheckModelTrial, onReconcile: reconcileModelTrialAttempt }}
        longTermContractProps={{ draft: workspace.longTermServiceContractDraft ?? null, concurrencyAvailable: workspace.longTermServiceContractDraftConcurrencyAvailable === true, busy, onSave: saveLongTermModelContractDraft, preparations: workspace.modelTrialPreparations ?? [], attempts: workspace.modelTrialAttempts ?? [], confirmations: workspace.modelTrialConditionConfirmations ?? [], onConfirmPreparation: confirmModelTrialConditions, onRevokeConfirmation: revokeModelTrialConditionConfirmation }}
      />}
      {activeTab === 'todo' && (!needsFullWorkspace || canUseTodoOverview) && <TodoPage resultsRef={todoResultsRef} activeTaskId={todoDetailActive ? (archivedHandoff?.id ?? selectedHandoffId) : null} searchState={todoSearchState}
        showingAcceptance={acceptanceQueue} onSearchStateChange={setTodoSearchState}
        ceoTargetsByHandoff={ceoTargetsByHandoff}
        workflowTaskRelations={workspace.workflowTaskRelations ?? []} workflowActionChildren={workflowActionChildren} pendingCount={pendingCount}
        displayGoals={attributionGoals} canArrangeSavedAssignment={canArrangeSavedAssignment} attributionHistory={attributionHistory} savedGoalAttribution={savedGoalAttribution}
        resultSummaryRevision={workspace.overviewHandoffsRevision} readResultSummaries={adapter.getOverviewResultSummaries}
        onRefreshWorkspace={refreshWorkbench} refreshBlocked={refreshBlocked} executionQueueWait={workspace.executionQueueWait}
        handoffs={visibleTodoHandoffs} unreadableHandoffs={workspace.unreadableHandoffs} cards={workspace.cards} reviewRequests={workspace.reviewRequests ?? []} workflowDecisions={workspace.workflowDecisions ?? []} pendingDeliveryAcceptances={workspace.pendingDeliveryAcceptances} completedWorkflowIds={completedWorkflowIds} completedDeliveryByTask={completedDeliveryByTask} activeWorkflowByTask={activeWorkflowByTask} osActionProposals={workspace.osActionProposals ?? []} executionPermissionRequests={workspace.executionPermissionRequests ?? []} nativeTextAuthorizations={workspace.nativeTextAuthorizations} goalWorkflowDecisionCapability={workspace.goalWorkflowDecisionCapability === true} busy={todoBusy} onViewHandoff={viewOverviewHandoff} executionStatus={executionStatus} formatDate={formatDate} onCompose={openTodoComposer}
        reviewReadFeedback={todoReviewReadFeedback} taskReadFeedback={todoRowReadFeedback}
        focusedGoal={guidedTarget && {
          busy: todoBusy || editingCard,
          returnLabel: deskTarget.fromTaskList ? '返回任务列表' : deskTarget.archiveFile ? '返回协作档案' : '返回交办台',
          onReturn: () => {
            if (deskTarget.fromTaskList) {
              returnToTaskGoalList(guidedTarget.id);
              return;
            }
            if (!changeTab('desk')) return;
            if (deskTarget.archiveFile) {
              setDeskArchiveReturnFile(deskTarget.archiveFile);
              return;
            }
            requestAnimationFrame(() => {
              const heading = deskTasksHeading.current;
              const row = heading?.closest('.assignment-tasks')?.querySelector(`[data-desk-target-id="${CSS.escape(guidedTarget.id)}"]:enabled`);
              (row || heading)?.focus();
            });
          },
          onViewAll: !deskTarget.fromTaskList ? () => {
            todoEntryFocus.current = 'results';
            setSavedTargetsOpen(true);
            setTodoSearchState({ filter: 'all', query: '' });
            setDeskTarget(null);
          } : undefined,
        }}
        pendingGoals={guidedTarget ? <section className="unassigned-targets" aria-label="目标归属记录">
          <ul>{(() => {
          const item = guidedTarget;
          const cardDraft = unassignedTargetCardDrafts[item.id];
          const feedback = unassignedTargetFeedback?.targetId === item.id ? unassignedTargetFeedback : null;
          const savedCardId = item.cardId ?? null;
          const selectedCardId = cardDraft ? cardDraft.cardId ?? '' : item.cardId ?? '';
          const targetCard = workspace.cards.find((card) => card.id === item.cardId);
          const targetCardLabel = targetCard ? cardLabel(targetCard) : '原关联卡片不可用';
          const targetAgent = workspace.agents.find((agent) => agent.id === targetCard?.responsibleAgentId);
          const targetAssigned = targetCard && describeCardAssignee(targetCard, targetAgent).state === 'assigned';
          const cardChangePending = Boolean(cardDraft && cardDraft.cardId !== savedCardId);
          const clearingCard = cardChangePending && !selectedCardId;
          const selectedCard = cardChangePending ? workspace.cards.find((card) => card.id === selectedCardId) : targetCard;
          const selectedCardUnavailable = Boolean(selectedCardId && !selectedCard);
          const selectedAssignee = cardChangePending && selectedCard
            ? describeCardAssignee(selectedCard, workspace.agents.find((agent) => agent.id === selectedCard.responsibleAgentId)) : null;
          const pendingCardHint = item.handoffId ? '这次修改只会更新已保存目标的关联。'
            : clearingCard ? '取消关联后，目标会保留，可以稍后重新选卡。'
              : selectedAssignee?.state === 'assigned' ? `所选卡片的负责人是「${selectedAssignee.label}」。确认卡片后可以创建交办。`
                : selectedAssignee?.state === 'unassigned' ? '所选卡片还没有负责人。确认卡片后可以设置。'
                  : selectedAssignee ? '所选卡片的负责人不可用。确认卡片后可以更换负责人。' : '';
          const workflow = teamWorkflowForGoal(item.goal, targetCard?.projectName, staffingRoster);
          const linkedHandoff = item.handoffId ? todoHandoffs.find((handoff) => handoff.id === item.handoffId) : null;
          const arrangeLinkedTask = canArrangeSavedAssignment(linkedHandoff);
          const createAndOpenPlan = deliveryPlanningAvailable ? deskTarget : null;
          const attributionHandoffId = item.attributionHandoffId ?? item.attributionHandoffIds?.[0];
          const attributionHandoff = attributionHandoffId ? todoHandoffs.find((handoff) => handoff.id === attributionHandoffId) : null;
          const attributionPending = (attributionHandoff?.execution?.status ?? 'pending') === 'pending';
          const targetBusy = todoBusy || editingCard;
          const needsProject = !item.cardId && !item.handoffId;
          const noCards = needsProject && !workspace.cards.length;
          const canRequestAttribution = workspace.goalWorkflowToolsCapability === true && typeof adapter.createUnassignedTargetAttributionHandoff === 'function';
          const useCeoPlan = Boolean((!item.handoffId || item.ceoPlanApplied) && workspace.ceoGoalPlanningCapability === true
            && typeof adapter.getCeoGoalPlan === 'function');
          const prioritizeCeo = Boolean(!useCeoPlan && needsProject && !noCards
            && (attributionHandoffId ? attributionHandoff : canRequestAttribution));
          const emphasizeCeo = prioritizeCeo && !cardChangePending;
          const attributionCopy = (item.attributionQuestion || attributionHandoffId) ? <>
            {item.attributionQuestion && <small className="unassigned-attribution-question">归属判断待确认：{item.attributionQuestion}</small>}
            {attributionHandoffId && <small>CEO 归属判断 · {attributionHandoff
              ? needsProject && attributionPending ? '待你确认启动' : executionStatusText(attributionHandoff.execution?.status)
              : `任务编号 ${attributionHandoffId}`}</small>}
          </> : null;
          const attributionAction = attributionHandoffId
            ? attributionHandoff ? <button className={emphasizeCeo ? 'button button-primary' : 'button'} type="button" data-unassigned-target-next="attribution" disabled={targetBusy}
              onClick={(event) => viewOverviewHandoff(attributionHandoff, { preserveSameCardDraft: true, trigger: event.currentTarget,
                overviewTaskSource: 'desk', deskArchiveFile: deskTarget.archiveFile,
                deskReturnGoal: !deskTarget.archiveFile ? deskTarget : null })}>
              {needsProject ? attributionPending ? '请 CEO 判断项目归属' : '查看 CEO 归属进度' : '打开 CEO 归属任务'}</button>
              : <small>暂时无法读取 CEO 归属任务。可刷新工作台后再试。</small>
            : !item.cardId && workspace.goalWorkflowToolsCapability === true && <button className={emphasizeCeo ? 'button button-primary' : 'button'} type="button" aria-disabled={targetBusy || undefined}
              disabled={typeof adapter.createUnassignedTargetAttributionHandoff !== 'function'}
              onClick={(event) => { if (!targetBusy) createTaskForUnassignedTarget(item, event.currentTarget, 'attribution'); }}>请 CEO 判断项目归属</button>;
          const foldAttribution = (item.cardId || cardChangePending || item.handoffId) && Boolean(attributionAction || attributionCopy);
          const nextStep = item.handoffId ? (arrangeLinkedTask ? '打开任务安排分工。' : '打开任务查看进度。') : noCards ? '新建业务卡片后，就能为这项任务安排分工。'
            : targetCard && !targetAssigned ? '先为这张卡片设置负责人。'
              : targetAssigned ? '可以创建任务并安排分工。' : '选择这项任务所属的业务卡片。';
          const cardControls = <div className="unassigned-target-controls">
            {!item.cardId && !item.handoffId && typeof adapter.saveCard === 'function' && <button className={noCards ? 'button button-primary' : 'button'} type="button"
              data-unassigned-target-next={noCards ? 'new-card' : undefined} disabled={targetBusy} onClick={addCard}>新建业务卡片</button>}
            {!noCards && <HandoffCardSelect cards={workspace.cards} matches={unassignedCardMatches} value={selectedCardId}
              label={`关联业务卡片：${item.goal}`} placeholder={savedCardId ? '暂不关联业务卡片' : '选择业务卡片'} optionLabel={cardLabel} disabled={targetBusy} onChange={(value) => {
                const cardId = value || null;
                setUnassignedTargetCardDrafts((old) => {
                  const next = { ...old };
                  if (cardId === savedCardId) delete next[item.id];
                  else next[item.id] = { cardId, expectedCardId: old[item.id] ? old[item.id].expectedCardId : savedCardId };
                  return next;
                });
                setUnassignedTargetFeedback((old) => old?.targetId === item.id ? null : old);
              }} />}
            {cardChangePending && <button className="button button-primary" type="button" data-unassigned-target-next="confirm-card"
              aria-disabled={targetBusy || undefined} disabled={selectedCardUnavailable}
              onClick={(event) => { if (!targetBusy) saveUnassignedTargetCard(item, event.currentTarget); }}>{clearingCard ? '确认取消关联' : '确认业务卡片'}</button>}
            {cardDraft && <button className="button" type="button" disabled={targetBusy} onClick={(event) => {
              revealTaskControl(event.currentTarget.closest('li')?.querySelector('select'), null, 'nearest');
              setUnassignedTargetCardDrafts((old) => { const next = { ...old }; delete next[item.id]; return next; });
              setUnassignedTargetFeedback((old) => old?.targetId === item.id ? null : old);
            }}>{clearingCard ? '保留原关联' : '取消修改'}</button>}
            {!foldAttribution && !prioritizeCeo && attributionAction}
            {workspace.unassignedTargetHandoffCapability === true && (item.handoffId ? linkedHandoff ? <button className="button button-primary" type="button" data-unassigned-target-next="handoff" disabled={targetBusy}
              onClick={(event) => viewOverviewHandoff(linkedHandoff, { preserveSameCardDraft: true, trigger: event.currentTarget,
                overviewTaskSource: 'desk', deskArchiveFile: deskTarget.archiveFile,
                openTaskSection: arrangeLinkedTask ? 'workflow' : undefined })}>
              {arrangeLinkedTask ? '打开任务并安排分工' : '打开任务'}</button> : <span>暂时无法读取已创建的任务，刷新工作台后再试。</span>
              : targetCard && !targetAssigned && !cardChangePending && typeof adapter.saveCard === 'function' ? <button className="button button-primary" type="button" data-unassigned-target-next="handoff"
                disabled={targetBusy} onClick={() => openCardSettings(targetCard, { assignmentOnly: true })}>设置卡片负责人</button>
              : targetAssigned && !cardChangePending && <button className="button button-primary" type="button" data-unassigned-target-next="handoff" aria-disabled={targetBusy || undefined}
                onClick={(event) => { if (!targetBusy) createTaskForUnassignedTarget(item, event.currentTarget, 'handoff', createAndOpenPlan); }}>
                {createAndOpenPlan ? '创建交办并打开分工' : '创建交办'}</button>)}
          </div>;
          const cardSearch = workspace.cards.length > 1 && <HandoffCardSearch query={unassignedCardQuery}
            onQueryChange={setUnassignedCardQuery} matchCount={unassignedCardMatches.length} disabled={todoBusy} />;
          return <li key={item.id} id={`unassigned-target-${item.id}`}>
          <div className="unassigned-target-copy">
            <strong className="unassigned-target-goal" tabIndex={-1}>{item.goal}</strong>
            {item.cardId && <small className="unassigned-target-status">{cardChangePending ? '当前关联：' : ''}{targetCardLabel}{targetAssigned ? ` · 负责人 ${targetAgent.name}` : ''}</small>}
            {!useCeoPlan && !prioritizeCeo && !cardChangePending && !feedback?.message && <small>{nextStep}</small>}
            {!useCeoPlan && item.intent && <small>意图辅助提示：{item.intent.value} · {item.intent.source === 'owner' ? 'Owner选择' : '规则建议'}；不授予权限。</small>}
            {!useCeoPlan && workflow && <TeamWorkflowDetails workflow={workflow} onOpenStaffingProposal={targetCard?.projectName && (preview || workspace.companyRolesCapability === true)
              ? () => openTeamProposal(workflow, item.goal, { target: deskTarget }) : undefined} />}
            {!useCeoPlan && !foldAttribution && attributionCopy}
            {item.handoffId && <small>已创建交办：{linkedHandoff?.snapshot?.card?.title ?? linkedHandoff?.cardId ?? item.handoffId} · {linkedHandoff?.goal ?? '原有交办记录'}</small>}
          </div>
          {useCeoPlan ? <>
            <CeoGoalPlan key={item.id} adapter={adapter} target={item} agents={workspace.agents}
              busy={targetBusy} canRequest={workspace.nativeTextExecutionReadiness?.ready === true}
              openWorkspaceOnNeeded={pageVisible && deskTarget.openWorkspaceOnNeeded && typeof adapter.getGoalWorkflowContinuation === 'function'}
              onOpenProjectSource={cardId => {
                if (openOverviewView('projects')) { setOverviewProjectSearch(''); setOperatingFocus({ cardId }); }
              }}
              savedDraft={ceoPlanningDrafts[item.id]?.adapter === adapter ? ceoPlanningDrafts[item.id].draft : null}
              onDraftChange={draft => setCeoPlanningDrafts(old => ({ ...old, [item.id]: { adapter, draft } }))}
              onDecisionDeclined={() => {
                if (adapter !== currentSaveAdapter.current) return;
                writeEpochRef.current += 1;
                setWorkspace(old => ({ ...old, unassignedTargets: old.unassignedTargets.map(target =>
                  target.id === item.id ? { ...target, ceoDecisionDeclined: true } : target) }));
              }}
              onStaffingApproved={agent => {
                if (adapter !== currentSaveAdapter.current) return;
                setWorkspace(old => old.agents.some(member => member.id === agent.id) ? old : { ...old, agents: [...old.agents, agent] });
              }}
              onStaffing={({ projectName, missingRole, firstStep, plannedProject }) => {
                const ceoStaffing = projectName ? plannedProject : null;
                const workflow = projectName && teamWorkflowForGoal(item.goal, projectName, staffingRoster);
                if (!ceoStaffing && workflow?.staffing.some(role => !role.candidates.length && (!missingRole || role.roleLabel === missingRole))) {
                  openTeamProposal(workflow, item.goal, { target: deskTarget });
                  return;
                }
                if (!changeTab('agentSettings')) return;
                setWorkflowAgentReturn({ adapter, target: deskTarget });
                const manager = workspace.agents.find(agent => agent.id === DEFAULT_PROJECT_MANAGER_AGENT_ID && agent.status === 'enabled');
                startAgentManagementDraft(null, { name: (missingRole || '交付负责人').slice(0, 60), projectName: projectName || null,
                  managerId: manager?.id ?? null, description: firstStep.title, deliverables: firstStep.acceptance, ceoStaffing });
              }}
              onApplied={async (receipt, trigger, automatic) => {
                const fresh = canUseTaskScope ? null : await readWithDeadline(() => adapter.getWorkspace());
                if (automatic && (!trigger?.getClientRects().length || adapter !== currentSaveAdapter.current)) return;
                const opened = await viewOverviewHandoff({ id: receipt.firstTaskId ?? receipt.handoffId, cardId: receipt.cardId }, {
                  expectedCardId: receipt.cardId, overviewTaskSource: 'desk', trigger, deskReturnGoal: deskTarget, cards: fresh?.cards,
                  ...(automatic && { openTaskSection: 'workflow' }),
                });
                if (!opened) throw new Error('方案和派发已保存。工作台暂未打开待启动任务，可重新查看。');
                if (fresh) setWorkspace(workspaceWithDefaults(fresh));
                setCeoPlanningDrafts(old => {
                  const next = { ...old };
                  delete next[item.id];
                  return next;
                });
              }}>
              <details className="unassigned-manual-choice" open={cardDraft ? true : undefined}>
                <summary>{item.handoffId ? '查看交办记录' : '手动安排'}</summary>
                {cardSearch}{cardControls}
              </details>
            </CeoGoalPlan>
          </> : prioritizeCeo ? <>
            {!foldAttribution && <div className="unassigned-ceo-next">
              {attributionAction}{attributionPending && <p className="note">打开归属任务，核对本次授权后再启动。</p>}
            </div>}
            <details className="unassigned-manual-choice" open={cardDraft ? true : undefined}>
              <summary>我自己选项目</summary>
              {cardSearch}
              {cardControls}
            </details>
          </> : <>{cardSearch}{cardControls}</>}
          <p className="notice notice-error unassigned-target-feedback task-save-feedback" role="alert">{feedback?.error}</p>
          <p className="note unassigned-target-feedback task-save-feedback" role="status" aria-atomic="true">{feedback?.message ?? (cardChangePending ? pendingCardHint : '')}</p>
          {!useCeoPlan && foldAttribution && <details className="unassigned-attribution-disclosure">
            <summary>CEO 归属判断</summary>
            {attributionCopy && <div className="unassigned-target-copy">{attributionCopy}</div>}
            {attributionAction}
          </details>}
          </li>;
        })()}</ul></section> : workspace.unassignedTargets.length > 0 && <section className="unassigned-targets todo-unassigned-targets" aria-label="目标归属记录">
          {pendingTargetRows.length > 0 && <details open={savedTargetsOpen && !todoDetailActive} onToggle={event => {
            if (event.target === event.currentTarget && !todoDetailActive) setSavedTargetsOpen(event.currentTarget.open);
          }}>
            <summary><b>{pendingTargetRows.length === goalsToArrange ? '待安排' : '尚未派发'}</b> <small>{pendingTargetRows.length} 项</small></summary>
            <ul className="saved-goal-list">{pendingTargetRows.map(renderTaskGoalRow)}</ul>
          </details>}
          {arrangedTargetRows.length > 0 && <details>
            <summary>已安排的目标</summary>
            <ul className="saved-goal-list">{arrangedTargetRows.map(renderTaskGoalRow)}</ul>
          </details>}
          {declinedTargetRows.length > 0 && <details>
            <summary>已决定不执行的目标</summary>
            <ul className="saved-goal-list">{declinedTargetRows.map(renderTaskGoalRow)}</ul>
          </details>}
        </section>}
        composerOpen={composerOpen}
        composerHasDraft={composerHasDraft}
        composerTriggerRef={composerTriggerRef}
        primaryComposer={<>
        <div className="todo-handoff-fold todo-primary-composer" id="todo-primary-composer" hidden={!composerOpen || cardAssignmentOnly} ref={composerRef}>
          <div className="todo-composer-toolbar">
            <button className="button" type="button" disabled={todoBusy || editingCard} onClick={() => {
              setComposerOpen(false);
              requestAnimationFrame(() => composerTriggerRef.current?.focus());
            }}>收起交办表单</button>
          </div>
          <HandoffComposer cards={workspace.cards} starterCardIds={starterCardIds} agents={cardAgentRoster} selectedCardId={composerCardId} fixedCard={composerFixedCard} preview={preview} persistentPreview={adapter.persistentPreview === true} goalIntakeEnabled={canSaveUnassignedTarget} deliveryPlanningAvailable={deliveryPlanningAvailable} goal={goal} onGoalChange={setGoal} onIntentChange={setHandoffIntent} busy={todoBusy} canSubmit={!hasOtherDraft} onCardChange={changeComposerCard}
            directQuestionAgentId={directQuestionAgentId} onDirectQuestionAgentChange={setDirectQuestionAgentId}
            temporaryAgentId={temporaryAssignmentDraft.cardId === composerCardId ? temporaryAssignmentDraft.agentId : ''}
            temporaryReason={temporaryAssignmentDraft.cardId === composerCardId ? temporaryAssignmentDraft.reason : ''}
            queryReceipt={composerQuestion ? { goal: composerQuestion.goal,
              status: executionStatusText(composerQuestion.execution?.status ?? 'pending', composerQuestion),
              summary: completedResultForHandoff(composerQuestion)?.summary ?? null } : null}
            onTemporaryChange={(value) => changeTemporaryAssignment(composerCardId, value)} onSubmit={(reportError) => createHandoff(composerCardId, reportError)}
            saveRecovery={activeHandoffSave} onCheckSave={activeHandoffSave?.attempt.kind === 'target' || typeof adapter.getHandoffCreateReceipt === 'function' ? () => recoverHandoffSave('checking') : undefined}
            onRetrySave={(reportError) => recoverHandoffSave('retrying', reportError)}
            onDirectQuery={canSaveQuestion ? (reportError) => saveQuestion(composerCardId, reportError) : undefined}
            onDirectQuestion={canSaveQuestion && !composerCardId ? (reportError) => saveQuestion(null, reportError) : undefined}
            onSaveUnassigned={saveUnassignedTarget} onCreateCard={addCard} onOpenCard={(card) => openCardSettings(card, { assignmentOnly: true })} onCancelDraft={cancelHandoffDraft} />
        </div>
        </>}
        previewArchiveSummary={workspace.previewArchiveSummary} previewArchiveSummaryCapability={workspace.previewArchiveSummaryCapability}
        onRunArchiveSummary={adapter.persistentPreview === true ? runArchiveSummarySample : undefined} onRefreshArchiveSummary={adapter.persistentPreview === true ? refreshArchiveSummarySample : undefined}
        modelTrialDisclosure={useScopedModelTrial ? { ...modelTrialRead, loaded: modelTrialWorkspace !== null, onToggle: toggleModelTrial,
          onRetry: () => setModelTrialReadAttempt((attempt) => attempt + 1) } : undefined}
        modelTrialProps={{ preview, records: modelTrialWorkspace?.modelTrialPreparations ?? [], transportDiagnostics: modelTrialWorkspace?.modelTrialTransportDiagnostics ?? [], draft: modelTrialDraft, onDraftChange: setModelTrialDraft, busy: modelTrialBusy, onPrepare: prepareModelTrial, modelTrialRunAvailable: modelTrialWorkspace?.modelTrialRunAvailable === true, modelTrialReconcileAvailable: modelTrialWorkspace?.modelTrialReconcileAvailable === true, attempts: modelTrialWorkspace?.modelTrialAttempts ?? [], uncertainPreparationIds: uncertainModelTrialIds, onRunPrepared: runPreparedModelTrial, onRecheck: recheckModelTrial, onReconcile: reconcileModelTrialAttempt }}
        longTermContractProps={{ draft: modelTrialWorkspace?.longTermServiceContractDraft ?? null, concurrencyAvailable: modelTrialWorkspace?.longTermServiceContractDraftConcurrencyAvailable === true, busy: modelTrialBusy, onSave: saveLongTermModelContractDraft, preparations: modelTrialWorkspace?.modelTrialPreparations ?? [], attempts: modelTrialWorkspace?.modelTrialAttempts ?? [], confirmations: modelTrialWorkspace?.modelTrialConditionConfirmations ?? [], onConfirmPreparation: confirmModelTrialConditions, onRevokeConfirmation: revokeModelTrialConditionConfirmation }}>
        {workspace.referenceSuggestionsCapability === true && <ReferenceSuggestionsPanel adapter={adapter} cards={workspace.cards}
          archiveBindingId={workspace.archiveBindingId} busy={todoBusy} onOpenArchive={openArchiveSource} formatDate={formatDate} />}
        {!preview && <details className="todo-handoff-fold">
          <summary>公开资料搜索</summary>
          <p className="note">当前仅支持搜索样例主题。保存授权后，点击搜索才会发送请求。</p>
          <TopicExplorationPanel connectorOnly candidates={workspace.topicCandidates ?? []} cards={workspace.cards} handoffs={todoHandoffs}
            draft={publicTopicSearchDraft} onDraftChange={setPublicTopicSearchDraft} busy={todoBusy} onExplore={exploreTopic}
            onAdoptCandidate={adoptTopicCandidate} onViewHandoff={viewOverviewHandoff} authorizationAdapter={adapter}
            publicTopicSearchAvailable={workspace.publicTopicSearchAvailable === true} />
        </details>}
        {workspace.projectPilotCapability && adapter.persistentPreview === true && <section className="todo-handoff-fold" aria-label="合成项目管理试点">
          <h3>合成项目管理试点</h3>
          <p className="note">展开“新建交办”，选择「{`${ACTIVE_PROJECT_NAME}合成试点`}」卡片和「项目管理 Agent」并保存交办，再生成合成结果。只读取交办快照，不连接真实项目或 DSH 会话。</p>
          {workspace.handoffs.filter((item) => item.cardId === workspace.projectPilotCapability.cardId && item.agentId === workspace.projectPilotCapability.agentId).map((item) => <div className="button-row" key={item.id}>
            <span>{item.goal} · {item.execution?.status === 'completed' ? '合成结果已保存' : item.execution?.status === 'pending' ? '交办已保存' : '当前状态不支持生成'}</span>
            {item.execution?.status === 'pending' && <button className="button button-primary" type="button" disabled={todoBusy} onClick={() => runProjectPilotResult(item.id)}>生成合成试点结果</button>}
            {item.execution?.status === 'completed' && <button className="button" type="button" disabled={todoBusy} onClick={() => viewHandoff(item)}>查看结果</button>}
          </div>)}
        </section>}
        {workspace.douyinObservationCapability === true && (preview ? adapter.persistentPreview === true : true) && <details className="todo-handoff-fold douyin-observation-fold"><summary>抖音数据观察</summary><DouyinObservationPanel adapter={adapter} cards={workspace.cards} refreshToken={douyinRefreshNonce}
          onViewLinkedHandoff={viewDouyinHandoff} onCreateHandoffDraft={useDouyinProjectDraft} /></details>}

      </TodoPage>}
      {!needsFullWorkspace && (showTaskDetail || editingCard) && showCardDetail && <aside className="detail-panel wb-ui-surface" data-awaiting-review={todoTaskHeading && awaitingOwnerReview || undefined} ref={detailRef}
        aria-label={standaloneQuestion ? '问答详情' : '业务卡片详情'} onFocusCapture={activeTab === 'todo' && !editingCard ? keepTaskKeyboardFocusVisible : undefined}>
        <div className={`detail-head ${activeTab === 'todo' && !editingCard ? 'todo-sticky-detail-head' : ''}`}><div><p className="eyebrow">{todoTaskHeading ? `任务详情 · ${selectedCard ? draft.title || '业务卡片' : '普通问题'}` : selectedCard ? `业务卡片详情${starterCardIds.has(selectedCard.id) ? ' · 预置卡片' : ''}` : '新建业务卡片'}</p><h2 ref={cardDetailHeadingRef} tabIndex={editingCard ? undefined : -1} className={todoTaskHeading ? 'todo-task-heading' : undefined}>{todoTaskHeading || (cardAssignmentOnly ? '设置卡片负责人' : draft.title || '新卡片')}</h2></div>{!editingCard && <div className="task-detail-navigation">
          {todoTaskHeading && returnLink && <button className="button" disabled={busy} type="button"
            aria-label={`返回上一个任务：${taskGoalPreview(taskGoalText(returnLink.task, attributionGoals))}`}
            onClick={(event) => viewOverviewHandoff(returnLink.task, { preserveSameCardDraft: true, returningFromLink: returnLink, trigger: event.currentTarget })}>返回上一个任务</button>}
          {todoTaskHeading && selectedTask && <TaskNumberControl key={`number:${selectedTask.id}`} id={selectedTask.id} />}
          {todoTaskHeading && selectedTask && !selectedWorkflowChild && taskArchiveEnabled && !archivedHandoff &&
            <TaskArchiveActions key={`archive:${selectedTask.id}`} task={{ kind: 'handoff', id: selectedTask.id }}
              busy={todoBusy || hasUnsavedDraft} onChange={changeTaskLifecycle} />}
          <button className="button" disabled={busy} onClick={closeDetails} type="button">
            {canReturnToCardHistory ? (cardHistoryReturnCard ? '返回卡片运行历史' : cardHistoryFallbackLabel)
              : selectedTask?.githubUpgradeStatus && overviewTaskOrigin?.section === 'project' ? '返回项目总览'
              : overviewTaskOrigin ? overviewTaskReturnLabel : acceptanceQueue ? '返回验收' : todoTaskHeading ? '返回待办' : '关闭详情'}
          </button>
        </div>}</div>
        {taskReadFromDetail && taskReadNotice}
        {todoTaskHeading && selectedTask?.snapshot?.archiveRecovery && <section aria-label="档案恢复断点" className="task-first-actions">
          <strong>从协作档案恢复</strong>
          <p>上次阶段 {selectedTask.snapshot.archiveRecovery.checkpoint.stage} · 下一步 {selectedTask.snapshot.archiveRecovery.checkpoint.nextStep}</p>
          {selectedTask.snapshot.archiveRecovery.checkpoint.progress && <p>{selectedTask.snapshot.archiveRecovery.checkpoint.progress}</p>}
          {selectedTask.snapshot.archiveRecovery.checkpoint.blockers?.length > 0 && <details><summary>上次阻塞项</summary>
            <ul>{selectedTask.snapshot.archiveRecovery.checkpoint.blockers.map((item, index) => <li key={index}>{item}</li>)}</ul>
          </details>}
          {selectedTask.snapshot.archiveRecovery.checkpoint.verifiedReferences?.length > 0 && <details><summary>恢复时核对的成果引用</summary>
            <ul>{selectedTask.snapshot.archiveRecovery.checkpoint.verifiedReferences.map(({ path }) => <li key={path}>{path}</li>)}</ul>
          </details>}
          <small>{isVideoTask(selectedTask) ? '请在视频剪辑中重新选择本机素材和输出目录，再手动生成成片。'
            : '从已核对的断点做文字续作。选择模型并重新授权后，可手动开始新的会话。'}</small>
          {!isVideoTask(selectedTask) && selectedTask.execution?.status === 'pending' && <button type="button" className="button" disabled={todoBusy || hasUnsavedDraft} onClick={() => {
            const agent = workspace.agents.find(item => item.id === selectedTask.agentId && item.status === 'enabled');
            if (!agent) { setError('当前负责人不可用，请先核对项目配置。'); return; }
            if (changeTab('agentSettings')) {
              setWorkflowAgentReturn({ adapter, task: selectedTask });
              startAgentManagementDraft(agent);
            }
          }}>设置当前续作模型</button>}
        </section>}
        {todoTaskHeading && selectedTask && <TaskAttentionHistory adapter={adapter} handoffId={selectedTask.id} formatDate={formatDate} />}
        {todoTaskHeading && selectedTask?.snapshot?.card?.projectName && selectedTask.snapshot.purpose !== 'query'
          && typeof adapter.videoEditing?.getTaskState === 'function' && isVideoTask(selectedTask) &&
          <details className="task-first-actions"><summary>视频剪辑与 MP4 成片</summary>
            <VideoEditingTaskPanel key={`video-editing-${selectedTask.id}`} adapter={adapter.videoEditing} handoffId={selectedTask.id}
              projectName={selectedTask.snapshot.card.projectName} agents={workspace.agents} />
          </details>}
        {todoTaskHeading && selectedTask?.githubUpgradeStatus && typeof adapter.getGitHubUpgradeChecklist === 'function' &&
          <GitHubUpgradeChecklist key={`github-upgrade-${selectedTask.id}`} adapter={adapter} handoff={selectedTask} formatDate={formatDate} onDecision={updateGitHubUpgradeStatus} />}
        {todoTaskHeading && selectedTask && !selectedTask.githubUpgradeStatus && <section className="task-first-actions" aria-label="当前任务进展">
          {selectedTaskStartUnconfirmed ? nativeStartCheck(selectedTask) : <>
            <p role="status"><b>{selectedLaunchStage?.label ?? (checkAuthorization && !selectedQuestion && !activeWorkflowShortcut && !arrangeSelectedAssignment
              ? '待执行授权' : selectedTaskActivity?.label ?? selectedTaskStatus)}</b>
              {selectedTaskHandler && <> · 下一步由 {selectedTaskHandler === 'Host' ? '系统' : selectedTaskHandler} 处理</>}
            </p>
            {selectedTaskPaused ? <p>{taskQueuePauseReason(selectedTask.execution)}</p>
              : selectedTaskActivity?.reason && <p>{selectedTaskActivity.reason}</p>}
            {parallelWorkflowActivity?.label && <p role="status"><b>{parallelWorkflowActivity.label}</b>
              {parallelWorkflowActivity.reason && <> · {parallelWorkflowActivity.reason}</>}
            </p>}
            {selectedTaskFailure?.lastConfirmed && <p>最后确认 · {selectedTaskFailure.lastConfirmed}</p>}
            {selectedTaskFailure && <p>{selectedTaskFailure.recoveryCondition}</p>}
            {selectedTaskReviewSummary && <p>验收 · {selectedTaskReviewSummary}</p>}
            {selectedTask.snapshot?.agent?.name && <p>{selectedQuestion ? '回答人' : selectedTask.snapshot.temporaryAssignment ? '本次临时执行者'
              : selectedWorkflow.activeStep || pendingWorkflowDeliveries.length || hasWorkflowReceipt ? '协调 Agent' : '负责 Agent'}
              {' · '}{selectedTask.snapshot.agent.name}{!selectedQuestion && selectedTask.snapshot.agent.projectName ? ` · ${selectedTask.snapshot.agent.projectName}` : ''}
            </p>}
            {!selectedTaskFailure && !selectedTaskPaused && (!selectedTaskInterrupted || confirmOriginalSession) && selectedTaskNext
              && !(checkAuthorization && selectedTaskNext === '查看启动条件和授权') && <p>{selectedTaskNext}</p>}
            {selectedTaskPaused && <p>{cancelPausedTask ? '当前可查看暂停记录，或取消未启动任务。' : '当前只能查看暂停记录。'}</p>}
            {selectedTaskPaused && <button className="button" type="button" onClick={(event) => focusTaskShortcut('recovery', event.currentTarget)}>查看暂停记录</button>}
            {cancelPausedTask && queueCancelControls(selectedTask)}
            {selectedTaskFailure && canOpenTaskContinuation(selectedTask) && <button className="button button-primary" type="button"
              onClick={() => checkTaskContinuation()}>检查原任务续作条件</button>}
            {(selectedTaskInterrupted || selectedSessionReadback) && (confirmOriginalSession
              ? <>
                {(selectedSessionProgress || selectedSessionReadback) && <p role="status">{selectedSessionProgress ?? selectedSessionReadback.message}</p>}
                <button className="button" type="button" aria-disabled={busy} onClick={busy ? undefined : () => refreshHandoff(selectedTask)}>
                  {selectedSessionReadback?.action ?? '核对原会话状态'}
                </button>
              </>
              : <>
                <p>{originalSessionKnown ? '当前环境无法核对原会话。' : '原会话或请求记录不完整，无法核对结果。'}</p>
                <button className="button" type="button" onClick={(event) => focusTaskShortcut('recovery', event.currentTarget)}>查看恢复记录</button>
              </>)}
            {selectedTaskPhase === 'failed' && <button className="button" type="button" onClick={(event) => focusTaskShortcut('failure', event.currentTarget)}>查看故障记录</button>}
            {(checkAuthorization || selectedLaunchStage?.needsAuthorizationRead) && <button className="button" type="button" onClick={(event) => focusTaskShortcut('authorization', event.currentTarget)}>{selectedQuestion ? '查看问答授权' : selectedAttribution ? '查看归属授权' : activeWorkflowShortcut ? '查看协调任务授权' : '查看执行授权'}</button>}
            {checkSession && <button ref={taskSessionShortcutRef} className="button" type="button" onClick={(event) => focusTaskShortcut('session', event.currentTarget)}>核对会话与权限</button>}
            {selectedTaskResult && !selectedQueryConversation && !selectedWorkflow?.activity && <button className="button" type="button" onClick={(event) => focusTaskShortcut('deliverables', event.currentTarget)}>{selectedWorkflow.activeStep ? '查看协调结果' : '查看成果'}</button>}
            {selectedTaskReviewAction && <button ref={reviewShortcutRef} className="button" type="button"
              onClick={() => focusTaskSection('review')}>{selectedTaskReviewAction}</button>}
            {hasWorkflowReceipt && <button className="button button-primary" type="button"
              onClick={() => focusSelectedWorkflow({ latestReceipt: true })}>查看交付回执</button>}
            {selectedTaskWorkflowAvailable && (!selectedAttribution || pendingWorkflowDeliveries.length > 0 || activeWorkflowShortcut) && <button className={pendingWorkflowDeliveries.length || canSetDeliveryPlan || activeWorkflowShortcut ? 'button button-primary' : 'button'} type="button"
              onClick={() => focusSelectedWorkflow(pendingWorkflowDeliveries.length > 1 ? { choosePending: true } : pendingWorkflowDeliveries[0])}>
              {pendingWorkflowDeliveries.length ? '查看成果并验收' : activeWorkflowShortcut?.label
              ?? (arrangeSelectedAssignment ? '安排分工' : canSetDeliveryPlan ? '查看分工计划' : '查看任务进度与成果')}</button>}
          </>}
          {renderTaskSession(selectedTask)}
          {activeSessionTasks.map(({ task, label, agentRole }) => renderTaskSession(task, label, agentRole))}
        </section>}
        {todoTaskHeading && selectedTask && !selectedTask.githubUpgradeStatus && (selectedCeoTarget && typeof adapter.getCeoGoalPlan === 'function'
          ? <CeoTaskTokenUsage key={selectedTask.id} adapter={adapter} targetId={selectedCeoTarget.id} handoffId={selectedTask.id} />
          : <TaskTokenUsage handoff={selectedTask} hideEmpty={Boolean(selectedTaskFailure)} onOpen={event => focusTaskShortcut('telemetry', event.currentTarget)} />)}
        {selectedQueryConversation}
        {(showEvidenceShortcut || otherHistoryCount > 0) && <nav className="task-history-shortcut" aria-label="任务详情快捷入口">
          {showEvidenceShortcut && <button className="button" type="button"
            onClick={(event) => focusTaskShortcut('evidence', event.currentTarget)}>
            {selectedTaskFailure || selectedAttribution || selectedWorkflow?.activity || selectedWorkflow?.activeStep ? '任务资料与记录' : '成果与验收'}</button>}
          {otherHistoryCount > 0 && <button className="button" type="button" aria-expanded={taskHistoryExpanded} onClick={(event) => {
            taskSectionOrigins.current.history = event.currentTarget;
            setTaskHistoryExpanded(true);
            requestAnimationFrame(() => revealTaskControl(taskHistoryToggleRef.current, detailRef.current, 'start'));
          }}>
            查看{historyLabel}（{otherHistoryCount} 条）
          </button>}
        </nav>}
        {todoTaskHeading && todoTaskHeading !== todoTaskGoal && <FullTaskGoal key={selectedHandoffId} goal={todoTaskGoal} />}
        {selectedCard && !editingCard && <CardContext className="task-card-context">
          {todoTaskHeading && <summary>业务卡片上下文：{selectedCard.title} · 负责人与资料</summary>}
          <div className="detail-actions"><button className="button button-primary" type="button" disabled={busy} onClick={() => startCardHandoff(selectedCard)}>{selectedCardAssignee.state === 'assigned' ? '交办此卡片' : '选择负责人并交办'}</button><button className="button" type="button" disabled={busy || cardReferenceDirty} onClick={() => openCardSettings(selectedCard)}>编辑卡片资料</button>
            {activeTab === 'overview' && cardArchiveAvailable && <CardArchiveControl key={`archive:${selectedCard.id}`} card={selectedCard}
              locked={busy || hasUnsavedDraft} onArchive={(card, onError, check) => changeCardArchive(card, true, onError, check)} />}
            {typeof adapter.deleteCard === 'function' && <CardDeleteControl key={selectedCard.id} title={selectedCard.title} busy={busy} draftPending={hasUnsavedDraft} onDelete={() => deleteCard(selectedCard)} />}</div>
          {selectedCard.groupName && <p className="muted">分组：{selectedCard.groupName}</p>}
          <div className="detail-facts"><p><small>归属项目</small><b>{selectedCard.projectName || '未归属项目'}</b></p><p><small>负责 Agent</small><b>{selectedCardAssignee.label}</b></p></div>
          {projectStatusSource && <button className="text-link" type="button" data-archive-project-status disabled={busy}
            onClick={() => openArchiveSource(projectStatusSource.relativePath, null, archiveBindingId, {
              sourceKind: 'matched-source', cardReturnSelector: '[data-archive-project-status]',
            })}>查看项目当前状态</button>}
          {(activeTab === 'overview' || activeTab === 'agentSettings') && <CardRunHistory key={selectedCard.id} cardId={selectedCard.id} handoffs={overviewHandoffs} displayGoals={attributionGoals}
            describeExecution={overviewExecutionStatus} busy={busy}
            unreadableHandoffs={workspace.unreadableHandoffs} onRefresh={refreshWorkbench} refreshBlocked={refreshBlocked}
            readFeedback={taskReadFromCardHistory && taskOpenFeedback.summary.cardId === selectedCard.id
              ? { taskId: taskOpenFeedback.summary.id, content: taskReadNotice } : undefined}
            restoreView={cardHistoryOrigin?.restoring && cardHistoryOrigin.cardId === selectedCard.id ? cardHistoryOrigin.view : undefined}
            onRestore={() => setCardHistoryOrigin(null)}
            onOpen={(handoff, trigger, cardHistoryView) => viewOverviewHandoff(handoff, { trigger, cardHistoryView, preserveSameCardDraft: activeTab === 'overview' })} />}
          {displayCardDescription(selectedCard)?.trim() && <details className="card-detail-fold card-description"><summary>资料说明</summary><p className="detail-description">{displayCardDescription(selectedCard)}</p></details>}
          {canReadArchiveSources && <details className="card-detail-fold card-archive-sources" aria-label="档案来源">
            <summary>档案来源 <span className="muted">{archiveSourceStatus === 'unbound' ? '未绑定'
              : archiveSourceStatus === 'checking' ? '检查档案位置中' : archiveSourceStatus === 'loading' ? '读取中'
                : archiveSourceStatus === 'loaded' ? `${archiveSources.length} 项`
                  : archiveSourceStatus === 'timeout' || archiveSourceStatus === 'bindingTimeout' ? '读取超时' : '读取失败'}</span></summary>
            {archiveSourceStatus === 'unbound' && <div className="button-row"><p>未绑定协作档案。</p><button className="button" type="button" disabled={busy} onClick={openAgentArchiveSettings}>查看协作档案设置</button></div>}
            {archiveSourceStatus === 'checking' && <p className="empty" role="status">正在检查协作档案位置…</p>}
            {(archiveSourceStatus === 'bindingFailed' || archiveSourceStatus === 'bindingTimeout') && <>
              <p className="empty" role="alert">{archiveSourceStatus === 'bindingTimeout' ? '检查协作档案位置超时。' : '无法检查协作档案位置。'}请到协作档案设置重新读取。</p>
              <button className="button" type="button" disabled={busy} onClick={openAgentArchiveSettings}>查看协作档案设置</button>
            </>}
            {archiveSourceStatus === 'loading' && <p className="empty" role="status">正在读取档案来源…</p>}
            {(archiveSourceStatus === 'failed' || archiveSourceStatus === 'timeout') && <>
              <p className="empty" role="alert">{archiveSourceStatus === 'timeout' ? '读取档案来源超时。' : '读取档案来源失败。'}可重试，或到协作档案设置核对目录。</p>
              <div className="button-row"><button className="button" type="button" disabled={busy} onClick={(event) => {
                event.currentTarget.closest('details')?.querySelector('summary')?.focus();
                setArchiveSourcesRefreshNonce((count) => count + 1);
              }}>重新读取档案来源</button><button className="button" type="button" disabled={busy} onClick={openAgentArchiveSettings}>查看协作档案设置</button></div>
            </>}
            {archiveSourceStatus === 'loaded' && (archiveSources.length ? <ul>{archiveSources.map((source) => <li key={source.relativePath}><span><b>{source.label || source.relativePath}</b><small>{source.relativePath}</small></span><button className="button" type="button" disabled={busy}
              onClick={() => openArchiveSource(source.relativePath, null, archiveBindingId, {
                sourceKind: 'matched-source', cardReturnSelector: '.card-archive-sources > summary',
              })}>查看原档案</button></li>)}</ul>
              : <p className="empty">此业务卡片暂无档案来源。</p>)}
          </details>}
          {(preview || workspace.archiveWorkspaceCapability === true) && workspace.archiveBindingId && typeof adapter.listCardArchiveLinks === 'function' && <CardReferencesPanel key={`${selectedCard.id}:${workspace.archiveBindingId}`} adapter={adapter} cardId={selectedCard.id} busy={busy} archiveBindingId={workspace.archiveBindingId} refreshRevision={archivePassageRevision} onAction={run}
            onOpenArchive={(relativePath, passage, bindingId) => openArchiveSource(relativePath, passage, bindingId, {
              sourceKind: passage ? null : 'linked-file', cardReturnSelector: '.card-references > summary',
            })} onDraftDirtyChange={setCardReferenceDirty} />}
          {canReadCardLinks && <details className="card-detail-fold card-links" aria-label="关联业务卡片">
            <summary>关联卡片 <span className="muted">{cardLinksStatus === 'loading' ? '读取中'
              : cardLinksStatus === 'loaded' ? `${cardLinks.length} 条` : '读取失败'}</span></summary>
            {cardLinksStatus === 'loading' && <p className="empty" role="status">正在读取关联卡片…</p>}
            {(cardLinksStatus === 'failed' || cardLinksStatus === 'timeout') && <>
              <p className="empty" role="alert">{cardLinksStatus === 'timeout' ? '读取关联卡片超时。' : '读取关联卡片失败。'}可重新读取。</p>
              <button className="button" type="button" disabled={busy} onClick={(event) => {
                event.currentTarget.closest('details')?.querySelector('summary')?.focus();
                setCardLinksReadRetry((count) => count + 1);
              }}>重新读取关联卡片</button>
            </>}
            {cardLinksStatus === 'loaded' && (cardLinks.length ? <ul>{cardLinks.map((link) => {
              const cardId = link.cardId === selectedCard.id ? link.relatedCardId : link.cardId;
              const card = workspace.cards.find((item) => item.id === cardId);
              const label = card ? cardLabel(card) : '卡片已不存在';
              return <li key={`${link.cardId}:${link.relatedCardId}`}><button className="text-link" disabled={busy} type="button" onClick={() => card && selectCard(card)}>{label}</button><button className="button" disabled={busy} type="button" aria-label={`移除关联：${card ? label : cardId}`} onClick={() => removeCardLink(link)}>移除</button></li>;
            })}</ul> : <p className="empty">暂无关联卡片。</p>)}
            {cardLinksStatus === 'loaded' && <div className="card-link-add"><select aria-label="选择关联卡片" disabled={busy || workspace.cards.length < 2} value={relatedCardId} onChange={(event) => setRelatedCardId(event.target.value)}><option value="">选择一张卡片</option>{workspace.cards.filter((card) => card.id !== selectedCard.id && !cardLinks.some((link) => link.cardId === card.id && link.relatedCardId === selectedCard.id || link.relatedCardId === card.id && link.cardId === selectedCard.id)).map((card) => <option key={card.id} value={card.id}>{cardLabel(card)}</option>)}</select><button className="button" disabled={busy || !relatedCardId} type="button" onClick={addCardLink}>添加关联</button></div>}
          </details>}
          <div className="section-title detail-section-title"><div><p className="eyebrow">现有记录</p><h3>关键指标</h3></div><span className="muted">{selectedCard.metrics.length} 项</span></div>
          <div className="metric-list">{selectedCard.metrics.slice(0, 2).map(renderCardMetric)}{selectedCard.metrics.length === 0 && <p className="empty">这张卡片还没有指标记录。</p>}</div>
          {selectedCard.metrics.length > 2 && <details className="card-detail-fold card-more-metrics"><summary>更多指标 <span className="muted">{selectedCard.metrics.length - 2} 项</span></summary><div className="metric-list">{selectedCard.metrics.slice(2).map(renderCardMetric)}</div></details>}
        </CardContext>}

        {editingCard && <section className="editor" aria-label="卡片编辑">
        {cardAssignmentOnly ? <>
          <p className="note">为「{draft.title}」设置默认负责人。保存后返回交办，已填目标会保留。</p>
          {!selectedCard && <p role="alert">原卡片已不可用。请返回交办并重新选择卡片。</p>}
          {selectedCard && draft.projectName && availableAgents.some((agent) => agent.projectName === draft.projectName && agent.id !== selectedCard.responsibleAgentId) && <p className="note">如只需临时改派这一次，可取消编辑后在交办表单选择。</p>}
          {selectedCard && availableAgents.length > 0 && <label>负责 Agent<select data-card-editor-focus disabled={recordEditingLocked} value={availableAgents.some((agent) => agent.id === draft.responsibleAgentId) ? draft.responsibleAgentId : ''} onChange={(event) => setDraft({ ...draft, responsibleAgentId: event.target.value || null })}><option value="">选择已启用的负责人</option>{availableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}{agent.projectName == null ? ' · 全局' : ''}</option>)}</select></label>}
          {selectedCard && (!availableAgents.length || agentDraftDirty) && <section aria-label="新增负责人">
            {typeof adapter.createAgent === 'function' ? <>
              <p className="note">可为{draft.projectName ? `「${draft.projectName}」` : '工作台'}新增一位 Agent，再确认卡片负责人。</p>
              {renderAgentCreateForm('新增 Agent 并选为负责人')}
            </> : <p className="note">目前没有可用负责人。请先在 Agent 设置中配置成员。</p>}
          </section>}
          {agentSaveNotices}
          <div className="card-edit-actions">{selectedCard && availableAgents.length > 0 && <button className="button button-primary" disabled={recordEditingLocked || agentDraftDirty || !availableAgents.some((agent) => agent.id === draft.responsibleAgentId)} onClick={saveCard} type="button">保存负责人并返回交办</button>}<button className="button" disabled={busy} onClick={() => cardDirty || activeRecordSave || agentDraftDirty ? setCardCancelConfirm(true) : discardEdits()} type="button">取消编辑</button></div>
          {recordSaveFeedback(cardSave)}
          {cardDiscardPrompt}
        </> : <>

          {creatingComposerCard && <p className="note">完成卡片编辑后会回到交办表单，新卡片会自动选中，已填的目标会保留。</p>}
        <div className="form-grid">
          <label className="card-title-field">卡片标题<input data-card-editor-focus disabled={recordEditingLocked} maxLength={120} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder="例如：整理下一版发布说明" /></label>
          <label>归属项目<input disabled={recordEditingLocked} maxLength={120} value={draft.projectName || ''} onChange={(event) => setDraft({ ...draft, projectName: event.target.value })} placeholder="可留空" /></label>
          <label>负责 Agent<select data-card-editor-owner disabled={recordEditingLocked} value={draft.responsibleAgentId || ''}
            aria-invalid={draftOwnerUnavailable || undefined} aria-describedby={draftOwnerUnavailable ? cardOwnerIssueId : undefined}
            onChange={(event) => setDraft({ ...draft, responsibleAgentId: event.target.value || null })}>
            <option value="">暂不指定</option>
            {draftOwnerUnavailable && <option value={draft.responsibleAgentId} disabled>{cardAgentRoster.find((agent) => agent.id === draft.responsibleAgentId)?.name ?? '原负责人'}（不可用）</option>}
            {availableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}{agent.projectName === null ? ' · 全局' : ''}</option>)}
          </select>{draftOwnerUnavailable
            ? <small id={cardOwnerIssueId} role="status">原选负责人在当前项目不可用。请选择其他负责人，或选「暂不指定」。</small>
            : <small>{guidedCardSetup && !availableAgents.length ? '暂无可选负责人，也可先保存卡片，稍后设置。' : '可选择已启用的本项目 Agent 或全局 Agent。'}</small>}</label>
          {creatingHandoffCard && !selectedCard && (!availableAgents.length || guidedCardSetup && !draft.responsibleAgentId)
            && typeof adapter.createAgent === 'function' && <div className="wide-field">
            {!guidedCardSetup && <p className="note">当前没有可选负责人。可在这张卡片内新增 Agent，交办目标会保留。</p>}
            <button className={guidedCardSetup ? 'text-link' : 'button'} type="button" disabled={recordEditingLocked} aria-expanded={guidedCardSetup ? undefined : agentOpen} onClick={() => {
              const field = detailRef.current?.querySelector('.agent-form input');
              const settings = field?.closest('.guided-card-settings');
              if (settings) settings.open = true;
              if (agentOpen) revealTaskControl(field, detailRef.current, 'nearest');
              else { cardFocusTarget.current = 'newAgent'; setAgentOpen(true); }
            }}>{guidedCardSetup ? '新增负责人' : '在此新增负责人'}</button>
          </div>}
          {!guidedCardSetup && <details className="editor-fold wide-field card-extra-fields"><summary>更多资料（分组与说明）</summary>{cardExtraFields}</details>}
        </div>
        <div className="card-edit-actions">
          {cardNeedsSave
            ? <button className="button button-primary" disabled={recordEditingLocked || !draft.title.trim() || draftOwnerUnavailable} onClick={saveCard} type="button">{linkNewCardToTarget ? '保存并用于当前交办' : creatingComposerCard && !cardHasRelatedDraft ? '保存卡片并继续交办' : '保存卡片'}</button>
            : <button className="button button-primary" disabled={recordEditingLocked || cardHasRelatedDraft} onClick={() => finishCardEditing(selectedCard)} type="button">{creatingComposerCard ? '继续交办' : '完成编辑'}</button>}
          <button className="button" disabled={busy} onClick={() => cardDirty || cardHasRelatedDraft || activeRecordSave ? setCardCancelConfirm(true) : discardEdits()} type="button">取消编辑</button>
        </div>
        {cardHasRelatedDraft && <p className="note">{metricDirty && cardAgentDraftDirty ? '指标和 Agent 草稿' : metricDirty ? '指标草稿' : 'Agent 草稿'}待处理。{cardNeedsSave ? '保存卡片后可继续处理。' : '请保存或取消这些草稿，再完成编辑。'}</p>}
        {recordSaveFeedback(cardSave)}
          {cardDiscardPrompt}

        <CardSettings {...(guidedCardSetup ? { className: 'editor-fold guided-card-settings' } : {})}>
        {guidedCardSetup && <>
          <summary>更多设置 <span>分组、指标与 Agent</span></summary>
          <div className="card-extra-fields">{cardExtraFields}</div>
        </>}
        <details className="editor-fold" open={metricOpen} onToggle={(event) => setMetricOpen(event.currentTarget.open)}>
        <summary>指标编辑与记录 <span>{selectedCard?.metrics.length ?? 0} 项{metricDirty && ' · 草稿待保存'}</span></summary>
        <div className="section-title metric-title"><div><p className="eyebrow">手动记录</p><h3>指标</h3></div><span className="muted">没有观测值 = 暂无数据，不按 0 处理</span></div>
      <div className="metric-list">{(selectedCard?.metrics ?? []).map((metric) => <button key={metric.id} disabled={recordEditingLocked} className="metric-row" onClick={() => editMetric(metric)} type="button"><span><b>{metric.name}</b><small>{metric.period || '未标统计期间'} · {metric.source === 'agent' ? 'Agent 回写' : '手动记录'} · {metric.sourceLabel || '来源未说明'}</small></span><strong>{metric.value == null ? '暂无数据' : `${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`}</strong><small>记录更新 {formatDate(metric.updatedAt)}</small></button>)}{selectedCard?.metrics.length === 0 && <p className="empty">这张卡片还没有指标记录。</p>}</div>
        <div className="metric-form">
          <label>指标名称<input disabled={recordEditingLocked} maxLength={120} value={metricDraft.name} onChange={(event) => setMetricDraft({ ...metricDraft, name: event.target.value })} placeholder="例如：今日增加播放量" /></label>
          <label>观测值<input disabled={recordEditingLocked} inputMode="decimal" value={metricDraft.value} onChange={(event) => setMetricDraft({ ...metricDraft, value: event.target.value })} placeholder="留空表示暂无数据" /></label>
          <label>单位<input disabled={recordEditingLocked} maxLength={40} value={metricDraft.unit} onChange={(event) => setMetricDraft({ ...metricDraft, unit: event.target.value })} placeholder="次、个、元" /></label>
          <label>统计日期 / 期间<input disabled={recordEditingLocked} maxLength={120} value={metricDraft.period} onChange={(event) => setMetricDraft({ ...metricDraft, period: event.target.value })} placeholder="例如：2026-11-03" /></label>
          <label>来源说明<input disabled={recordEditingLocked} maxLength={120} value={metricDraft.sourceLabel} onChange={(event) => setMetricDraft({ ...metricDraft, sourceLabel: event.target.value })} placeholder="手动记录来源" /></label>
          <button className="button" disabled={recordEditingLocked || !selectedCard || cardDirty || !metricDraft.name.trim() || Boolean(activeMetricConflict)} onClick={saveMetric} type="button">保存指标</button>
          {metricDirty && cardNeedsSave && <p className="note">先保存卡片资料，再保存指标。</p>}
          {metricDirty && !activeRecordSave && <button className="button" disabled={busy} onClick={() => { setMetricDraft({ name: '', value: '', unit: '', period: '', sourceLabel: '' }); setMetricConflict(null); metricCreateRequest.current = null; }} type="button">取消指标编辑</button>}
        </div>
        {recordSaveFeedback(metricSave)}
        {activeMetricConflict && <div className="notice notice-error metric-conflict" role="alert" tabIndex={-1} data-record-save-focus="metric">
          <b>{activeMetricConflict.createOnly ? '新增重试冲突：当前草稿仍保留，尚未覆盖已有记录。' : '保存冲突：编辑草稿仍保留，尚未覆盖当前记录。'}</b>
          {activeMetricConflict.latestMetric ? <>
            <p>当前最新记录：{activeMetricConflict.latestMetric.name} · {activeMetricConflict.latestMetric.value == null ? '暂无数据' : activeMetricConflict.latestMetric.value + (activeMetricConflict.latestMetric.unit ? ' ' + activeMetricConflict.latestMetric.unit : '')} · {activeMetricConflict.latestMetric.period || '未标期间'} · {activeMetricConflict.latestMetric.source === 'agent' ? 'Agent 回写' : '手动记录'} · {activeMetricConflict.latestMetric.sourceLabel || '来源未说明'} · 更新时间 {activeMetricConflict.latestMetric.updatedAt}</p>
            {activeMetricConflict.createOnly ? <p>请取消此新增草稿后，再明确开始另一个新建请求。</p> : <button className="button" type="button" disabled={recordEditingLocked} onClick={continueMetricFromLatest}>以当前最新记录为基线继续编辑</button>}
          </> : <p>当前指标记录不可用。草稿仍保留。</p>}
        </div>}
        <p className="note">指标来源会标记为手动记录或 Agent 回写；“记录更新”是系统更新时间，和统计期间分开保存。</p>
        </details>

        <details className="editor-fold" open={agentOpen} onToggle={(event) => setAgentOpen(event.currentTarget.open)}>
        <summary data-inline-agent-section>Agent 配置 <span>{cardAgentDraftDirty ? '草稿待保存' : '名称、职责与新建 Agent'}</span></summary>
        <div className="section-title agent-title"><div><p className="eyebrow">Agent 配置</p><h3>Agent 名称与职责</h3></div></div>
        {editingAgent ? <CardAgentEditor key={editingAgent.id} agent={editingAgent} draft={editingAgentDraft}
            assigned={editingAgent.id === draft.responsibleAgentId} locked={recordEditingLocked} dirty={agentEditDirty} conflict={inlineAgentConflict}
            onCheck={checkInlineAgent} onContinue={continueInlineAgent} onChange={setEditingAgentDraft} onSave={saveAgent} onCancel={() => {
              inlineAgentReturnFocus.current = true;
              cancelEditAgent();
            }} /> : workspace.agents.some((agent) => agent.id === draft.responsibleAgentId) && <div className="agent-edit">
          <button className="button" data-inline-agent-edit disabled={recordEditingLocked} onClick={beginEditAgent} type="button">编辑当前负责 Agent：{workspace.agents.find((agent) => agent.id === draft.responsibleAgentId)?.name}</button>
        </div>}
        <h3 className="agent-create-title">新增 Agent</h3>
        {guidedCardSetup && !selectedCard && <p className="note">新增的 Agent 可用于所有项目。</p>}
        {renderAgentCreateForm('保存并设为负责 Agent')}
        {!guidedCardSetup && !selectedCard && <p className="note">新卡片尚未保存前创建的 Agent 会作为全局 Agent。</p>}
        {selectedCard && cardDirty && <p className="note">卡片有未保存改动；保存后才能写指标或创建交办快照。</p>}
        </details>
        </CardSettings>

        </>}
      </section>}
      {!needsFullWorkspace && !cardAssignmentOnly && (selectedCard || selectedHandoffs.length > 0) && activeTab !== 'overview' && <section className="handoff-box detail-handoff-box" aria-label="交办执行历史">
          {!todoTaskHeading && <div className="section-title"><h3>{selectedCard ? '交办与执行历史' : '普通问题历史'}</h3></div>}
          <div className="handoff-list">{currentTaskHistory.length === 0 ? <p className="empty">这张卡片还没有交办记录。</p> : currentTaskHistory.map((item, index) => {
            const { activity: workflowProgress, deliveries: pendingDeliveries, activeStep } = workflowProgressFor(item);
            const executionPhase = item.execution?.status ?? 'pending';
            const ceoTarget = ceoTargetsByHandoff.get(item.id);
            const currentProgress = workflowProgress ?? (activeStep ? describeTodoActivity(item, { activeStep, ceoTarget }) : null);
            const taskStatus = currentProgress?.label ?? cardExecutionStatus(executionPhase, item);
            const hasFirstActions = Boolean(todoTaskHeading && selectedTask?.id === item.id);
            const showHistoryControls = otherHistoryCount > 0 && index === (currentTaskHistory[0]?.id === selectedHandoffId ? 1 : 0);
            const displayGoal = taskGoalText(item, attributionGoals);
            const goalPreview = taskGoalPreview(displayGoal);
            const historyRead = historyEntryReads.get(item.id);
            const historyOpen = openedHandoffDetailIds.has(item.id);
            const detailMissing = Array.isArray(workspace.detailHandoffIds) && typeof item.requestId !== 'string';
            const sessionReadback = SESSION_READBACK_COPY[getSessionReadback(item)];
            const sessionProgress = sessionFollowupProgress?.id === item.id ? sessionFollowupProgress.message : null;
            const canFollowSession = adapter.sharedBridge !== true && typeof adapter.refreshHandoff === 'function'
              && !(hasFirstActions && selectedSessionReadback)
              && (sessionReadback || ['starting', 'running'].includes(executionPhase) || (!hasFirstActions && executionPhase === 'interrupted'))
              && (!detailMissing || (item.execution?.sessionId && item.execution?.requestId
                && !workspace.unreadableHandoffs.some(({ handoffId }) => handoffId === item.id)));
            return <React.Fragment key={item.id}>
            {showHistoryControls && (!selectedTaskFailure || taskHistoryExpanded) && <div className="task-history-actions">
              <button ref={taskHistoryToggleRef} className="button" type="button" aria-expanded={taskHistoryExpanded}
                onClick={() => {
                  setTaskHistoryExpanded(!taskHistoryExpanded);
                  if (selectedTaskFailure && taskHistoryExpanded) returnFromTaskSection('history');
                }}>
                {taskHistoryExpanded ? '收起' : '展开'}{historyLabel}（{otherHistoryCount} 条）
              </button>
              {taskHistoryExpanded && <button className="button" type="button" onClick={() => {
                setTaskHistoryExpanded(false);
                returnFromTaskSection('history');
              }}>回到当前任务</button>}
            </div>}
            <details className={`handoff-row${hasFirstActions ? ' current-task-record' : ' task-history-record'}`}
            hidden={Boolean(todoTaskHeading && !hasFirstActions && !taskHistoryExpanded)}
            onFocus={() => setFocusedHistoryId(item.id)}
            onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedHistoryId(old => old === item.id ? null : old); }}
            onToggle={(event) => { if (event.target === event.currentTarget && event.currentTarget.open) void openHistoryBody(item); }}
            ref={(node) => { if (node) handoffRefs.current.set(item.id, node); else handoffRefs.current.delete(item.id); }}>
            {hasFirstActions ? <summary>任务记录与设置</summary>
              : <summary><b>{goalPreview}</b><span>{[item.snapshot?.agent?.name, formatDate(item.createdAt)].filter(Boolean).join(' · ')}</span><span className="status-pill">{taskStatus}</span></summary>}
            {historyOpen && canFollowSession && <div className="history-read-feedback">
              {(sessionProgress || sessionReadback) && <p role="status">{sessionProgress ?? sessionReadback.message}</p>}
              <button className="button" aria-disabled={busy || preview} type="button"
                onClick={busy || preview ? undefined : () => refreshHandoff(item)}>
                {preview ? '预览不连接 DSH，不能刷新执行状态' : sessionReadback?.action ?? '只读追读既有 Session'}
              </button>
            </div>}
            {historyOpen && item.githubUpgradeStatus && !hasFirstActions && <button className="button" type="button" onClick={event =>
              viewOverviewHandoff(item, { trigger: event.currentTarget, expectedCardId: item.cardId })}>查看升级验收单</button>}
            {historyOpen && !item.githubUpgradeStatus && (detailMissing
              ? !(sessionReadback && canFollowSession) && <div className="history-read-feedback">
                {historyRead?.status === 'loading' && <p className="empty" role="status">正在读取任务详情…</p>}
                {historyRead?.status === 'failed' && <p className="notice notice-error" role="alert">{historyRead.error}</p>}
                <button className="button" type="button" data-history-entry-read disabled={busy}
                  aria-disabled={historyRead?.status === 'loading' || undefined} onClick={() => { void openHistoryBody(item); }}>
                  {historyRead?.status === 'failed' ? '重试读取任务详情' : '读取任务详情'}
                </button>
              </div>
              : (() => {
              const nativeAuthorization = (workspace.nativeTextAuthorizations ?? []).find((grant) => grant.handoffId === item.id);
              const nativeStatus = nativeTextAuthorizationStatus(nativeAuthorization);
              const binding = managedSessionChoiceBinding(item, nativeAuthorization);
              const choiceRefreshVersion = managedSessionChoices[item.id]?.refreshVersion ?? 0;
              const managedSessionMode = managedSessionModeFor(item, nativeAuthorization);
              const startUnconfirmed = unconfirmedNativeStarts.has(item.id);
              const isTask = item.snapshot?.purpose !== 'query';
              const showNativeLaunch = !workflowProgress && isTask && item.execution?.status === 'pending' && !preview
                && !item.snapshot.temporaryAssignment && !isProjectPilotHandoff(item) && !osActionProposalFor(item)
                && nativeStatus === 'active' && !queueCancellationStatus(item);
              const launchInSession = showNativeLaunch && !startUnconfirmed && supportsManagedSessionChoice(adapter);
              const nativeLaunchAction = showNativeLaunch && <button className="button button-primary" type="button"
                disabled={busy || startUnconfirmed || nativeLaunchStage(nativeAuthorization, managedSessionMode).ready !== true}
                onClick={() => startNativeHandoff(item)}>启动受控 DSH 任务</button>;
              const launchMessage = !startUnconfirmed && item.execution?.status === 'pending' ? nativeStartMessage(item) : null;
              const launchFeedback = launchMessage && <p role="status">{launchMessage}</p>;
              const hasAuthorization = !osActionProposalFor(item) && typeof adapter.getNativeTextAuthorization === 'function';
              const ordinaryPreparation = hasAuthorization && isTask && executionPhase === 'pending' && !workflowProgress
                && !startUnconfirmed && !item.snapshot.temporaryAssignment && !isProjectPilotHandoff(item)
                && supportsManagedSessionChoice(adapter);
              const allowPreparation = !workflowProgress && !startUnconfirmed;
              const authorizationReturn = hasFirstActions && nativeStartup && !startUnconfirmed
                ? () => returnFromTaskSection('authorization') : undefined;
              const sessionReturn = hasFirstActions && checkSession && !startUnconfirmed
                ? () => returnFromTaskSection('session') : undefined;
              const continueToSession = hasFirstActions && checkSession && !startUnconfirmed
                ? () => focusTaskShortcut('session', taskSessionShortcutRef.current) : undefined;
              const updateAuthorization = (authorization) => setWorkspace(old => updateHandoffNativeTextAuthorization(old, item.id, authorization));
              const updateChoice = (handoffId, mode) => setManagedSessionChoices((old) => {
                const previous = old[handoffId];
                if (previous?.refreshOnOpen || (previous?.refreshVersion ?? 0) !== choiceRefreshVersion
                  || (previous?.binding === binding && previous.mode === mode)) return old;
                return { ...old, [handoffId]: { binding, mode, refreshVersion: choiceRefreshVersion } };
              });
              const preparationStart = launchInSession ? <>{nativeLaunchAction}{launchFeedback}</> : null;
              const showEvidenceHeading = hasFirstActions && isTask;
              const workflowAvailable = isTask && !item.snapshot?.archiveRecovery && workspace.goalWorkflowCapability === true && typeof adapter.getGoalWorkflow === 'function';
              const showDirectStartGuidance = !workflowAvailable || !['planned', 'rework'].includes(activeStep?.status)
                || Boolean(nativeAuthorization || item.snapshot?.temporaryAssignment || osActionProposalFor(item) || isProjectPilotHandoff(item));
              const progressAvailable = isTask && workspace.contextGovernanceCapability === true && typeof adapter.getContextGovernance === 'function';
              const continuationAvailable = canOpenTaskContinuation(item);
              const archiveMaintenanceAvailable = isTask && workspace.archiveMaintenanceCapability === true && typeof adapter.listArchiveMaintenanceProposals === 'function';
              const renderRelatedSections = (workflowRead) => <>
                {progressAvailable &&
                  <ContextGovernancePanel adapter={adapter} handoff={item} handoffs={relatedHandoffs} overviewAvailable={workspace.sessionGovernanceOverviewCapability === true}
                    onReturnToContinuation={continuationAvailable ? () => checkTaskContinuation(item.id) : undefined}
                    onOpenArchiveMaintenance={archiveMaintenanceAvailable ? (event) => {
                      const archive = event.currentTarget.closest('details.handoff-row')?.querySelector('.archive-maintenance-panel');
                      if (!archive) return false;
                      archive.open = true;
                      revealTaskControl(archive.querySelector('summary'), detailRef.current, 'nearest');
                      return true;
                    } : undefined} />}
                <TaskDiagnosticsPanel workflowRead={workflowRead} handoff={item} executionSettings={workspace.executionSettings}
                  executionQueueWait={workspace.executionQueueWait}
                  platformAvailable={isTask && workspace.executionPlatformPreflightCapability === true && typeof adapter.getExecutionPlatformPreflight === 'function'}
                  permissions={isTask ? workspace.executionPermissionRequests : []}
                  reviews={isTask ? workspace.reviewRequests : []} decisions={workspace.workflowDecisions}
                  onFocusSection={section => focusTaskSection(section, item.id)}
                  proposal={osActionProposalFor(item)} handoffs={relatedHandoffs} onViewHandoff={viewOverviewHandoff}
                  executionLabel={taskStatus} workflowProgress={workflowProgress} formatDate={formatDate} />
              </>;
              const reviewHistory = (workspace.reviewRequests ?? []).filter((request) => request.handoffId === item.id);
              const showStandaloneReview = !workflowProgress && (!hasFirstActions || !selectedResultWorkflowLink || reviewDraftHandoffIds.has(item.id));
              const currentReview = reviewHistory.find((request) => request.resultBinding !== 'stale');
              const reviewSummary = pendingDeliveries.length ? `待你终验（${pendingDeliveries.length} 项）`
                : currentProgress?.label ? '见工作流交付详情' : currentReview ? (taskReviewLabels[currentReview.status] ?? '验收状态待核对')
                : reviewHistory.length ? '旧验收不适用于当前成果' : '没有显示验收记录';
              const taskNext = currentProgress?.next ?? (executionPhase === 'completed' ? '查看成果和验收'
                : executionPhase === 'failed' ? '查看失败原因和已保存结果'
                  : executionPhase === 'interrupted' ? '只读核对原会话和已保存结果'
                    : executionPhase === 'queued_paused' ? '核对暂停原因及撤回条件'
                      : isUnstartedHandoffExecution(item) ? '查看启动条件和授权'
                        : '跟踪最近状态');
              const taskReviewPanel = isTask && (showStandaloneReview || reviewHistory.length > 0) && <HandoffReviewPanel handoff={item} reviewRequests={workspace.reviewRequests ?? []} busy={busy} preview={preview} formatDate={formatDate} onSaveRequest={checkOrSaveReviewRequest} onDecide={decideReviewRequest} onCheckDecision={checkReviewDecision} onDraftDirtyChange={(dirty) => updateReviewDraftDirty(item.id, dirty)}
                allowNewRequest={showStandaloneReview} reviewHistoryAvailable={workspace.reviewHistoryCapability === true}
                onReadCurrentResult={() => readCurrentReviewResult(item)}
                onFocusReview={focusTaskRegionControl}
                onBackToTask={hasFirstActions && selectedTaskReviewAction
                  ? () => {
                    detailRef.current?.scrollTo({ top: 0, behavior: 'instant' });
                    reviewShortcutRef.current?.focus({ preventScroll: true });
                  } : undefined} />;
              return <div className="handoff-snapshot">
              {!workflowProgress && taskReviewPanel}
              {!hasFirstActions && <div className="task-history-tools">
                <TaskNumberControl id={item.id} />
                {displayGoal !== goalPreview && <FullTaskGoal goal={displayGoal} />}
              </div>}
              {attributionGoals.has(item.id) && <FullTaskGoal label="归属判断的运行指令" goal={item.goal} />}
              {!hasFirstActions && <div className="task-current-summary" aria-label="当前任务状态">
                <p><b>{currentProgress?.displayStatus ? '工作流状态：' : '执行状态：'}</b>{taskStatus}</p>
                {isTask && <p><b>验收记录：</b>{reviewSummary}</p>}
                <p><b>下一步：</b>{taskNext}</p>
              </div>}
              {!hasFirstActions && renderTaskSession(item)}
              <TaskFailureSummary handoff={item} showGuidance={!hasFirstActions} supportEnvironment={supportEnvironment}
                continuationAvailable={continuationAvailable} onOpenContinuation={() => checkTaskContinuation(item.id)}
                onReturnToOverview={hasFirstActions ? () => returnFromTaskSection('failure') : undefined} />
              {!preview && !osActionProposalFor(item) && <NativeUndispatchedRetryPanel
                adapter={adapter} handoff={item} busy={busy} onPrepared={refreshGoalWorkflowWorkspace} />}
              {!hasFirstActions && <p><b>{!isTask ? '回答人' : item.snapshot.temporaryAssignment ? '本次临时执行者' : '负责 Agent'}：</b>{item.snapshot.agent.name}{item.snapshot.agent.projectName ? ` · ${item.snapshot.agent.projectName}` : ' · 全局'}</p>}
              {item.snapshot.intent && <p><b>意图辅助提示：</b>{item.snapshot.intent.value} · {item.snapshot.intent.source === 'owner' ? 'Owner选择' : '规则建议'}；不授予权限、不改变启动条件。</p>}
              {item.snapshot.temporaryAssignment && <p className="handoff-temporary-assignment-note"><b>临时职责 / 原因：</b>{item.snapshot.temporaryAssignment.reason} · 仅本任务；卡片负责人和 Agent 配置未改变。{!workflowProgress && isUnstartedHandoffExecution(item) && ' 已记录临时指派，暂不可启动，等待隔离验证。'}</p>}
              {item.snapshot.card ? <TaskCardSnapshot snapshot={item.snapshot} />
                : <p><b>范围：</b>无卡普通问题；仅问题文本与冻结岗位配置，不读取业务卡片、指标或档案。</p>}
              <section className={showEvidenceHeading ? 'current-task-evidence' : undefined}
                id={showEvidenceHeading ? `task-diagnostic-evidence-${item.id}` : undefined}
                aria-labelledby={showEvidenceHeading ? `task-evidence-heading-${item.id}` : undefined}>
                {showEvidenceHeading && <div className="task-evidence-heading">
                  <h3 id={`task-evidence-heading-${item.id}`} tabIndex={-1}>任务证据</h3>
                  <button className="button" type="button" onClick={() => returnFromTaskSection('evidence')}>回到任务概况</button>
                </div>}
                <TaskDeliverablesPanel key={`deliverables-${item.id}-${workspaceBindingVersions[item.id] ?? 0}`}
                  handoff={item} reviewRequests={workspace.reviewRequests ?? []} includeReturnedMetrics={hasFirstActions}
                  onReturnToOverview={hasFirstActions && selectedTaskResult && !selectedWorkflow?.activity
                    ? () => returnFromTaskSection('deliverables') : undefined}
                  workflowStepAction={hasFirstActions && selectedResultWorkflowLink && <button className="button button-primary" type="button"
                    disabled={busy} onClick={(event) => viewOverviewHandoff(selectedResultWorkflowLink.task, {
                      ...selectedResultWorkflowLink.options, workflowSourceResultId: item.id, trigger: event.currentTarget,
                    })}>查看所属交付步骤</button>}
                  onInspectArtifacts={workspace.taskWorkspaceBindingCapability === true && typeof adapter.inspectTaskDeliverables === 'function'
                    ? (...args) => adapter.inspectTaskDeliverables(...args) : undefined} />
                <TaskRecoveryPanel key={`recovery-${item.id}-${workspaceBindingVersions[item.id] ?? 0}`} adapter={adapter} handoff={item}
                  refreshRevision={recoveryRefreshRevision}
                  onReturnToOverview={hasFirstActions && (executionPhase === 'queued_paused' || executionPhase === 'interrupted')
                    ? () => returnFromTaskSection('recovery') : undefined}
                  continuationAvailable={continuationAvailable}
                  onOpenContinuation={() => focusTaskSection('continuation', item.id)}
                  checkpointEnabled={isTask && workspace.contextGovernanceCapability === true}
                  workspaceBindingEnabled={isTask && workspace.taskWorkspaceBindingCapability === true}
                  reviewRequests={workspace.reviewRequests ?? []} />
                {isTask && workspace.taskWorkspaceBindingCapability === true && <TaskWorkspaceBindingPanel
                  key={`workspace-${item.id}`} adapter={adapter} handoffId={item.id} handoffs={relatedHandoffs} formatDate={formatDate}
                  onViewHandoff={(task, trigger) => viewOverviewHandoff(task, { preserveSameCardDraft: true, trigger })}
                  onBindingChanged={() => setWorkspaceBindingVersions((old) => ({ ...old, [item.id]: (old[item.id] ?? 0) + 1 }))} />}
              </section>
              {(item.snapshot.agent?.position || (item.snapshot.agent?.skills ?? []).length > 0) && <details className="snapshot-role-skills"><summary>任务冻结的岗位与技能说明</summary>
                {item.snapshot.agent?.position && <p><b>{item.snapshot.agent.position.name}</b>{item.snapshot.agent.position.description ? `：${item.snapshot.agent.position.description}` : ''}</p>}
                {(item.snapshot.agent?.skills ?? []).map((skill) => <p key={skill.id}><b>{skill.name}</b>{skill.description ? `：${skill.description}` : ''}</p>)}
                <small>这些说明在创建交办时冻结，只提供工作上下文，不授予模型、工具或资料权限。</small>
              </details>}
              {item.snapshot?.purpose !== 'query' && (() => {
                const teamWorkflow = teamWorkflowForGoal(item.goal, item.snapshot.card.projectName, staffingRoster);
                return teamWorkflow && <TeamWorkflowDetails workflow={teamWorkflow}
                  onOpenStaffingProposal={activeTab !== 'agentSettings' && item.snapshot.card.projectName && (preview || workspace.companyRolesCapability === true)
                    ? () => openTeamProposal(teamWorkflow, item.goal, { task: item }) : undefined} />;
              })()}
              {workflowAvailable ? <GoalWorkflowPanel liveRevision={!preview && hasFirstActions ? selectedWorkflowRevision : undefined} adapter={adapter} acceptanceDrafts={acceptanceDrafts} planDrafts={workflowPlanDrafts} assignmentDrafts={workflowAssignmentDrafts} handoff={item} agents={workspace.agents} handoffs={relatedHandoffs} workspaceBindingVersions={workspaceBindingVersions} ceoWorkspaceRequired={ceoTarget?.ceoWorkspaceRequired === true}
                ceoBudgetRequired={ceoTarget?.ceoBudgetRequired === true}
                ceoContinuationIssued={ceoTarget?.ceoContinuationIssued === true}
                useGoalAsPlanTitle={workspace.unassignedTargets.some(target => target.handoffId === item.id)}
                workspaceBindingAvailable={workspace.taskWorkspaceBindingCapability === true}
                issueAttempts={continuationIssueAttempts} onIssueChange={onContinuationIssueChange}
                decisionCapability={workspace.goalWorkflowDecisionCapability === true} busy={busy} onAction={runGoalWorkflowAction} onViewHandoff={viewOverviewHandoff}
                onFocusPlanInput={hasFirstActions && canSetDeliveryPlan ? focusPlanControl : undefined}
                onFocusDeliveryReceipt={focusTaskRegionControl}
                stepFocus={activeTab === 'todo' && selectedHandoffId === item.id && workflowStepFocus?.handoffId === item.id ? workflowStepFocus : null}
                onStepFocused={finishWorkflowStepFocus}
                onConfigureStepAgent={activeTab !== 'agentSettings' ? (stepId, role) => configureWorkflowAgent(item, stepId, role) : undefined}
                onRefreshWorkspace={refreshGoalWorkflowWorkspace} onDeliveryRead={syncWorkflowTodo} refreshToken={goalWorkflowRefreshNonce}
                deliveryFocus={selectedHandoffId === item.id ? deliveryFocusByTask[item.id]?.target : null}
                deliveryFocusRevision={deliveryFocusByTask[item.id]?.revision ?? 0} onDeliveryFocused={finishDeliveryFocus}
                renderRelatedSections={renderRelatedSections} /> : renderRelatedSections()}
              <details className="task-technical-history">
                <summary>资料与运行记录</summary>
                {typeof adapter.getTaskMemoryManifest === 'function' && <TaskMemoryManifest key={`memory-${item.id}`} adapter={adapter} handoffId={item.id}
                  requestId={item.execution?.requestId} sessionId={item.execution?.sessionId} archiveBindingId={workspace.archiveBindingId} busy={busy}
                  onOpenArchive={(path, passage, bindingId) => openArchiveSource(path, passage, bindingId, { task: item })}
                  onTaskRead={saved => setWorkspace(old => ({ ...old, handoffs: mergeHandoff(old.handoffs, saved) }))} />}
                <TaskTelemetryPanel handoff={item} formatDate={formatDate}
                  onReadReceipts={typeof adapter.listTaskModelRequestReceipts === 'function' ? input => adapter.listTaskModelRequestReceipts(input) : undefined} />
                {item.snapshot?.purpose !== 'query' && typeof adapter.getTaskDelegationBudget === 'function' && <TaskDelegationBudgetPanel adapter={adapter} handoff={item} />}
                <AgentSessionUsageDetails handoff={item} usages={workspace.agentSessionUsages ?? []} />
                {item.snapshot?.purpose !== 'query' && workspace.executionPlatformPreflightCapability === true && typeof adapter.getExecutionPlatformPreflight === 'function' && <ExecutionPlatformPreflightPanel adapter={adapter} handoff={item}
                  refreshKey={JSON.stringify([
                    (workspace.executionPermissionRequests ?? []).filter((request) => request.handoffId === item.id),
                    nativeAuthorization, managedSessionMode, item.execution?.requestId, item.execution?.sessionId, item.execution?.status, item.execution?.osRunnerBound,
                  ])}
                  onPreflight={(value) => setExecutionPreflights((old) => ({ ...old, [item.id]: value }))} />}
              </details>
              {item.snapshot?.purpose !== 'query' && workspace.douyinObservationCapability === true && typeof adapter.getDouyinHandoffEvidence === 'function' && <DouyinHandoffEvidence key={item.id} adapter={adapter} handoffId={item.id} />}
              {archiveMaintenanceAvailable && <ArchiveMaintenanceProposalPanel adapter={adapter} sourceHandoff={item} handoffs={relatedHandoffs} agents={workspace.agents} reviewRequests={workspace.reviewRequests ?? []} onViewHandoff={viewOverviewHandoff} archiveWriteCapability={workspace.archiveWriteCapability} refreshToken={goalWorkflowRefreshNonce} />}
              {item.snapshot?.purpose !== 'query' && !item.snapshot?.archiveRecovery && workspace.localTextExecutionCapability === true && typeof adapter.getLocalTextExecutionInfo === 'function' && <LocalTextExecutionPanel adapter={adapter} handoff={item} busy={busy} onAction={runLocalTextAction} />}
              {!item.snapshot.card && <small>冻结于 {formatDate(item.snapshot.capturedAt)}</small>}
              {!hasFirstActions && (() => {
                const result = completedResultForHandoff(item);
                if (!result) return null;
                return <div className="execution-result"><p><b>执行结果：</b>{result.summary || '已完成'}</p>
                  {result.metrics.length === 0 ? <p>本次没有回写指标</p> : result.metrics.map((metric) => <p key={metric.id}>{metric.name}：{metric.value == null ? '暂无数据' : `${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`} · {metric.period || '未返回统计期间'}</p>)}
                </div>;
              })()}
              {!hasFirstActions && renderQueryConversation(item)}
              {item.snapshot?.purpose === 'query' ? <p className="execution-isolation-note">{item.snapshot.card ? '直接回答只使用这张卡片的冻结说明与指标，以及下方另行明确授权的档案片段；' : '无卡查询只使用本问题及冻结岗位配置，不读卡片、指标或档案；'}不会写入指标、派发子任务或调用业务工具。撤回授权只阻止后续请求，不会撤销已发生的动作。</p>
                : <ExecutionPermissionPanel handoff={item} allowNewPermissions={!workflowProgress && !item.snapshot?.archiveRecovery} requests={workspace.executionPermissionRequests ?? []} preflight={executionPreflights[item.id] ?? null} busy={busy} formatDate={formatDate}
                  onSubmit={createExecutionPermissionRequest} onChooseRoot={chooseExecutionProjectRoot} onPreviewApproval={previewExecutionPermissionApproval} onApprove={approveExecutionPermissionRequest}
                  onRevoke={revokeExecutionPermissionGrant} onRefreshRequest={refreshExecutionPermissionRequest} onDraftDirtyChange={(dirty) => updateExecutionPermissionDraftDirty(item.id, dirty)} />}
              {<OsActionProposalPanel adapter={adapter} handoff={item} proposals={workspace.osActionProposals ?? []}
                executionPermissionRequests={workspace.executionPermissionRequests ?? []}
                handoffs={relatedHandoffs} busy={busy} onViewHandoff={viewOverviewHandoff}
                onStart={(handoffId) => executeHandoff(handoffId, '已启动Owner批准的独立本机动作')}
                onRevoke={revokeOsActionProposal} />}
              {ordinaryPreparation && <OrdinaryExecutionPreparationPanel adapter={adapter} handoff={item}
                authorization={nativeAuthorization} refreshVersion={choiceRefreshVersion}
                startAction={preparationStart} busy={busy} formatDate={formatDate}
                authorizationReturn={authorizationReturn} sessionReturn={sessionReturn} onContinueToSession={continueToSession}
                onUpdated={updateAuthorization} onChoiceUpdated={updateChoice} />}
              {!ordinaryPreparation && hasAuthorization && <NativeTextAuthorizationPanel
                adapter={adapter} handoff={item} authorization={nativeAuthorization} targetAttribution={attributionGoals.has(item.id)}
                allowNewAuthorization={allowPreparation}
                onReturnToOverview={authorizationReturn}
                onContinueToSession={continueToSession}
                busy={busy} formatDate={formatDate} onUpdated={updateAuthorization}
                onIssuedAndAnswer={!startUnconfirmed && !queueCancellationStatus(item) && item.snapshot?.purpose === 'query' && item.execution?.status === 'pending'
                  ? () => executeHandoff(item.id, '直接回答请求已启动') : undefined}
                canIssueAndAnswer={workspace.nativeTextExecutionReadiness?.ready === true} />}
              {!ordinaryPreparation && !osActionProposalFor(item) && <ManagedSessionChoicePanel adapter={adapter} handoff={item} allowConfiguration={allowPreparation}
                authorization={nativeAuthorization} refreshVersion={choiceRefreshVersion}
                startAction={preparationStart} onReturnToOverview={sessionReturn}
                busy={busy} formatDate={formatDate} onChoiceUpdated={updateChoice} />}
              {continuationAvailable && <TaskContinuationPanel
                adapter={adapter} handoff={item} authorization={(workspace.nativeTextAuthorizations ?? []).find((authorization) => authorization.handoffId === item.id)}
                registerCheck={registerTaskContinuationCheck}
                onOpenTaskProgress={progressAvailable ? () => focusTaskSection('progress', item.id) : undefined}
                busy={busy} onRefresh={() => refreshHandoff(item)} onAuthorizationUpdated={(value) => setWorkspace((old) =>
                  updateHandoffNativeTextAuthorization(old, item.id, value))} />}
              {workflowProgress && taskReviewPanel}
              {!workflowProgress && isTask && preview && adapter.persistentPreview === true && <TaskReadScopePanel adapter={adapter} handoff={item} busy={busy} />}
              {isTask && !workflowProgress && showDirectStartGuidance && !startUnconfirmed && executionPhase === 'pending' && isUnstartedHandoffExecution(item) && <p className="execution-isolation-note"><b>{osActionProposalFor(item) ? '本机动作：' : isProjectPilotHandoff(item) ? '合成试点：' : activeStep ? '协调任务执行：' : nativeStatus === 'active' ? '受控 Native 文本执行：' : '暂不可启动：'}</b>{osActionProposalFor(item) ? osActionProposalFor(item).status === 'approved' ? '已由Owner批准独立本机范围；可按该授权启动，不需要重新运行源Native分析。' : '此动作等待Owner查看范围并明确批准；不会重启源Native分析。' : isProjectPilotHandoff(item) ? '可在待办中的合成项目管理试点区生成结果；不连接 DSH 会话。' : nativeStatus === 'active' ? (workspace.nativeTextExecutionReadiness?.ready ? 'DSH 模型和工作台限定工具已就绪；档案及项目文件仍按本任务单独批准的范围使用，终端和联网不随文件授权启用。' : 'Native 执行所需的工作台工具、模型准入或当前请求身份校验尚未就绪。') : '先查看并明确签发此任务的 Native 文本执行授权。权限范围记录不会自动授权或启动任务。'}</p>}
              {!hasFirstActions && !workflowProgress && startUnconfirmed && item.execution?.status === 'pending' && <div>{nativeStartCheck(item)}</div>}
              {!launchInSession && <>{launchFeedback}{nativeLaunchAction}</>}
              {!workflowProgress && !startUnconfirmed && ['pending', 'queued'].includes(item.execution?.status) && queueCancelControls(item)}
              {!hasFirstActions && item.execution?.status === 'queued_paused' && <div className="queue-actions">
                <p className="execution-isolation-note">队列已暂停。可撤回未启动任务。</p>
                {queueCancelControls(item)}
              </div>}
              {item.snapshot?.purpose === 'query' && item.execution?.status === 'pending' && !canFollowSession && typeof adapter.refreshHandoff === 'function'
                && <button className="button" disabled={busy || preview} onClick={() => refreshHandoff(item)} type="button">{sessionReadback?.action ?? '刷新问答状态'}</button>}
              {isTask && !workflowProgress && showDirectStartGuidance
                && (isProjectPilotHandoff(item) || executionPhase === 'pending' && isUnstartedHandoffExecution(item))
                && <small>{isProjectPilotHandoff(item) ? '本任务只保存由冻结卡片内容生成的合成结果，不创建 DSH Session。' : '受控 Native 任务需先签发未过期授权并等待模型、工具和请求校验就绪；项目文件仅在批准文件能力并绑定 DSH 工作区及权限后可用，终端和联网不随文件授权启用。'}</small>}
            </div>;
            })())}
          </details>
          </React.Fragment>;
          })}
            {firstHiddenHistoryIndex >= 0 && <button className="button" type="button"
              hidden={Boolean(todoTaskHeading && !taskHistoryExpanded)} onClick={loadMoreHandoffHistory}>
              加载更多交办记录（剩余 {selectedHandoffs.length - visibleHistory.length} 条）
            </button>}
          </div>
          <details className="handoff-help"><summary>执行与数据说明</summary>
            <p>启动时会核对本次任务授权。额外权限需要单独批准。任务保留交办时的资料和授权范围记录。</p>
          </details>
      </section>}
      </aside>}
    {archivedTodoDetail
      && <section ref={archivedHandoffRef} className="handoff-box archived-handoff-detail"
        aria-label={overviewTaskOrigin?.section === 'card-archive' ? '已归档卡片的历史交办详情'
          : cardArchiveAvailable ? '历史交办详情' : '已删除卡片的历史交办详情'}
        onFocusCapture={keepTaskKeyboardFocusVisible}>
      <div className="section-title todo-sticky-detail-head"><div><p className="eyebrow">历史交办</p><h2 tabIndex={-1}>{taskGoalPreview(archivedTaskGoal)}</h2></div>
        <div className="task-detail-navigation"><TaskNumberControl key={archivedHandoff.id} id={archivedHandoff.id} />
          {taskArchiveEnabled && <TaskArchiveActions key={`lifecycle:${archivedHandoff.id}`} task={{ kind: 'handoff', id: archivedHandoff.id }}
            busy={todoBusy || hasUnsavedDraft} onChange={changeTaskLifecycle} />}
          <button className="button" type="button" onClick={returnFromArchivedHandoff}>{overviewTaskOrigin ? overviewTaskReturnLabel : archivedFromCardHistory ? cardHistoryFallbackLabel : acceptanceQueue ? '返回验收' : '返回任务列表'}</button></div>
      </div>
      <p className="status-pill">{archivedWorkflow?.activity?.label ?? executionStatus(archivedHandoff.execution?.status ?? 'pending', archivedHandoff)} · {formatDate(archivedHandoff.createdAt)}</p>
      {taskGoalPreview(archivedTaskGoal) !== archivedTaskGoal && <FullTaskGoal key={archivedHandoff.id} goal={archivedTaskGoal} />}
      <div className="handoff-snapshot">
        {attributionGoals.has(archivedHandoff.id) && <FullTaskGoal label="归属判断的运行指令" goal={archivedHandoff.goal} />}
        <p><b>原卡片：</b>{archivedHandoff.snapshot?.card?.title ?? '卡片资料不可用'} · {archivedHandoff.snapshot?.card?.projectName || '未归属项目'}</p>
        <p><b>冻结 Agent：</b>{archivedHandoff.snapshot?.agent?.name ?? '未知'}</p>
        {archivedHandoff.snapshot?.card
          ? <TaskCardSnapshot key={archivedHandoff.id} snapshot={archivedHandoff.snapshot} archived />
          : <p className="note">这条历史交办没有保留卡片资料。{archivedHandoff.snapshot?.capturedAt
            && ` 快照时间 ${formatDate(archivedHandoff.snapshot.capturedAt)}。`}</p>}
        {preview && adapter.persistentPreview === true && <TaskReadScopePanel adapter={adapter} handoff={archivedHandoff} archived busy={busy} />}
      </div>
      {typeof adapter.getTaskMemoryManifest === 'function' && <TaskMemoryManifest key={`archived-memory-${archivedHandoff.id}`} adapter={adapter} handoffId={archivedHandoff.id}
        requestId={archivedHandoff.execution?.requestId} sessionId={archivedHandoff.execution?.sessionId} archiveBindingId={workspace.archiveBindingId} busy={busy}
        onOpenArchive={(path, passage, bindingId) => openArchiveSource(path, passage, bindingId, { task: archivedHandoff })} onTaskRead={setArchivedHandoff} />}
      {archivedHandoff.snapshot?.purpose !== 'query' && workspace.douyinObservationCapability === true && typeof adapter.getDouyinHandoffEvidence === 'function'
        && <DouyinHandoffEvidence key={`archived-douyin-${archivedHandoff.id}`} adapter={adapter} handoffId={archivedHandoff.id} />}
      {archivedWorkflow?.completedDelivery && <p tabIndex={-1} id={`task-diagnostic-workflow-${archivedHandoff.id}`}>
        <b>成果验收</b> · 已验收 {archivedWorkflow.completedDelivery.acceptedSteps} / {archivedWorkflow.completedDelivery.totalSteps} 项
        · 最近验收于 {formatDate(archivedWorkflow.completedDelivery.acceptedAt)}
      </p>}
      {completedResultForHandoff(archivedHandoff)?.summary && <p tabIndex={-1} id={`task-diagnostic-deliverables-${archivedHandoff.id}`}><b>执行结果：</b>{completedResultForHandoff(archivedHandoff).summary}</p>}
      <TaskFailureSummary handoff={archivedHandoff} supportEnvironment={supportEnvironment} archived />
    </section>}
    </div>
  </main>;
}

function TaskCardSnapshot({ snapshot, archived = false }) {
  const { card, capturedAt, purpose } = snapshot;
  const metrics = card.metrics ?? [];
  return <details className="task-card-snapshot">
    <summary>{purpose === 'query' ? '提问时的卡片资料' : '交办时的卡片资料'}</summary>
    {!archived && <p><b>卡片：</b>{card.title} · {card.projectName || '未归属项目'}</p>}
    {displayCardDescription(card) && <p><b>资料说明：</b>{displayCardDescription(card)}</p>}
    {metrics.length > 0 ? <>
      <p><b>冻结指标</b></p>
      {metrics.map((metric) => <p key={metric.id} className="snapshot-metric">{metric.name}：{metric.value == null ? '暂无数据' : `${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`} · {metric.period || '未标统计期间'} · {metric.source === 'agent' ? 'Agent 回写' : '手动记录'} · {metric.sourceLabel || '来源未说明'}</p>)}
    </> : !card.description && <p className="note">没有保存卡片说明或指标。</p>}
    <small>{capturedAt && <>冻结于 {formatDate(capturedAt)}。 </>}此处保留当时的卡片资料。</small>
  </details>;
}

function inlineAgentDetails(agent) {
  return { name: agent.name, description: agent.description ?? '' };
}

function CardAgentEditor({ agent, draft, assigned, locked, dirty, conflict, onCheck, onContinue, onChange, onSave, onCancel }) {
  const [confirm, setConfirm] = useState(false);
  const keepEditing = useRef(null);
  const previousFocus = useRef(null);
  const cancel = useRef(null);
  const nameField = useRef(null);
  const ask = () => {
    if (!dirty) { onCancel(); return; }
    previousFocus.current = document.activeElement;
    setConfirm(true);
  };
  const resume = () => {
    setConfirm(false);
    (previousFocus.current?.isConnected ? previousFocus.current : cancel.current)?.focus();
  };
  useEffect(() => {
    if (confirm) keepEditing.current?.focus();
  }, [confirm]);
  return <div className="agent-edit" role="group" aria-label={`编辑 ${agent.name} 的名称与职责`} onKeyDown={(event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || locked) return;
    event.preventDefault();
    event.stopPropagation();
    if (confirm) resume();
    else ask();
  }}>
    {!assigned && <p className="note">正在编辑原负责人「{agent.name}」的 Agent 草稿。</p>}
    <label>名称<input ref={nameField} disabled={locked} maxLength={80} value={draft.name} onChange={(event) => onChange({ ...draft, name: event.target.value })} /></label>
    <label>职责说明<input disabled={locked} maxLength={600} value={draft.description} onChange={(event) => onChange({ ...draft, description: event.target.value })} /></label>
    <button className="button button-primary" disabled={locked || confirm || Boolean(conflict) || !draft.name.trim()} onClick={onSave} type="button">保存 Agent 信息</button>
    <button className="button" ref={cancel} disabled={locked} aria-expanded={confirm} onClick={confirm ? resume : ask} type="button">取消</button>
    {conflict && <div className="notice inline-agent-conflict">
      <p role="alert">{conflict.error ?? '当前已保存的 Agent 配置有变化。你的草稿仍然保留。'}</p>
      {conflict.latest ? <>
        <p>当前保存的名称 · {conflict.latest.name}</p>
        <p>当前保存的职责 · {conflict.latest.description || '未填写'}</p>
        <p>继续后，你修改过的字段保留在草稿，其他字段采用当前保存值。</p>
        <button className="button" type="button" disabled={locked || confirm} onClick={() => {
          onContinue();
          nameField.current?.focus();
        }}>以当前版本继续编辑</button>
      </> : <button className="button" type="button" disabled={locked || confirm} onClick={onCheck}>核对当前配置</button>}
    </div>}
    {confirm && <div className="notice agent-discard-draft" role="group" aria-label={`放弃 ${agent.name} 的草稿`}>
      <p>名称或职责修改尚未保存。放弃后会回到上次保存的内容。</p>
      <div className="agent-management-actions">
        <button className="button" ref={keepEditing} type="button" onClick={resume}>继续编辑</button>
        <button className="button button-danger" type="button" disabled={locked} onClick={onCancel}>放弃未保存修改</button>
      </div>
    </div>}
  </div>;
}

function FullTaskGoal({ goal, label = '完整任务目标' }) {
  return <details className="card-detail-fold task-goal-details">
    <summary>{label}</summary>
    <p>{goal}</p>
  </details>;
}

function goalWorkflowPlanError(reason) {
  const message = messageOf(reason);
  if (reason?.name === 'TimeoutError') return new Error('保存超过 15 秒仍未收到确认。');
  if (message.includes('goal-workflow-already-planned')) return new Error('当前任务已有计划。');
  const correction = [
    ['invalid-goal-workflow-acceptance-scenarios', '请为每条不同的验收标准填写输入、操作和预期结果。修改验收标准后，请重新核对对应场景。'],
    ['duplicate-required-file-path', '必交文件路径不能重复。'],
    ['invalid-required-files', '每步最多填写 20 个必交文件路径。'],
    ['invalid-required-file-path', '必交文件须是当前工作区内的相对路径，长度不超过 240 个字符。请移除盘符、上级目录或系统不支持的路径片段。'],
  ].find(([code]) => message.includes(code));
  return correction ? Object.assign(new Error(correction[1]), { code: 'plan-input-invalid' }) : new Error(message);
}

function TeamWorkflowDetails({ workflow, onOpenStaffingProposal }) {
  return <details className="team-workflow-details"><summary>团队交接与验收：{workflow.title}</summary><p><b>输入：</b>{workflow.input}</p><p><b>交付：</b>{workflow.output}</p><p><b>验收：</b>{workflow.acceptance}</p>
    {workflow.staffing?.length > 0 && <><h5>岗位与现有候选</h5><ul>{workflow.staffing.map(role => <li key={role.key}>
      <b>{role.roleLabel}</b> · {role.candidates.length ? role.candidates.map(candidate => `${candidate.name}${candidate.status === 'enabled' ? '' : '（当前不可用）'}`).join('、') : '暂无匹配成员'}
      <div><small>{role.permissionNote}</small></div>
    </li>)}</ul><small>任务分工在目标工作流中选择。</small>
      {onOpenStaffingProposal && workflow.staffing.some((role) => role.candidates.length === 0) && <div>
        <button className="button" type="button" onClick={onOpenStaffingProposal}>查看本项目补岗建议</button>
      </div>}</>}
  </details>;
}

function ExecutionPlatformPreflightPanel({ adapter, handoff, refreshKey, onPreflight }) {
  const [result, setResult] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const current = result && result.adapter === adapter && result.handoffId === handoff.id
    && result.refreshKey === refreshKey && result.refresh === refresh ? result : null;
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const scope = { adapter, handoffId: handoff.id, refreshKey, refresh };
    onPreflight?.(null);
    readWithDeadline(() => adapter.getExecutionPlatformPreflight({ handoffId: handoff.id }), controller)
      .then((value) => {
        if (!active) return;
        if (value?.handoffId !== handoff.id) throw new Error('execution-platform-preflight-task-mismatch');
        setResult({ ...scope, value });
        onPreflight?.(value);
      })
      .catch((reason) => {
        if (!active) return;
        setResult({ ...scope, error: reason?.name === 'TimeoutError' ? '读取能力证据超过 15 秒，请重试。'
          : reason?.message === 'execution-platform-preflight-task-mismatch' ? '返回的证据与当前任务不匹配，请重试。'
            : '暂时无法读取当前任务的能力证据，请重试。' });
      });
    return () => { active = false; controller.abort(); };
  }, [adapter, handoff.id, refreshKey, refresh]);
  const preflight = current?.value;
  const osReceipt = preflight?.osExecutionReceipt;
  const visiblePreflight = osReceipt && (handoff.execution?.osRunnerBound !== true || osReceipt.handoffId !== handoff.id || osReceipt.requestId !== handoff.execution?.requestId
    || osReceipt.sessionId !== handoff.execution?.sessionId) ? { ...preflight, osExecutionReceipt: null } : preflight;
  return <details id={`task-diagnostic-platform-${handoff.id}`} className="team-workflow-details">
    <summary>文件工具与执行隔离</summary>
    {current?.error ? <p className="notice notice-error" role="alert">{current.error}</p>
      : visiblePreflight ? <ExecutionPlatformEvidence preflight={visiblePreflight} /> : <p role="status">正在读取当前任务的能力证据…</p>}
    <button className="button" type="button" aria-disabled={!current}
      onClick={() => { if (current) setRefresh((value) => value + 1); }}>重新读取能力证据</button>
  </details>;
}

const executionPreflightLabels = {
  verified: '已核验', unsupported: '当前未核验支持', blocked: '阻塞', unknown: '未核验',
  'not-evaluated': '未检查', 'not-requested': '未申请', 'not-required': '无需额外隔离',
  'not-required-for-local-text': '本机文本入口无需额外隔离',
  authorized: '授权已核验', 'not-authorized': '未签发授权', active: '授权有效', expired: '授权已过期',
  revoked: '授权已撤销', exhausted: '额度已用完', changed: '绑定已变化', 'reserved-not-executable': '预留任务待激活',
  ready: 'Host 已就绪', 'not-ready': 'Host 未就绪', 'not-applicable': '不适用',
  needs_approval: '待审批', approved: '已批准', 'partially-approved': '部分批准', required: '需要系统隔离',
  'review-required': '需复核', 'application-constrained': '应用内约束', 'not-verified': '未核验',
  'prepared-unverified': '已准备计划，主机证据待核对',
};
const nativeFilePreflightLabels = {
  'unavailable-for-task': '此任务类型或岗位没有此入口',
  'native-authorization-required': '先核对 Native 文本授权',
  'file-authorization-required': '当前授权未包含项目文件操作',
  'workspace-selection-required': '请选择任务工作区与权限预设',
  'workspace-binding-changed': '工作区、预设或授权已变化，需核对绑定',
  'workspace-binding-recorded': '已登记预设，当前环境待核对',
  'workspace-selection-matched': '当前工作区与权限预设匹配',
};

export function ExecutionPlatformEvidence({ preflight }) {
  const { hostOs, appRoute, isolation, taskScope, additionalActions, currentIsolationBackend, osExecutionReceipt } = preflight;
  const platform = ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' })[hostOs?.platform] ?? '未知平台';
  const label = (status) => executionPreflightLabels[status] ?? '状态待核对';
  const capability = { project_files: '项目文件边界', terminal: '终端命令边界', network: '网络边界' };
  const observation = (cap) => taskScope?.boundCapabilities && !taskScope.boundCapabilities.includes(cap) ? '其他申请待核对'
    : preflight.missingCapabilities?.includes(cap) ? '证据未覆盖'
    : isolation?.verifiedCapabilities?.includes(cap) ? '本任务范围有隔离证据'
      : isolation?.environmentCapabilities?.includes(cap) ? '主机验证记录覆盖，当前任务待核验' : '待核验';
  const reason = ({
    'readonly-execution-scope-inspector-unavailable': '任务范围核对入口尚不可用',
    'execution-scope-proof-unavailable': '任务范围证明尚不可用', 'trusted-execution-proof-required': '权限或任务范围尚未核验',
    'scoped-runner-unavailable': '受控执行入口不可用', 'permission-tool-capability-unknown': '任务要求的能力不在当前实现范围',
    'os-prepared-plan-invalid': '登记计划与当前权限不匹配', 'host-os-validation-required': '当前主机的隔离证据待核对',
    'os-isolation-backend-unverified': '操作系统隔离后端尚未核实', 'os-isolation-evidence-unavailable': '无法取得系统隔离证明',
    'os-isolation-evidence-mismatch': '系统隔离证明与任务或权限不匹配', 'os-isolation-component-missing': '所需隔离组件缺失',
    'os-isolation-minimum-version-unknown': '隔离组件版本尚未核实', 'os-isolation-capability-missing': '隔离后端未覆盖所需能力',
    'host-os-unsupported': '当前系统尚不支持该执行范围',
  })[preflight.reason] ?? '预查条件尚未满足';
  return <>
    <p><b>当前主机</b> · {platform}{hostOs?.architecture && ` ${hostOs.architecture}`}。基础工作台可读取，系统兼容性需按实机证据核对。</p>
    {appRoute && <p><b>DSH 文本执行</b> · {label(appRoute.authorization)} · {label(appRoute.readiness)}</p>}
    {appRoute?.fileTools && <p><b>任务工作区文件</b> · {nativeFilePreflightLabels[appRoute.fileTools.status] ?? '待核对'}
      {appRoute.fileTools.operations?.length > 0 && ` · 已登记操作 ${appRoute.fileTools.operations.map((operation) => ({ read: '读取', write: '写入', edit: '编辑' })[operation]).join('、')}`}。应用内约束会逐次检查任务和目标路径。</p>}
    {additionalActions && <p><b>额外动作</b> · 审批 {label(additionalActions.approval)} · 隔离 {label(additionalActions.isolation)}</p>}
    {taskScope?.requiredCapabilities?.length > 0 && <ul>{taskScope.requiredCapabilities.map((cap) =>
      <li key={cap}>{capability[cap] ?? cap} · {observation(cap)}</li>)}</ul>}
    {isolation?.environmentReadiness === 'verified' && <p>当前主机证据已核对。具体执行仍以本任务回执为准。</p>}
    {isolation?.cancellation === 'host-validation-record' && <p>主机验证记录包含进程取消场景。</p>}
    {osExecutionReceipt && <p><b>当前请求的本机回执</b> · {({
      completed: '已完成', failed: '已失败', timed_out: '已记录超时', cancelled: '已记录取消',
      unknown: '执行结果未知', unrecorded: '尚无回执',
    })[osExecutionReceipt.status] ?? '待核对'}{osExecutionReceipt.createdAt && ` · ${formatDate(osExecutionReceipt.createdAt)}`}。资源回收仍待独立证据。</p>}
    {preflight.reason && <p><b>待处理</b> · {reason}</p>}
    <details><summary>平台与证据详情</summary>
      <p>基础工作台随 DSH 运行。Windows、macOS 和 Linux 的最低版本需按各平台实机核对。</p>
      {currentIsolationBackend?.kind === 'mxc-candidate'
        && <p>此版本的固定 MXC 入口面向 Windows x64。{currentIsolationBackend.matchesHost === false
          ? '当前主机与该入口的平台或架构不匹配。' : '实际适用性由当前任务的验证证据决定。'}</p>}
      {taskScope?.permissionRequestId && <p>权限请求 <code>{taskScope.permissionRequestId}</code> · 执行器 {taskScope.runnerId}</p>}
      {additionalActions?.pendingPermissionRequestIds?.length > 0 && <p>其他待核对范围 {additionalActions.pendingPermissionRequestIds.join('、')}</p>}
      {isolation?.backendId && <p>隔离后端 {isolation.backendId} · 版本 {isolation.backendVersion ?? '未核对'}</p>}
      {isolation?.minimumVersion && <p>最低版本 {isolation.minimumVersion}</p>}
      {isolation?.expiresAt && <p>证据有效至 {formatDate(isolation.expiresAt)}</p>}
      {isolation?.evidenceRef && <p>证据来源 <code>{isolation.evidenceRef}</code></p>}
      {preflight.reason && <code>{preflight.reason}</code>}
    </details>
  </>;
}

export function TaskDelegationBudgetPanel({ adapter, handoff }) {
  const execution = handoff.execution;
  const modelSelection = JSON.stringify(execution?.modelSelection);
  const scope = useMemo(() => ({ adapter, handoffId: handoff.id }), [
    adapter, handoff.id, handoff.agentId, execution?.status, execution?.sessionId, execution?.requestId, modelSelection,
  ]);
  const [read, setRead] = useState(null);
  const [maximum, setMaximum] = useState('1');
  const [hours, setHours] = useState('1');
  const inFlight = useRef(null);
  const observation = read?.scope === scope ? read : null;
  const grant = observation?.grant;
  const previous = observation?.previous ?? [];
  const busy = !observation || observation.pending;
  const refresh = useCallback(async (action) => {
    if (inFlight.current?.scope === scope) return;
    const token = { scope };
    inFlight.current = token;
    setRead({ scope, pending: true });
    let error;
    if (action) {
      try { await action(); } catch (reason) { error = messageOf(reason); }
    }
    if (inFlight.current !== token) return;
    try {
      const value = typeof scope.adapter.getTaskDelegationBudgetOverview === 'function'
        ? await scope.adapter.getTaskDelegationBudgetOverview(scope.handoffId)
        : { current: await scope.adapter.getTaskDelegationBudget(scope.handoffId), previous: [] };
      if (inFlight.current === token) setRead({ scope, grant: value.current ?? null, previous: value.previous, error });
    } catch (reason) {
      if (inFlight.current === token) setRead({ scope, error: error || messageOf(reason) });
    } finally {
      if (inFlight.current === token) inFlight.current = null;
    }
  }, [scope]);
  useEffect(() => {
    void refresh();
    return () => {
      if (inFlight.current?.scope === scope) inFlight.current = null;
    };
  }, [refresh, scope]);
  const issue = () => refresh(() => adapter.issueTaskDelegationBudget({
    handoffId: handoff.id, maxDelegations: Number(maximum), expiresAt: Date.now() + Number(hours) * 60 * 60 * 1000,
  }));
  const revoke = () => refresh(() => adapter.revokeTaskDelegationBudget({ handoffId: handoff.id, grantId: grant.grantId }));
  const statusLabels = { active: '已授权', stale: '绑定已变化', expired: '已过期', revoked: '已撤回' };
  const statusLabel = busy ? '正在核对' : grant === undefined ? '状态待核对' : grant ? statusLabels[grant.status] : '未授权';
  const counts = (value) => value.receiptCounts && <p>处理中 {value.receiptCounts.inProgress} · 已结束 {value.receiptCounts.finished} · 结果待核对 {value.receiptCounts.unconfirmed}</p>;
  return <details className="team-workflow-details">
    <summary>本任务临时子代理额度：{statusLabel}</summary>
    <p>默认不允许创建子代理。此额度仅限制本任务子代理次数，不授权模型费用、项目文件、终端、网络或系统隔离能力。</p>
    {grant && <>
      <p>已占用 {grant.usedDelegations}/{grant.maxDelegations} · 到期 {formatDate(grant.expiresAt)} · 签发时会话 {grant.parentSessionId} / 请求 {grant.parentRequestId}</p>
      {counts(grant)}
    </>}
    {previous.length > 0 && <details>
      <summary>历史额度（{previous.length}）</summary>
      <ul>{previous.map((item) => <li key={item.grantId}>
        <p>签发 {formatDate(item.createdAt)} · 撤回或替换 {formatDate(item.revokedAt)} · 已占用 {item.usedDelegations}/{item.maxDelegations}</p>
        {counts(item)}
      </li>)}</ul>
    </details>}
    {execution?.status === 'running' && <><label>最多子代理次数<input type="number" min="1" max="20" value={maximum} onChange={(event) => setMaximum(event.target.value)} disabled={busy} /></label>
      <label>有效小时数<input type="number" min="1" max="720" value={hours} onChange={(event) => setHours(event.target.value)} disabled={busy} /></label>
      <button className="button" type="button" onClick={issue} disabled={busy || grant === undefined || !Number.isSafeInteger(Number(maximum)) || Number(maximum) < 1 || Number(maximum) > 20 || !Number.isSafeInteger(Number(hours)) || Number(hours) < 1 || Number(hours) > 720}>授权此任务</button>
      {grant?.status === 'active' && <button className="button" type="button" onClick={revoke} disabled={busy}>撤回</button>}
    </>}
    {(grant || previous.length > 0 || (!busy && grant === undefined)) && <button className="button" type="button" onClick={() => refresh()}>重新读取额度</button>}
    {observation?.error && <p role="alert">额度状态操作失败：{observation.error}</p>}
    <small>同一任务由同一员工使用原模型继续时，剩余额度可沿用。每次委派仍须匹配当前会话和请求，并通过隔离与模型授权校验。</small>
  </details>;
}

function AgentSessionUsageDetails({ handoff, usages }) {
  const items = handoff.agentSessionUsage === undefined ? usages.filter((item) => item.taskId === handoff.id)
    : handoff.agentSessionUsage ? [handoff.agentSessionUsage] : [];
  if (!items.length) return null;
  return <details className="team-workflow-details">
    <summary>本任务当前会话记录（{items.length}）</summary>
    {items.map((item) => <p key={`${item.sessionId}:${item.requestId}`}>
      {item.employeeId} · {item.sessionId} · {item.sessionStatus === 'created' ? '已创建会话' : '仅分配ID，创建未确认'} · {item.status} · 请求 {item.requestId}
      {item.modelSelection ? ` · ${item.modelSelection.source === 'dsh-default' ? 'DSH 默认模型' : 'Agent 覆盖'}${item.modelSelection.selection ? `：${item.modelSelection.selection.provider}/${item.modelSelection.selection.model}` : ''}` : ' · 模型选择未记录'}
    </p>)}
    <small>只展示当前可核对的任务绑定，不代表完整会话历史；不包含提示词、结果或档案正文。</small>
  </details>;
}

function LocalTextExecutionPanel({ adapter, handoff, busy, onAction }) {
  const [opened, setOpened] = useState(false);
  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [requestNonce, setRequestNonce] = useState(0);
  const sequence = useRef(0);
  useEffect(() => {
    if (!opened) return undefined;
    const request = ++sequence.current;
    setLoading(true); setInfo(null); setError(''); setConfirmed(false);
    adapter.getLocalTextExecutionInfo(handoff.id).then((value) => {
      if (request === sequence.current) setInfo(value ?? null);
    }).catch((reason) => {
      if (request === sequence.current) setError(messageOf(reason));
    }).finally(() => { if (request === sequence.current) setLoading(false); });
    return () => { if (request === sequence.current) sequence.current += 1; };
  }, [adapter, handoff.id, opened, requestNonce]);
  const terminal = ['completed', 'failed', 'cancelled'].includes(handoff.execution?.status);
  const act = async (method, input, success) => {
    setError('');
    const result = await onAction(method, input, success);
    if (result.ok) {
      setConfirmed(false);
      setRequestNonce((old) => old + 1);
    } else {
      setError('操作未成功；请查看工作台提示。复核状态已重置，执行信息将重新读取。');
      setConfirmed(false);
      setRequestNonce((old) => old + 1);
    }
  };
  return <details className="team-workflow-details local-text-execution" onToggle={(event) => { if (event.target === event.currentTarget && event.currentTarget.open) setOpened(true); }}>
    <summary>本机文本模型执行</summary>
    {loading ? <p role="status">正在读取本机模型能力…</p> : error && !info ? <p role="alert">读取模型能力失败：{error}</p> : <>
      <p>本机文本模型会收到下方列出的任务文本和 Agent 指令；它没有工具或档案访问能力。</p>
      {info?.modelId && <p>模型：{info.providerId ?? '本机文本模型'} · {info.modelId}{info.available !== true ? '（当前不可用，历史记录保留原模型）' : ''}</p>}
      {info?.available !== true && <p className="execution-isolation-note">本机文本模型当前不可用。{info?.configError ? '请检查本机模型配置后再试。' : ''}</p>}
      {info?.held === true && <p className="execution-isolation-note">此任务执行类型为“{({ archive_read: '读取档案', file_write: '写入文件', external_send: '外部发送', publish: '发布', terminal: '终端命令', spend: '资金操作', change_permissions: '修改权限', change_direction: '变更方向' })[info.executionKind] ?? info.executionKind}”；当前流程将其保留待办，尚未发送或执行。</p>}
      <p><b>任务状态：</b>{executionStatusText(handoff.execution?.status, handoff)}</p>
      {completedResultForHandoff(handoff)?.summary && <div className="execution-result"><p><b>文本结果：</b>{completedResultForHandoff(handoff).summary}</p></div>}
      {info?.available === true && info.eligible === true && info.started !== true && <>
        <label>将要发送的冻结任务文本<textarea aria-label="待发送的冻结任务文本" readOnly rows={3} value={handoff.goal} /></label>
        {info.instructions && <label>将要发送的 Agent 当前保存指令<textarea aria-label="待发送的 Agent 指令" readOnly rows={5} value={info.instructions} /></label>}
        <label><input type="checkbox" disabled={busy} checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />我已检查并确认将冻结任务文本{info.instructions ? '和 Agent 指令' : ''}发送给模型 {info.modelId}</label>
        <button className="button button-primary" type="button" disabled={busy || !confirmed} onClick={() => act('startLocalTextExecution', { handoffId: handoff.id, reviewedText: handoff.goal, reviewedModelId: info.modelId, ...(info.reviewedInstructionsHash ? { reviewedInstructionsHash: info.reviewedInstructionsHash } : {}) }, '已提交本机文本执行请求')}>开始本机文本执行</button>
      </>}
      {info?.started === true && !terminal && <button className="button" type="button" disabled={busy} onClick={() => act('refreshLocalTextExecution', { handoffId: handoff.id }, '本机文本执行状态已刷新')}>刷新执行状态</button>}
      {info?.available === true && info.eligible !== true && info.started !== true && <p className="note">此任务当前不符合本机执行条件，未发送请求。</p>}
    </>}
    {error && info && <p role="alert">{error}</p>}
  </details>;
}

function formatExecutionStatus(status, handoff) {
  if (status === MANUAL_DELIVERY_STATUS) return MANUAL_DELIVERY_LABEL;
  if (isUnstartedHandoffExecution(handoff)) return ({ pending: '待启动', queued: '排队中', queued_paused: '排队已暂停' })[status] ?? '待启动';
  if (handoff?.execution?.slotParkStatus === 'parked-awaiting-governance' || handoff?.execution?.slotPark?.status === 'parked') return '已让出执行槽，等待档案治理';
  if (status === 'interrupted') return '中断，状态待核实';
  return ({ pending: '待手动执行', queued: '排队等待', queued_paused: '排队已暂停', cancelled: '已撤回', starting: '创建会话中', running: '执行中', completed: '已完成', failed: '失败', interrupted: '中断，可刷新' })[status] ?? status;
}

function reviewSubmissionBindsResult(saved, { input, sessionId, request }) {
  if (!saved?.id || !saved.createdAt || saved.resultBinding === 'stale'
    || !['pending_review', 'pending_user', 'accepted', 'rejected'].includes(saved.status)) return false;
  if (request) {
    return reviewDecisionBindingMatches(saved, request) && saved.rationale === request.rationale
      && (saved.authorizationRef ?? null) === (request.authorizationRef ?? null);
  }
  return saved.handoffId === input.handoffId && saved.sessionId === sessionId && saved.resultDigest === input.expectedResultDigest;
}

function matchesReviewSubmission(saved, { kind, input }) {
  if (kind === 'escalate') {
    return saved.originalRisk === 'ordinary' && Boolean(saved.escalatedAt) && saved.risk === input.risk
      && saved.escalationReason === input.rationale && ['pending_user', 'accepted', 'rejected'].includes(saved.status);
  }
  if (kind === 'sign') {
    return saved.risk === 'ordinary' && saved.decidedBy === 'independent' && Boolean(saved.decidedAt)
      && saved.status === (input.decision === 'accept' ? 'accepted' : 'rejected') && saved.reviewerId === input.reviewerId
      && saved.reviewEvidence === input.evidence && saved.reviewSignature === input.signature
      && /^[a-f0-9]{64}$/u.test(saved.reviewerKeyFingerprint ?? '');
  }
  return (saved.originalRisk ?? saved.risk) === input.risk && saved.rationale === input.rationale
    && (saved.authorizationRef ?? null) === input.authorizationRef;
}

function reviewDecisionBindingMatches(saved, request) {
  return Boolean(request.sessionId && request.resultDigest) && saved?.id === request.id && saved.handoffId === request.handoffId
    && saved.sessionId === request.sessionId && saved.resultDigest === request.resultDigest
    && saved.resultBinding !== 'stale';
}

function matchesReviewDecision(saved, request, input) {
  return reviewDecisionBindingMatches(saved, request) && saved.decidedBy === 'owner' && Boolean(saved.decidedAt)
    && saved.status === (input.decision === 'accept' ? 'accepted' : 'rejected') && saved.reason === input.reason;
}

function isStaleReviewError(reason) {
  return /\b(?:review-result-stale|review-handoff-not-completed)\b/u.test(messageOf(reason));
}

function mergeReviewRequest(records, saved) {
  return [...records.filter((item) => item.id !== saved.id && !(item.handoffId === saved.handoffId && item.sessionId === saved.sessionId && item.resultDigest === saved.resultDigest)), saved];
}

function mergeTaskHistoryRecords(records, readback, taskId) {
  return [...records.filter(record => record.handoffId !== taskId), ...readback]
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
}

const NATIVE_START_PRECHECK_FAILURES = new Set([
  'manual-workflow-file-executor-workspace-required', 'manual-workflow-file-review-workspace-required',
  'manual-workflow-file-review-source-unavailable', 'manual-workflow-file-review-report-changed',
  'native-retry-new-session-choice-required', 'native-text-host-controls-not-ready', 'workbench-update-maintenance-active',
  'workbench-start-database-busy',
]);

function matchesQueueTask(source, latest) {
  if (!latest || latest.id !== source.id || latest.requestId !== source.requestId
    || latest.cardId !== source.cardId || latest.agentId !== source.agentId || !latest.snapshot?.agent) return false;
  const execution = latest.execution;
  if (execution?.status === 'pending') return !execution.queue && isUnstartedHandoffExecution(latest);
  return ['queued', 'queued_paused', 'starting', 'running', 'interrupted', 'completed', 'failed', 'cancelled'].includes(execution?.status);
}

function mergeHandoff(records, saved) {
  return records.some((item) => item.id === saved.id)
    ? records.map((item) => item.id === saved.id ? saved : item)
    : [saved, ...records];
}

function mergeHandoffLists(records, latest) {
  const merged = new Map(latest.map((item) => [item.id, item]));
  for (const item of records) if (!merged.has(item.id)) merged.set(item.id, item);
  return [...merged.values()];
}

function mergeTopicCandidates(records, saved) {
  const merged = new Map(records.map((item) => [item.id, item]));
  for (const item of saved) merged.set(item.id, item);
  return [...merged.values()].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
}

function mergeModelTrialPreparations(records, saved) {
  const byId = new Map(records.map((item) => [item.id, item]));
  for (const item of saved) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
