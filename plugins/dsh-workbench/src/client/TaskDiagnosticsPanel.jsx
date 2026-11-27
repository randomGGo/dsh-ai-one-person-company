import React, { useState } from 'react';
import { taskQueueRequestedAt } from '../shared/task-telemetry.mjs';
import { failedExecutionDetails } from './actions.mjs';
import { describeTodoActivity, pendingWorkflowDecisions, todoActionMatchesTask, workflowDecisionAppliesToTask, workflowParentLink } from './workspace-navigation.mjs';

const roleLabels = { executor: '执行', reviewer: '独立复核', collector: '结果收集' };
const stepLabels = { planned: '待派发', dispatched: '已派发', submitted: '待复核', rework: '待返工', accepted: '已验收' };

export function buildTaskDiagnostics({ handoff, workflow, workflowProgress, permissions = [], reviews = [], decisions = [], proposal, executionSettings, executionQueueWait }) {
  const execution = handoff.execution ?? {};
  const proposed = proposal ? describeTodoActivity(handoff, { proposal }) : null;
  const current = proposed?.label ? proposed : workflowProgress ?? describeTodoActivity(handoff);
  const failure = failedExecutionDetails(handoff);
  const relation = workflow?.handoffId === handoff.id && workflow.status === 'child' ? workflow.taskRelation : null;
  const relatedDecisions = pendingWorkflowDecisions(decisions).filter((decision) => workflowDecisionAppliesToTask(decision, handoff));
  const pendingReview = reviews.find((entry) => entry.handoffId === handoff.id
    && entry.resultBinding !== 'stale' && ['pending_review', 'pending_user'].includes(entry.status));
  const pendingPermissions = permissions.filter((entry) => entry.handoffId === handoff.id && entry.status === 'recorded_unverified');
  const { activeCount, maxConcurrent } = executionSettings ?? {};
  const requestedAt = taskQueueRequestedAt(execution);
  const queue = execution.queue;
  const hostQueueWait = executionQueueWait;
  const requestedTime = typeof requestedAt === 'string' ? Date.parse(requestedAt) : NaN;
  const checkedTime = typeof hostQueueWait?.checkedAt === 'string' ? Date.parse(hostQueueWait.checkedAt) : NaN;
  const checkedQueueWait = execution.status === 'queued' && queue?.state === 'queued'
    && hostQueueWait?.handoffId === handoff.id && Number.isSafeInteger(hostQueueWait.queueSeq)
    && hostQueueWait.queueSeq === queue.seq && hostQueueWait.requestedAt === requestedAt
    && Number.isFinite(requestedTime) && Number.isFinite(checkedTime) && checkedTime >= requestedTime
    && ['worker-slot-full', 'native-not-ready'].includes(hostQueueWait.reason) ? hostQueueWait : null;
  let queueEvidence = null;
  if (requestedAt) {
    let capacity = null;
    if (execution.status === 'queued' && !checkedQueueWait) {
      capacity = !Number.isSafeInteger(activeCount) || activeCount < 0 || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1
        ? '未取得工作区的执行名额记录，暂无法判断排队原因。'
        : activeCount >= maxConcurrent
          ? `工作区上次记录的执行名额已满（${activeCount}/${maxConcurrent}），本次是否因此排队仍待核对。`
          : `工作区上次记录的执行名额有空位（${activeCount}/${maxConcurrent}），Host 尚未领取，具体原因待核对。`;
    }
    queueEvidence = { requestedAt, startedAt: execution.startedAt, capacity, ...(checkedQueueWait ? { hostWait: checkedQueueWait } : {}) };
  }
  const blockers = [];
  if (current.label && (current.waiting === true || failure || proposal)) {
    blockers.push({ key: 'execution', label: current.label,
      reason: failure?.reason ?? failure?.error ?? current.reason, code: failure?.code, next: current.next, responsible: current.responsible,
      target: proposal ? 'os-action' : workflowProgress ? 'workflow' : failure || execution.status === 'queued_paused' || execution.slotPark?.status === 'parked' ? 'recovery' : null });
  }
  if (!workflowProgress && pendingPermissions.length) blockers.push({ key: 'permission', label: '待核对执行权限',
    reason: `${pendingPermissions.length} 份请求待核对`, next: '查看此任务的权限请求和实际批准范围', target: 'permissions' });
  if (pendingReview) {
    const activity = describeTodoActivity(handoff, { review: pendingReview });
    blockers.push({ key: 'review', label: activity.label, reason: activity.reason, next: activity.next, responsible: activity.responsible, target: 'review' });
  }
  for (const decision of relatedDecisions) {
    const activity = describeTodoActivity(handoff, { decision });
    blockers.push({ key: decision.decisionId, label: activity.label, reason: activity.reason, next: activity.next,
      responsible: activity.responsible, attempt: decision.attempt, action: activity.nextAction });
  }
  return { sessionId: execution.sessionId, requestId: execution.requestId, current, relation, blockers, queueEvidence };
}

export function TaskDiagnosticsPanel({ workflowRead, platformAvailable, handoff, permissions, reviews, decisions, proposal,
  handoffs, onViewHandoff, onFocusSection, executionLabel, workflowProgress, formatDate, executionSettings, executionQueueWait }) {
  const [opened, setOpened] = useState(false);
  const workflow = workflowRead?.workflow;
  const model = buildTaskDiagnostics({ handoff, workflow, workflowProgress, permissions, reviews, decisions, proposal, executionSettings, executionQueueWait });
  const related = workflow?.status === 'child';
  const parentLink = workflowParentLink(handoff, workflow);
  const targetId = (kind) => `task-diagnostic-${kind}-${handoff.id}`;
  const sectionLink = (kind, label) => <a className="text-link" href={`#${targetId(kind)}`} onClick={(event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (onFocusSection?.(kind)) event.preventDefault();
  }}>{label}</a>;
  const handoffAction = (id, label, section = 'workflow', action) => {
    const relatedTask = id === handoff.id ? handoff : id && handoffs?.find((item) => item.id === id);
    if (action && !todoActionMatchesTask(action, relatedTask)) return <small>关联任务或来源记录待核对。</small>;
    if (id === handoff.id && (section !== 'workflow' || workflowRead)) return sectionLink(section, label);
    return relatedTask && typeof onViewHandoff === 'function'
      ? <button className="button" type="button" onClick={(event) => onViewHandoff(relatedTask, {
        preserveSameCardDraft: true, openTaskSection: section, sourceTaskAction: action, trigger: event.currentTarget,
      })}>{label}</button>
      : <small>关联任务入口尚未加载。</small>;
  };
  return <details className="handoff-box task-diagnostics" aria-label="任务排查" onToggle={(event) => setOpened(event.currentTarget.open)}>
    <summary>任务排查</summary>
    {opened && <>
      <p><b>{workflowProgress ? '当前工作流' : '当前执行'}</b> · {executionLabel}{model.current.recentAt && ` · ${formatDate(model.current.recentAt)}`}</p>
      <p>执行请求 {model.requestId ? <code>{model.requestId}</code> : '未登记'} · 会话 {model.sessionId ? <code>{model.sessionId}</code> : '未登记'}</p>
      {model.queueEvidence && <>
        <p>入队 {formatDate(model.queueEvidence.requestedAt)} · 启动 {model.queueEvidence.startedAt
          ? formatDate(model.queueEvidence.startedAt) : '未记录'}</p>
        {model.queueEvidence.hostWait ? <p>Host 上次检查 {formatDate(model.queueEvidence.hostWait.checkedAt)}：{model.queueEvidence.hostWait.reason === 'worker-slot-full'
          ? '执行名额已满，队首任务暂未启动。可等待名额释放，再查看最新状态。'
          : 'DSH 本机执行条件尚未就绪，队首任务暂未启动。请核对本机执行环境，再刷新工作台查看状态。'}</p>
          : model.queueEvidence.capacity && <p>{model.queueEvidence.capacity}</p>}
      </>}
      <div className="button-row">
        {sectionLink('telemetry', '前往请求回执与耗时')}
        {sectionLink('recovery', '核对会话与工作区')}
        {platformAvailable && sectionLink('platform', '查看文件工具和隔离证据')}
      </div>
      {workflowRead && (workflowRead.loading ? <p role="status">正在读取工作流归属…</p> : <>
        {workflowRead.readError ? <p role="status">工作流归属读取失败。</p> : !workflow && <p>这笔任务暂无工作流登记。</p>}
        <button className="button" type="button" onClick={workflowRead.retry}>重读归属</button>
      </>)}
      {related && <p><b>工作流归属</b> · {model.relation
        ? [roleLabels[model.relation.role], model.relation.stepTitle, model.relation.attempt > 0 && `第 ${model.relation.attempt} 次执行`,
          model.relation.reviewRound > 0 && `第 ${model.relation.reviewRound} 轮复核`].filter(Boolean).join(' · ')
        : '具体步骤或轮次待核对'} {parentLink && typeof onViewHandoff === 'function' && <button className="button" type="button"
          onClick={event => onViewHandoff(parentLink.task, { ...parentLink.options, trigger: event.currentTarget })}>查看原工作流与验收证据</button>}</p>}
      {workflow?.steps?.length > 0 && <details>
        <summary>各步骤的验收与返工轮次</summary>
        <ul>{workflow.steps.map((step) => <li key={step.id}>{step.title} · {stepLabels[step.status] ?? '状态待核对'}
          {step.attempt > 0 && ` · 第 ${step.attempt} 次执行`}{step.reviewAssignment?.reviewRound > 0
          && step.reviewAssignment.attempt === step.attempt && ` · 第 ${step.reviewAssignment.reviewRound} 轮复核`}</li>)}</ul>
        {handoffAction(handoff.id, '前往目标工作流')}
      </details>}
      {model.blockers.length ? <ul>{model.blockers.map((entry) => <li key={entry.key}>
        <p><b>{entry.label}</b>{entry.reason && ` · ${entry.reason}`}{entry.responsible && ` · 接下来由 ${entry.responsible} 处理`}{entry.attempt > 0 && ` · 第 ${entry.attempt} 次执行`}{entry.code && <> · <code>{entry.code}</code></>}</p>
        {entry.action ? handoffAction(entry.action.handoffId, entry.next, entry.action.section, entry.action)
          : entry.target ? sectionLink(entry.target, entry.next) : entry.next && <small>{entry.next}</small>}
      </li>)}</ul> : !model.queueEvidence?.hostWait && <p>现有记录未列出待处理事项。</p>}
    </>}
  </details>;
}
