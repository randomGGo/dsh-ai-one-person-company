import { GITHUB_UPGRADE_STATUS } from '../shared/github-upgrade.mjs';
import { nativeTextAuthorizationStatus } from './actions.mjs';
import { summarizeTaskFailure } from './task-failure-summary.mjs';
import { taskQueuePauseReason } from './task-recovery-model.mjs';
import { canShowActiveWorkflowStep, isIdleTaskExecution, MANUAL_DELIVERY_LABEL, MANUAL_DELIVERY_STATUS } from '../shared/active-workflow-step.mjs';
import { isUnstartedHandoffExecution } from '../shared/execution-permissions.mjs';
import { taskQueueRequestedAt } from '../shared/task-telemetry.mjs';
import { workflowExecutionActivity, workflowReviewActivity, workflowStepActions } from '../shared/workflow-activity.mjs';
import { canAssignCardAgent } from '../shared/saved-goal.mjs';

export { activeWorkflowStepLabel, workflowExecutionActivity, workflowReviewActivity } from '../shared/workflow-activity.mjs';
export { canAssignCardAgent };

const OVERVIEW_VIEW_PREFERENCE = 'dsh-workbench-overview-view-v1';
const OVERVIEW_VIEWS = new Set(['graph', 'list', 'projects']);
export function readOverviewView(storage) {
  try {
    const value = (storage ?? globalThis.localStorage)?.getItem(OVERVIEW_VIEW_PREFERENCE);
    return OVERVIEW_VIEWS.has(value) ? value : 'graph';
  } catch { return 'graph'; }
}
export function saveOverviewView(view, storage) {
  if (!OVERVIEW_VIEWS.has(view)) return;
  try { (storage ?? globalThis.localStorage)?.setItem(OVERVIEW_VIEW_PREFERENCE, view); } catch { /* preference is optional */ }
}

export const WORKSPACE_TABS = [
  { id: 'overview', label: '总览' },
  { id: 'todo', label: '待办' },
  { id: 'agentSettings', label: 'Agent 设置' },
  { id: 'aiWork', label: '工作台设置' },
];

export const WORKSPACE_TAB_HINTS = {
  overview: '业务卡片与项目状态',
  todo: '决策与任务跟进',
  agentSettings: '成员职责与岗位',
  aiWork: '档案、调度与版本',
  devAcceptance: '合成检查与草稿',
};

export const DEV_ACCEPTANCE_TAB = { id: 'devAcceptance', label: '开发验收' };

export const TASK_GROUPS = [
  { id: 'workflow-followup', label: '工作流待跟进', statuses: ['workflow_followup'] },
  { id: 'pending', label: '待启动', statuses: ['pending'] },
  { id: 'paused', label: '排队已暂停', statuses: ['queued_paused'] },
  { id: 'interrupted', label: '中断待跟进', statuses: ['interrupted'] },
  { id: 'failed', label: '执行失败', statuses: ['failed'] },
  { id: 'queued', label: '排队中', statuses: ['queued'] },
  { id: 'active', label: '正在执行', statuses: ['starting', 'running'] },
  { id: 'awaiting-acceptance', label: '成果待验收', statuses: ['awaiting_acceptance'] },
  { id: 'completed', label: '已完成', statuses: ['completed', MANUAL_DELIVERY_STATUS] },
  { id: 'cancelled', label: '已撤回', statuses: ['cancelled'] },
];

export const TODO_STATUSES = new Set(['workflow_followup', 'pending', 'queued_paused', 'interrupted', 'failed']);

export function taskGoalText(task, displayGoals) {
  return displayGoals?.get(task?.id) ?? (typeof task?.goal === 'string' ? task.goal : '');
}

export function taskGoalPreview(goal) {
  const firstLine = goal.split(/\r?\n/u, 1)[0].trim();
  const characters = Array.from(firstLine);
  const limit = 64;
  return firstLine === goal && characters.length <= limit ? goal : `${characters.slice(0, limit).join('').trimEnd()}…`;
}

export function taskSearchMatchExcerpt(text, needle) {
  if (!needle || typeof text !== 'string') return '';
  const folded = text.toLocaleLowerCase();
  const matchAt = folded.indexOf(needle);
  if (matchAt < 0) return '';
  let offset = matchAt;
  if (folded.length !== text.length) {
    // Case folding can expand a character. Map the hit back to the displayed text.
    offset = 0;
    let foldedLength = 0;
    for (const character of text) {
      foldedLength += character.toLocaleLowerCase().length;
      if (foldedLength > matchAt) break;
      offset += character.length;
    }
  }
  const start = Math.max(0, offset - 10);
  const end = Math.min(text.length, offset + 58);
  const excerpt = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '').replace(/\s+/gu, ' ').trim();
  return `${start ? '…' : ''}${excerpt}${end < text.length ? '…' : ''}`;
}

export function describeCardAssignee(card, agent) {
  if (!card.responsibleAgentId) return { state: 'unassigned', label: '待分配 Agent' };
  if (!agent) return { state: 'missing', label: '原负责人不可用' };
  if (agent.status !== 'enabled') return { state: 'disabled', label: `${agent.name}（已停用）` };
  if (!canAssignCardAgent(agent, card.projectName)) return { state: 'outside-project', label: `${agent.name}（不属于本项目）` };
  return { state: 'assigned', label: agent.name };
}

export function cardSelectionContexts(cards, { showProject = false } = {}) {
  const titleCounts = new Map();
  const cardsByPlace = new Map();
  const placeKey = (card) => JSON.stringify([card.title, card.projectName || '', card.groupName || '']);
  for (const card of cards) {
    titleCounts.set(card.title, (titleCounts.get(card.title) ?? 0) + 1);
    const key = placeKey(card);
    if (!cardsByPlace.has(key)) cardsByPlace.set(key, []);
    cardsByPlace.get(key).push(card.id);
  }
  return new Map(cards.map((card) => {
    const sameTitle = titleCounts.get(card.title) > 1;
    const samePlace = cardsByPlace.get(placeKey(card));
    let number = '';
    if (samePlace.length > 1) {
      const suffix = card.id.slice(-8);
      const suffixIsUsed = samePlace.some((id) => id !== card.id && id.endsWith(suffix));
      number = suffixIsUsed ? `卡片编号 ${card.id}` : `卡片编号末尾 ${suffix}`;
    }
    return [card.id, [
      (showProject || sameTitle) && (card.projectName || (sameTitle ? '未归属项目' : '')),
      sameTitle && card.groupName,
      number,
    ].filter(Boolean).join(' · ')];
  }));
}

export function cardsForSearch(cards, agents, query = '') {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...cards];
  const numberPrefix = /^卡片编号(末尾)?(?:\s*[:：]\s*|\s+|$)/u.exec(needle);
  if (numberPrefix) {
    const number = needle.slice(numberPrefix[0].length);
    if (!number) return [];
    return cards.filter((card) => {
      const id = card.id.toLocaleLowerCase();
      return (numberPrefix[1] ? id.slice(-8) : id) === number;
    });
  }
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  return cards.filter((card) => {
    const id = card.id.toLocaleLowerCase();
    if (id === needle || id.slice(-8) === needle) return true;
    const { label: owner } = describeCardAssignee(card, agentById.get(card.responsibleAgentId));
    return `${card.title ?? ''} ${card.projectName || '未归属项目'} ${card.groupName || '未分组'} ${owner}`.toLocaleLowerCase().includes(needle);
  });
}

export function isIdleWorkflowRoot(handoff, isWorkflowRoot) {
  return isWorkflowRoot && isIdleTaskExecution(handoff.execution);
}

function canShowWorkflowAcceptance(handoff) {
  return handoff.execution?.status === 'completed' || isIdleWorkflowRoot(handoff, true);
}

export function taskDisplayStatus(handoff, completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask) {
  if (!handoff) return undefined;
  if (handoff.githubUpgradeStatus) return handoff.githubUpgradeStatus === 'pending' ? 'awaiting_acceptance'
    : handoff.githubUpgradeStatus === 'returned' ? 'workflow_followup' : 'completed';
  if (pendingDeliveryIds?.has(handoff.id) && canShowWorkflowAcceptance(handoff)) return 'awaiting_acceptance';
  if (isIdleWorkflowRoot(handoff, completedWorkflowIds?.has(handoff.id))) return 'completed';
  if (canShowActiveWorkflowStep(handoff) && activeWorkflowByTask?.has(handoff.id)) return 'workflow_followup';
  return handoff.execution?.status;
}

export function tasksForGroups(handoffs, groups = TASK_GROUPS, completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask, reviewByTask) {
  const result = groups.map((group) => ({ ...group, items: [] }));
  const groupsByStatus = new Map();
  for (const group of result) {
    for (const status of new Set(group.statuses)) {
      if (!groupsByStatus.has(status)) groupsByStatus.set(status, []);
      groupsByStatus.get(status).push(group);
    }
  }
  for (const item of handoffs) {
    const status = taskDisplayStatus(item, completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask);
    const review = status === 'completed' && item.snapshot?.purpose !== 'query' && !completedWorkflowIds?.has(item.id)
      ? reviewByTask?.get(item.id) : null;
    const awaitingReview = review?.status === 'pending_review' || review?.status === 'pending_user';
    const groupStatus = awaitingReview ? 'awaiting_acceptance' : status;
    for (const group of groupsByStatus.get(groupStatus) ?? []) group.items.push(item);
  }
  return result;
}

const TASK_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function parseTaskNumberQuery(query) {
  const text = query.trim();
  const suffixLabel = text.match(/^(?:任务)?编号末尾(?:\s*[:：]\s*|\s+)/u);
  if (suffixLabel) {
    const suffix = text.slice(suffixLabel[0].length);
    return { kind: 'suffix', value: /^[0-9A-Za-z_-]{1,8}$/.test(suffix) ? suffix.toLowerCase() : null };
  }
  const label = text.match(/^(?:任务编号\s*[:：]\s*|编号(?:\s*[:：]\s*|\s+))/u);
  if (!label) return TASK_UUID.test(text) ? { kind: 'full', value: text.toLowerCase() } : null;
  const id = text.slice(label[0].length);
  if (!/^[0-9A-Za-z_-]{1,80}$/.test(id)) return { kind: 'full', value: null };
  return { kind: 'full', value: TASK_UUID.test(id) ? id.toLowerCase() : id };
}

export function matchesTaskNumber(lookup, id) {
  if (!lookup?.value) return false;
  return lookup.kind === 'suffix' ? id.toLowerCase().endsWith(lookup.value) : id === lookup.value;
}

function completedTaskSummary(task, summaries) {
  if (task.execution?.status !== 'completed') return null;
  const result = task.execution.result;
  return result?.summaryTruncated ? summaries?.get(task.id) ?? result.summary : result?.summary;
}

export function completedTaskSummaryExcerpt(task, needle, summaries) {
  return taskSearchMatchExcerpt(completedTaskSummary(task, summaries), needle);
}

export function createTodoSearchMatcher(cards, summaries, displayGoals) {
  const cardById = new Map(cards.map((card) => [card.id, card]));
  const normalized = new WeakMap();
  return (task, needle) => {
    let fields = normalized.get(task);
    if (!fields) {
      const card = cardById.get(task.cardId);
      const frozenCard = task.snapshot?.card;
      const frozenAgent = task.snapshot?.agent;
      const context = `${task.id ?? ''} ${taskGoalText(task, displayGoals)} ${card?.title ?? ''} ${card?.projectName ?? ''} ${frozenCard?.title ?? ''} ${frozenCard?.projectName ?? ''} ${frozenAgent?.name ?? ''}`;
      fields = { context: context.toLocaleLowerCase(), summary: null };
      normalized.set(task, fields);
    }
    if (fields.context.includes(needle)) return true;
    if (fields.summary === null) {
      const summary = completedTaskSummary(task, summaries);
      fields.summary = typeof summary === 'string' ? summary.toLocaleLowerCase() : '';
    }
    return fields.summary.includes(needle);
  };
}

export const RECENT_TODO_LIMIT = 8;

export function recentTodoTasks(handoffs) {
  return handoffs.map((item) => ({ item, time: taskTime(item) }))
    .sort((a, b) => b.time - a.time).slice(0, RECENT_TODO_LIMIT).map(({ item }) => item);
}

export function filterTodoGroups(handoffs, cards, filter = 'followUp', query = '', activityById = new Map(), groupedTasks, recentTasks, matchesTask) {
  const lookup = parseTaskNumberQuery(query);
  if (lookup) {
    if (!lookup.value) return [];
    if (lookup.kind === 'suffix') {
      const items = handoffs.filter(item => matchesTaskNumber(lookup, item.id));
      return items.length ? [{ id: 'task-number', label: '按编号末尾匹配', items }] : [];
    }
    const task = handoffs.find(item => item.id === lookup.value);
    return task ? [{ id: 'task-number', label: '按任务编号匹配', items: [task] }] : [];
  }
  const customGroup = filter === 'recent'
    ? [{ id: 'recent', label: '最近交办', statuses: [], items: recentTasks ?? recentTodoTasks(handoffs) }]
    : filter === 'waiting' ? [{ id: 'waiting', label: '等待处理', items: handoffs.filter((item) => activityById.get(item.id)?.waiting) }] : null;
  const groups = customGroup ?? groupedTasks ?? tasksForGroups(handoffs);
  const visibleGroups = customGroup || filter === 'all' ? groups : filter === 'followUp'
    ? groups.filter((group) => group.statuses.some((status) => TODO_STATUSES.has(status)))
    : groups.filter((group) => group.id === filter);
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return visibleGroups.filter((group) => group.items.length > 0);
  const matches = matchesTask ?? createTodoSearchMatcher(cards);
  return visibleGroups.map((group) => ({
    ...group,
    items: group.items.filter((item) => matches(item, needle)),
  })).filter((group) => group.items.length > 0);
}

const workflowWaitActions = {
  'waiting-finalization': ['本轮正在收尾', '待本轮收尾后核对结果', 'Host'],
  'waiting-user': ['待用户决定', '打开工作流查看可选决定', '你'],
  'waiting-external': ['等待外部条件', '核实外部条件，再到工作流答复', '你'],
  'result-unknown': ['结果待核对', '核对来源任务记录后再决定是否续作', '你'],
  'controlled-wait': ['暂停待核对', '核对原任务的终态及续作条件', '你'],
  'binding-review': ['待核对原确认', '核对原任务、所属轮次和授权', '你'],
  failed: ['来源任务失败', '查看来源任务记录并决定后续处理', '你'],
  cancelled: ['来源任务已取消', '查看来源任务及已保存结果', '你'],
};

const executionActions = {
  pending: ['待启动', '查看启动条件和授权', '你'],
  queued: ['已排队', '等待系统领取任务', '系统'],
  queued_paused: ['排队已暂停', '核对暂停原因和可用操作。', '你'],
  starting: ['正在启动', '等待 Host 确认启动结果'],
  running: ['正在执行', '查看任务进度'],
  interrupted: ['中断，结果待核对', '核对原会话和已保存结果后再决定是否续作', '你'],
  failed: ['执行失败', null, '你'],
};

const observedQueueActions = {
  'worker-slot-full': { reason: '上次调度检查时，执行名额已满。', next: '等待名额释放后刷新任务状态。' },
  'native-not-ready': { reason: '上次调度检查时，DSH 本机执行条件尚未就绪。', next: '核对本机执行环境，再刷新任务状态。' },
};

export function matchingQueueWait(handoff, observation) {
  const execution = handoff.execution;
  if (!observation || execution?.status !== 'queued' || execution.queue?.state !== 'queued'
    || observation.handoffId !== handoff.id || !Number.isSafeInteger(observation.queueSeq)
    || observation.queueSeq !== execution.queue.seq || !Object.hasOwn(observedQueueActions, observation.reason)) return null;
  const requestedAt = taskQueueRequestedAt(execution);
  const requestedTime = typeof requestedAt === 'string' ? Date.parse(requestedAt) : NaN;
  const checkedTime = typeof observation.checkedAt === 'string' ? Date.parse(observation.checkedAt) : NaN;
  return observation.requestedAt === requestedAt && Number.isFinite(requestedTime)
    && Number.isFinite(checkedTime) && checkedTime >= requestedTime ? observation : null;
}

export function todoActionMatchesTask(action, handoff) {
  return Boolean(action && handoff && action.handoffId === handoff.id && (!action.requestId || action.requestId === handoff.execution?.requestId)
    && (!action.sessionId || action.sessionId === handoff.execution?.sessionId));
}

export function workflowDecisionAppliesToTask(decision, handoff) {
  return decision.rootHandoffId === handoff.id || todoActionMatchesTask(decision, handoff);
}

export function ceoAuthorizationPending(target) {
  return Boolean(!target?.ceoContinuationIssued && (target?.ceoWorkspaceRequired || target?.ceoBudgetRequired));
}

export function describeTodoActivity(handoff, { decision, review, proposal, permission, authorization, deliveries = [], completedWorkflowIds, completedDelivery, activeStep, ceoTarget, executionQueueWait, arrangeSavedAssignment = false, attributionHistory = false } = {}) {
  const execution = handoff.execution ?? {};
  if (handoff.githubUpgradeStatus) {
    const status = handoff.githubUpgradeStatus;
    return { label: GITHUB_UPGRADE_STATUS[status], recentAt: execution.completedAt ?? handoff.createdAt,
      next: status === 'pending' ? '打开升级验收单并签收或退回' : '查看升级验收单',
      location: '原任务验收单', responsible: status === 'pending' ? '你' : null, waiting: status === 'pending' };
  }
  const activityTimes = [decision?.conditionReceipt?.checkedAt, decision?.updatedAt, review?.escalatedAt, review?.createdAt, execution.slotPark?.updatedAt,
    permission?.createdAt, ...deliveries.map(item => item.reviewedAt), completedDelivery?.acceptedAt, execution.completedAt, execution.telemetry?.firstVisibleAt, execution.telemetry?.requestStartedAt,
    execution.startedAt, execution.queue?.requestedAt, handoff.createdAt];
  let recentAt = null;
  let recentTime = -Infinity;
  for (const value of activityTimes) {
    if (value == null) continue;
    const time = Date.parse(value);
    if (time > recentTime) {
      recentTime = time;
      recentAt = value;
    }
  }
  const location = completedDelivery?.acceptedAt && recentAt === completedDelivery.acceptedAt ? '终验回执'
    : proposal ? '本机动作' : execution.sessionKind === 'local-text' ? '本机文本会话'
    : execution.sessionKind === 'archive-summary' ? '本机档案摘要会话'
      : (execution.modelSelection || execution.hasModelSelection === true) && execution.sessionId ? '本机 DSH 会话' : '执行位置未记录';
  const context = { recentAt, location };
  const describe = ([label, next, defaultResponsible], { reason = null, waiting = true, nextAction, responsible = defaultResponsible } = {}) =>
    ({ ...context, label, reason, next, responsible, waiting, nextAction });
  const taskAction = (label, section) => ({ handoffId: handoff.id, label, ...(section && { section }) });
  const acceptanceLabel = completedDelivery && (completedDelivery.attempt
    ? `已接受第 ${completedDelivery.attempt} 轮`
    : `已终验 ${completedDelivery.acceptedSteps}/${completedDelivery.totalSteps} 个步骤`);

  if (execution.status === MANUAL_DELIVERY_STATUS) {
    return describe([MANUAL_DELIVERY_LABEL, '从主任务查看成果与终验回执。'], { waiting: false });
  }
  if (decision) {
    const waitState = decision.controlledWaitSourceValid === true ? 'controlled-wait'
      : decision.waitState === 'waiting-user' && decision.answerReady !== true ? 'result-unknown' : decision.waitState;
    const openRoot = ['waiting-user', 'waiting-external', 'binding-review'].includes(waitState);
    return describe(workflowWaitActions[waitState] ?? workflowWaitActions['result-unknown'], {
      reason: [...new Set([decision.blockedReason, decision.question].filter(Boolean))].join(' · '),
      nextAction: openRoot ? { handoffId: decision.rootHandoffId,
        label: waitState === 'binding-review' ? '打开工作流核对' : '打开工作流', section: 'workflow' }
        : { handoffId: decision.handoffId, requestId: decision.requestId, sessionId: decision.sessionId,
          label: waitState === 'controlled-wait' ? '打开来源任务并核对续作' : '打开来源任务', section: 'recovery' },
    });
  }
  if (proposal?.status === 'unknown') return describe(['本机动作结果待核对', '查看本机动作的执行记录', '你'], { nextAction: taskAction('核对本机动作') });
  if (proposal?.status === 'proposed') return describe(['等待批准', '打开任务核对本机动作及批准范围', '你'], { nextAction: taskAction('查看本机动作') });
  if (proposal?.status === 'approved') return describe(['已批准，等待启动', '打开任务核对授权仍有效后启动', '你'], { nextAction: taskAction('查看本机动作') });
  if (review?.status === 'pending_review') return describe(['待独立复核', '打开验收请求查看复核要求', '独立复核人'],
    { reason: review.rationale ?? review.reason, nextAction: taskAction('查看复核要求', 'review') });
  if (review?.status === 'pending_user') return describe(['待用户决定', '打开验收请求处理决定', '你'],
    { reason: review.escalationReason ?? review.rationale ?? review.reason, nextAction: taskAction('查看验收请求', 'review') });
  if (deliveries.length) {
    const activity = describe(['待用户终验', '打开交付详情核对并确认', '你'],
      { reason: deliveries.length === 1 ? deliveries[0].stepTitle : `${deliveries.length} 个步骤待终验`,
        nextAction: { ...taskAction('查看待终验任务'), section: 'workflow', deliveries } });
    return canShowWorkflowAcceptance(handoff) ? { ...activity, displayStatus: 'awaiting_acceptance' } : activity;
  }
  if (isIdleWorkflowRoot(handoff, completedWorkflowIds?.has(handoff.id))) {
    return { ...context, label: '工作流已完成', next: '查看交付与终验回执', displayStatus: 'completed', acceptanceLabel };
  }
  const stepAction = canShowActiveWorkflowStep(handoff) && activeStep && workflowStepActions[activeStep.status];
  if (stepAction) {
    if (activeStep.status === 'planned' && ceoTarget?.handoffId === handoff.id && ceoAuthorizationPending(ceoTarget)) {
      const workspaceRequired = ceoTarget.ceoWorkspaceRequired;
      const label = workspaceRequired ? '待工作区授权' : '待追加执行授权';
      const button = workspaceRequired ? '查看工作区授权' : '查看追加授权';
      const next = workspaceRequired ? '选择 DSH 工作区并确认授权。' : '核对本次执行范围并确认。';
      return { ...describe([label, next, '你'], { reason: activeStep.title,
        nextAction: { ...taskAction(button, 'workflow'), kind: 'workflow-authorization' } }),
      displayStatus: 'workflow_followup', recentAt: activeStep.recordedAt ?? null };
    }
    const [label, next, button] = stepAction;
    const reviewProgress = activeStep.status === 'submitted' ? activeStep.reviewProgress : null;
    if (reviewProgress) {
      const deliveryRound = activeStep.attempt ? `第 ${activeStep.attempt} 轮交付` : null;
      const reviewRound = reviewProgress.reviewRound > 1 ? `第 ${reviewProgress.reviewRound} 次复核` : '首次复核';
      const reason = [activeStep.title, deliveryRound, reviewRound].filter(Boolean).join(' · ');
      const reviewActions = workflowReviewActivity(reviewProgress.status, reviewProgress.reviewerName || undefined);
      const missingConclusion = reviewProgress.status === 'failed' && reviewProgress.resultMissing === true;
      if (Array.isArray(reviewActions)) return { ...describe(missingConclusion
        ? ['复核回合已结束，未收到复核结论', '可打开本次复核的 DSH 会话核对，原交付仍可查看', '负责人'] : reviewActions, { reason,
        nextAction: { ...taskAction(button, 'workflow'), stepId: activeStep.stepId } }), displayStatus: 'workflow_followup',
        recentAt: activeStep.recordedAt ?? null };
    }
    const reason = activeStep.attempt ? `${activeStep.title} · 第 ${activeStep.attempt} 轮` : activeStep.title;
    const child = activeStep.status === 'dispatched' ? activeStep.executionProgress : null;
    const childAction = child && workflowExecutionActivity(child.status, child.assigneeName || undefined);
    return { ...describe(childAction || [label, next], { reason, waiting: childAction
      ? !['queued', 'starting', 'running'].includes(child.status) : activeStep.status !== 'dispatched',
      nextAction: { ...taskAction(button, 'workflow'), stepId: activeStep.stepId } }), displayStatus: 'workflow_followup',
      recentAt: activeStep.recordedAt ?? null };
  }
  if (!proposal && permission?.status === 'recorded_unverified' && !permission.grant && execution.status === 'pending' && !execution.queue) {
    return describe(['待核对执行权限', '查看已记录的范围，再决定是否批准', '你'], { nextAction: taskAction('查看权限范围', 'permissions') });
  }
  if (execution.slotPark?.status === 'parked') return describe(['等待档案治理', '核对治理状态和原任务结果'],
    { nextAction: taskAction('查看治理记录') });
  if (execution.status === 'completed' && handoff.snapshot?.purpose !== 'query') {
    return { ...context, acceptanceLabel: acceptanceLabel ?? ({ accepted: '已记录接受', rejected: '已记录驳回' })[review?.status]
      ?? '当前成果尚未记录验收' };
  }
  if (execution.status === 'pending') {
    const authorizationIssue = { expired: '执行授权已过期。', exhausted: '授权的模型请求次数已用完。', revoked: '执行授权已撤回。' }
      [nativeTextAuthorizationStatus(authorization)];
    if (authorizationIssue) return describe(['待启动', '核对任务范围并重新授权后，才能启动。', '你'],
      { reason: authorizationIssue });
    if (attributionHistory) return { ...context, label: '目标已有业务卡片' };
    if (arrangeSavedAssignment) return describe(['待安排分工', '填写任务标题和验收标准', '你'],
      { nextAction: { ...taskAction('安排分工', 'workflow'), kind: 'assignment-plan' } });
  }
  const action = executionActions[execution.status];
  if (!action) return context;
  const checkedWait = matchingQueueWait(handoff, executionQueueWait);
  if (checkedWait) {
    const { reason, next } = observedQueueActions[checkedWait.reason];
    return describe([action[0], next, action[2]], { reason, waiting: false });
  }
  const paused = execution.status === 'queued_paused';
  const interrupted = execution.status === 'interrupted';
  const responsible = action[2] ?? (['starting', 'running'].includes(execution.status)
    ? handoff.snapshot?.agent?.name ?? '执行者' : undefined);
  const failure = summarizeTaskFailure(execution);
  const failureAction = failure?.category === 'rate-limit' && execution.status === 'failed' ? [action[0], failure.recoveryCondition, action[2]] : action;
  return describe(failureAction, { reason: paused ? taskQueuePauseReason(execution) : failure?.step ?? null, waiting: paused || interrupted, responsible,
    nextAction: paused ? taskAction('查看暂停队列') : interrupted ? taskAction('核对原会话', 'recovery') : undefined });
}

function taskTime(item) {
  const value = item?.execution?.completedAt ?? item?.execution?.startedAt ?? item?.createdAt ?? null;
  const time = Date.parse(value ?? '');
  return Number.isFinite(time) ? time : 0;
}

export function workflowStepNeedsAttention(step) {
  if (step?.status === 'dispatched') {
    const execution = step.executionProgress?.status;
    return Boolean(execution && !['queued', 'starting', 'running'].includes(execution));
  }
  if (step?.status === 'submitted') {
    return !['queued', 'starting', 'running'].includes(step.reviewProgress?.status);
  }
  return Boolean(step);
}

export function workflowActionChildIds(handoffs, relations, activeWorkflowByTask) {
  const children = new Set();
  if (!relations?.length || !activeWorkflowByTask?.size) return children;
  const byId = new Map(handoffs.map(task => [task.id, task]));
  for (const relation of relations) {
    if (!relation) continue;
    const child = byId.get(relation.handoffId);
    const parent = byId.get(relation.parentHandoffId);
    const step = activeWorkflowByTask.get(relation.parentHandoffId);
    if (!child || !parent || child.id === parent.id || child.cardId !== parent.cardId
      || !canShowActiveWorkflowStep(parent) || !step || step.stepId !== relation.stepId || step.attempt !== relation.attempt) continue;
    const progress = relation.role === 'executor' && step.status === 'dispatched' ? step.executionProgress
      : relation.role === 'reviewer' && step.status === 'submitted' && step.reviewProgress?.reviewRound === relation.reviewRound
        ? step.reviewProgress : null;
    if (progress?.status && progress.status === child.execution?.status) children.add(child.id);
  }
  return children;
}

export function todoFollowUpIds(handoffs, completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask, workflowActionChildren) {
  return new Set(handoffs.flatMap(task => {
    if (!task.id || workflowActionChildren?.has(task.id)) return [];
    const status = taskDisplayStatus(task, completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask);
    if (!TODO_STATUSES.has(status)) return [];
    if (status === 'workflow_followup' && !workflowStepNeedsAttention(activeWorkflowByTask.get(task.id))) return [];
    return [task.id];
  }));
}

export function todoCount(handoffs, completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask, workflowActionChildren) {
  return todoFollowUpIds(handoffs, completedWorkflowIds, pendingDeliveryIds, activeWorkflowByTask, workflowActionChildren).size;
}

function idleAttributionIds(handoffs, targets, idsToKeep) {
  const related = new Set(targets.flatMap(target => [...(target.attributionHandoffIds ?? []), target.attributionHandoffId]));
  return new Set(handoffs.filter(task => related.has(task.id) && !idsToKeep.has(task.id)
    && task.execution?.status === 'pending' && !task.execution.queue && !task.execution.slotPark
    && isUnstartedHandoffExecution(task)).map(task => task.id));
}

export function attributionHistoryIds(handoffs, targets, cards, idsToKeep) {
  const cardIds = new Set(cards.map(card => card.id));
  return idleAttributionIds(handoffs, targets.filter(target => cardIds.has(target.cardId)), idsToKeep);
}

export function savedGoalAttributionIds(handoffs, targets, idsToKeep) {
  return idleAttributionIds(handoffs, targets.filter(target => !target.cardId && !target.handoffId), idsToKeep);
}
export function pendingUserDecisionRequests(reviewRequests = []) {
  const pending = reviewRequests.filter((item) => item.status === 'pending_user' && item.resultBinding !== 'stale');
  const byHandoff = new Map();
  for (const item of pending) {
    const key = item.handoffId ?? `request:${item.id}`;
    const existing = byHandoff.get(key);
    const itemTime = Date.parse(item.escalatedAt ?? item.createdAt ?? '') || 0;
    const existingTime = Date.parse(existing?.escalatedAt ?? existing?.createdAt ?? '') || 0;
    if (!existing || itemTime > existingTime) byHandoff.set(key, item);
  }
  return [...byHandoff.values()].sort((a, b) => (Date.parse(b.escalatedAt ?? b.createdAt ?? '') || 0) - (Date.parse(a.escalatedAt ?? a.createdAt ?? '') || 0));
}

export function pendingWorkflowDecisions(decisions = []) {
  return decisions.filter((decision) => decision.status === 'pending_user' || decision.needsBindingReview === true
    || decision.controlledWaitSourceValid === true);
}

export function canInspectTaskContinuation(handoff, decisions = []) {
  return handoff?.execution?.status === 'interrupted' || handoff?.execution?.status === 'failed'
    && decisions.some((decision) => decision.handoffId === handoff.id && decision.controlledWaitSourceValid === true);
}

export function workflowParentLink(handoff, workflow) {
  const parentId = workflow?.parentHandoffId;
  if (workflow?.handoffId !== handoff.id || workflow.status !== 'child' || !workflow.taskRelation
    || typeof parentId !== 'string' || !parentId || parentId === handoff.id) return null;
  return {
    task: { id: parentId, cardId: handoff.cardId },
    options: { expectedCardId: handoff.cardId, preserveSameCardDraft: true, openTaskSection: 'workflow',
      workflowStepId: workflow.taskRelation.stepId },
  };
}

export function openWorkflowSourceHandoff(action, handoffs = [], onViewHandoff, trigger, onMissing) {
  const source = handoffs.find((item) => todoActionMatchesTask(action, item));
  if (!source || typeof onViewHandoff !== 'function') {
    onMissing?.(action?.handoffId);
    return false;
  }
  onViewHandoff(source, { preserveSameCardDraft: true, openTaskSection: action.section, sourceTaskAction: action, trigger });
  return true;
}

export function rootHandoffForWorkflowDecision(decision, handoffs = []) {
  return handoffs.find((handoff) => handoff.id === decision.rootHandoffId) ?? null;
}

export function todoBadgeCount(handoffs, reviewRequests = [], workflowDecisions = [], pendingDeliveries = [], completedWorkflowIds, activeWorkflowByTask, workflowActionChildren) {
  const ids = todoFollowUpIds(handoffs, completedWorkflowIds, undefined, activeWorkflowByTask, workflowActionChildren);
  for (const request of pendingUserDecisionRequests(reviewRequests)) {
    if (request.handoffId) ids.add(request.handoffId);
  }
  for (const decision of pendingWorkflowDecisions(workflowDecisions)) {
    if (decision.rootHandoffId) ids.add(decision.rootHandoffId);
  }
  for (const item of pendingDeliveries) {
    if (item.handoffId) ids.add(item.handoffId);
  }
  return ids.size;
}

export function workspaceTabChangeBlocked(hasUnsavedDraft) {
  return Boolean(hasUnsavedDraft);
}

export function agentBranchIds(agentId, agents) {
  const ids = new Set([agentId]);
  const queue = [agentId];
  for (let index = 0; index < queue.length; index += 1) {
    for (const agent of agents) {
      if (agent.managerId === queue[index] && !ids.has(agent.id)) {
        ids.add(agent.id);
        queue.push(agent.id);
      }
    }
  }
  return ids;
}
