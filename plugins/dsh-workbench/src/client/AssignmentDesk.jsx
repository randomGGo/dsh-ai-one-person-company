import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { describeTodoActivity, taskGoalPreview, workflowStepNeedsAttention } from './workspace-navigation.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import { hasReviewableTaskResult } from './task-review-evidence.mjs';
import { savedGoalAutomaticProgress } from '../shared/saved-goal.mjs';
import { MANUAL_DELIVERY_LABEL, MANUAL_DELIVERY_STATUS } from '../shared/active-workflow-step.mjs';
import './assignment-desk.css';

const taskGroups = {
  attention: '待我处理',
  running: '进行中',
  done: '已完成',
};
const DESK_TASK_PAGE_SIZE = 8;
const statuses = {
  pending: ['attention', '待启动'],
  failed: ['attention', '执行失败'],
  interrupted: ['attention', '执行中断'],
  queued_paused: ['attention', '排队已暂停'],
  awaiting_acceptance: ['attention', '待你验收'],
  workflow_followup: ['attention', '待跟进工作流'],
  queued: ['running', '排队中'],
  starting: ['running', '正在启动'],
  running: ['running', '执行中'],
  completed: ['done', '已完成'],
  [MANUAL_DELIVERY_STATUS]: ['done', MANUAL_DELIVERY_LABEL],
};
const workflowStatuses = {
  planned: ['attention', '步骤待派发'],
  dispatched: ['running', '子任务已分配'],
  submitted: ['attention', '待复核'],
  rework: ['attention', '待返工'],
};
const ordinaryReviewStatuses = {
  pending_review: ['running', '待独立复核', '查看复核要求'],
  accepted: ['done', '已验收', '查看验收回执'],
  rejected: ['done', '验收未通过', '查看验收决定'],
};
const archiveFailureText = {
  unbound: '可以先交办。通用档案会整理你保存的任务、项目和使用记录。',
  unavailable: '原档案暂时无法读取。可继续交办，或前往档案设置处理原绑定。',
  failed: '暂时无法确认档案状态。可继续交办，或前往档案设置重新检查。',
};
const pendingTargetFile = '00-入口/04-待归属目标.md';
const taskIndexFile = '00-入口/02-任务索引.md';
const projectIndexFile = '00-入口/03-项目索引.md';
const observationFile = '01-个人档案/03-使用习惯观察.md';
const ARCHIVE_ENTRY_PAGE_SIZE = 8;
const archiveIndexLabels = new Map([[projectIndexFile, '项目索引'], [taskIndexFile, '任务索引']]);
const archiveFileGroupNames = new Map([
  ['README.md', '入口与索引'],
  ['00-入口', '入口与索引'],
  ['01-个人档案', '个人协作记录'],
  ['02-项目档案', '项目档案'],
  ['02-任务档案', '任务档案'],
]);

function projectArchiveSummary(beforeTasks, afterTasks) {
  const heading = /^# 项目 ([^\n]+)\n\n(?:来源：工作台中当前纳管的项目卡片。\n\n)?## 已保存进展\n\n([\s\S]+)$/u.exec(beforeTasks);
  if (!heading) return null;
  const progress = /^- 业务状态：([^\n]+)(?:\n- 最近进展日期：(\d{4}-\d{2}-\d{2}))?$/u.exec(heading[2]);
  if (!progress && heading[2] !== '【待确认】工作台尚无已保存的项目进展。') return null;
  const pendingHeading = '## 待安排的目标\n\n';
  if (afterTasks && !afterTasks.startsWith(pendingHeading)) return null;
  const pending = afterTasks ? afterTasks.slice(pendingHeading.length).split('\n') : [];
  if (pending.some(line => !line.startsWith('- '))) return null;
  return { name: heading[1], status: progress?.[1], date: progress?.[2],
    pendingGoals: pending.map(line => line.slice(2)) };
}

function taskArchiveSummary(file) {
  if (!file?.path.startsWith('02-任务档案/')) return null;
  const markdown = file.content.replace(/\r\n/gu, '\n').trim();
  const heading = /^# 任务 ([^\n]+)\n\n- 任务编号：[^\n]+\n- 项目：([^\n]+)\n- 创建时间：[^\n]+\n- 任务状态：([^\n]+)/u.exec(markdown);
  if (!heading) return null;
  const metadata = /^(?:\n- 验收进度：([^\n]+)\n- 最近验收时间：[^\n]*)?(?:\n- (?:回看交付|查看分工与进度)：[^\n]+)?\n- 状态来源：工作台任务与验收记录\n\n## 任务目标摘要\n\n([^\n]+)$/u
    .exec(markdown.slice(heading[0].length));
  if (!metadata) return null;
  return { name: heading[1], project: heading[2], status: heading[3], acceptance: metadata[1], goal: metadata[2] };
}

function archiveFileLinks(file, files) {
  if (!file || !files) return null;
  const indexLabel = archiveIndexLabels.get(file.path);
  const isProjectIndex = file.path === projectIndexFile;
  if (!indexLabel && !file.path.startsWith('02-项目档案/')) return null;
  const markdown = file.content.replace(/\r\n/gu, '\n');
  const anchor = indexLabel ? '\n\n' : '\n## 关联任务\n\n';
  const header = markdown.indexOf(anchor);
  if (header < 0) return null;
  const start = header + anchor.length;
  const nextSection = markdown.indexOf('\n## ', start);
  const end = nextSection < 0 ? markdown.length : nextSection;
  const beforeTasks = markdown.slice(0, header).trim();
  const afterTasks = markdown.slice(end).trim();
  const project = indexLabel ? null : projectArchiveSummary(beforeTasks, afterTasks);
  const taskLines = markdown.slice(start, end).trim();
  const noLinkedTasks = !indexLabel && taskLines === '暂无关联任务。';
  const byPath = new Map(files.map(item => [item.path, item]));
  const links = new Map();
  const targetFolder = isProjectIndex ? '02-项目档案/' : '02-任务档案/';
  const titlePrefix = isProjectIndex ? /^项目\s+/u : /^任务\s+/u;
  let unavailableLinks = 0;
  for (const line of noLinkedTasks ? [] : taskLines.split('\n')) {
    const match = /^- \[.+\]\(\.\.\/((?:02-项目档案|02-任务档案)\/[\p{L}\p{N}._-]+\.md)\)(?: · (.+))?$/u.exec(line);
    const item = match?.[1].startsWith(targetFolder) && byPath.get(match[1]);
    if (!item || (!isProjectIndex && !match[2])) {
      unavailableLinks += 1;
      continue;
    }
    links.set(item.path, { path: item.path, title: item.title?.replace(titlePrefix, '') || item.path, status: match[2] });
  }
  if (!links.size && !project) return null;
  return {
    label: indexLabel ?? '关联任务',
    project,
    noLinkedTasks,
    summary: indexLabel || project ? '' : [beforeTasks, afterTasks].filter(Boolean).join('\n\n'),
    entries: [...links.values()],
    unavailableLinks,
  };
}

export function AssignmentGoal({ goal, goalInput, busy, feedback, saveButton, checkButton,
  onChange, onSave, onCheck, onManualHandoff, onConfigureModel, receiptButton, onOpenSaved,
  savedStatus, clarificationAvailable, automaticAvailable = false, projectLabel, onClearProject }) {
  const scopeId = useId();
  return <section className="assignment-intake" aria-label="交办目标">
    <h2>交办任务</h2>
    {projectLabel ? <div className="button-row"><p>原项目 {projectLabel}</p>
      <button type="button" className="text-link" disabled={busy} onClick={onClearProject}>取消原项目关联</button></div>
      : <p>{automaticAvailable ? '写下你想要的结果，CEO 会判断归属并安排执行。' : '写下你想要的结果。下一步可以选项目、安排分工。'}</p>}
    {clarificationAvailable && <p className="note">遇到不熟悉的任务，可以在目标里加上「先帮我弄清楚再做」。</p>}
    <form onSubmit={(event) => { event.preventDefault(); onSave(); }} className="assignment-composer">
      <label>交办目标
        <textarea ref={goalInput} rows={3} value={goal} maxLength={500} disabled={busy}
          placeholder="例如：整理一份安装指南，列出安装步骤和检查方法。" onChange={(event) => onChange(event.target.value)} />
      </label>
      {automaticAvailable && <p id={scopeId} className="note">提交即允许 CEO、人事、执行及复核使用当前 CEO 模型，合计最多 10 次请求，可能按 DSH 账户计费。使用任务和相关业务卡、岗位配置及原项目的观察依据。文件仅在已有授权的工作区内处理。</p>}
      <div className="button-row assignment-composer-actions">
        <button className="button button-primary" type="submit" ref={saveButton} aria-describedby={automaticAvailable ? scopeId : undefined}
          disabled={busy || !goal.trim()}>{automaticAvailable ? '交给 CEO' : '保存并安排'}</button>
        {onManualHandoff && <button className="button" type="button" disabled={busy} onClick={onManualHandoff}>手动交办</button>}
        {feedback?.canCheck && <button ref={checkButton} className="button" type="button" disabled={busy} onClick={onCheck}>核对本次保存</button>}
        {feedback?.configureModel && <button className="button" type="button" disabled={busy} onClick={onConfigureModel}>配置 CEO 模型</button>}
      </div>
      {(feedback?.saving || feedback?.checking) && <p className="task-save-feedback" role="status">
        {feedback.saving ? '正在保存目标…' : '正在核对本次保存…'}
      </p>}
      {feedback?.error && <p className="notice notice-error task-save-feedback" role="alert">{feedback.error}</p>}
    </form>
    {savedStatus && <div className="button-row"><b role="status">{savedStatus}</b>
      <button ref={receiptButton} className="button" type="button" disabled={busy} onClick={onOpenSaved}>打开原交办</button>
    </div>}
  </section>;
}

export function AssignmentTasks({ handoffs, workflowActionChildren, targets, goalNextSteps, attributionGoals, statusForTask, activeWorkflowByTask, completedWorkflowIds, needsWorkflowDecision, reviewRequests, canArrangeSavedAssignment, selectedGroup, onGroupChange, visibleLimit = DESK_TASK_PAGE_SIZE, onShowMore, onOpenTask, onOpenTarget, onViewCompleted, onFindTasks, busy, headingRef, returnHandoffId, readFeedback }) {
  const taskList = useRef(null);
  const nextTaskIndex = useRef(null);
  const focusedReturn = useRef(null);
  useEffect(() => {
    if (nextTaskIndex.current === null) return;
    taskList.current?.querySelectorAll('.assignment-task')[nextTaskIndex.current]?.focus();
    nextTaskIndex.current = null;
  }, [visibleLimit]);
  const reviewByTask = useMemo(() => {
    const current = new Map();
    for (const review of reviewRequests ?? []) {
      if (review.resultBinding !== 'stale' && !current.has(review.handoffId)) current.set(review.handoffId, review.status);
    }
    return current;
  }, [reviewRequests]);
  const rows = [...targets.filter(target => !target.handoffId).map(target => {
    if (target.ceoDecisionDeclined) {
      return { key: 'target:' + target.id, goal: target.goal, group: 'done', status: '已决定不执行',
        detail: '原方案和会话仍可查看', target };
    }
    const automatic = savedGoalAutomaticProgress(target);
    return { key: 'target:' + target.id, goal: target.goal, group: automatic ? 'running' : 'attention',
      status: automatic ?? goalNextSteps.get(target.id), detail: '目标已保存', target };
  }), ...handoffs.flatMap(handoff => {
    if (attributionGoals.has(handoff.id)) return [];
    const review = handoff.execution?.status === 'completed' ? reviewByTask.get(handoff.id) : null;
    if (review === 'pending_user') return [{ key: handoff.id, goal: handoff.goal, group: 'attention', status: '待你验收',
      awaitingReview: true, priority: 1, handoff }];
    if (needsWorkflowDecision.has(handoff.id)) return [{ key: handoff.id, goal: handoff.goal, group: 'attention', status: '需要你决定', priority: 1, handoff }];
    if (workflowActionChildren?.has(handoff.id)) return [];
    const taskStatus = statusForTask(handoff);
    const ordinaryReview = taskStatus === 'completed' && ordinaryReviewStatuses[review];
    if (ordinaryReview) {
      const [reviewGroup, status, detail] = ordinaryReview;
      return [{ key: handoff.id, goal: handoff.goal, group: reviewGroup, status, detail, handoff }];
    }
    if (taskStatus === 'completed' && !completedWorkflowIds.has(handoff.id) && hasReviewableTaskResult(handoff)) {
      return [{ key: handoff.id, goal: handoff.goal, group: 'done', status: '成果已就绪', detail: '查看成果', handoff }];
    }
    const activeStep = taskStatus === 'workflow_followup' ? activeWorkflowByTask?.get(handoff.id) : null;
    const status = canArrangeSavedAssignment?.(handoff) ? ['attention', '待安排分工'] : workflowStatuses[activeStep?.status] || statuses[taskStatus];
    if (!status) return [];
    const reviewStatus = activeStep?.status === 'submitted' ? activeStep.reviewProgress?.status : null;
    const executionStatus = activeStep?.status === 'dispatched' ? activeStep.executionProgress?.status : null;
    if (reviewStatus || executionStatus) {
      const activity = describeTodoActivity(handoff, { activeStep });
      const inProgress = !workflowStepNeedsAttention(activeStep);
      return [{ key: handoff.id, goal: handoff.goal, group: inProgress ? 'running' : 'attention', status: activity.label,
        detail: [activity.reason && taskGoalPreview(activity.reason), activity.responsible].filter(Boolean).join(' · '), handoff }];
    }
    const detail = activeStep?.title && activeStep.title !== handoff.goal ? taskGoalPreview(activeStep.title) : null;
    return [{ key: handoff.id, goal: handoff.goal, group: status[0], status: status[1], detail,
      awaitingReview: taskStatus === 'awaiting_acceptance', priority: taskStatus === 'awaiting_acceptance' ? 1 : 0, handoff }];
  })];
  const counts = { attention: 0, running: 0, done: 0 };
  for (const row of rows) counts[row.group] += 1;
  const group = selectedGroup ?? Object.keys(taskGroups).find(id => counts[id] > 0) ?? 'attention';
  const visible = rows.filter(row => row.group === group).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  const returnedTask = returnHandoffId ? rows.find(row => row.handoff?.id === returnHandoffId) : null;
  const returnedGroup = returnedTask?.group;
  const displayed = visible.slice(0, visibleLimit);
  if (returnedGroup === group && !displayed.includes(returnedTask)) displayed.push(returnedTask);
  const latestTarget = targets.find(target => target.ceoPlanApplied && target.handoffId);
  const latestTask = latestTarget && rows.find(row => row.handoff?.id === latestTarget.handoffId);
  const latestShortcut = latestTask && !displayed.includes(latestTask) ? latestTask : null;
  const remaining = visible.length - displayed.length;
  const feedbackRow = readFeedback && displayed.find(row => row.handoff?.id === readFeedback.taskId);
  useEffect(() => {
    if (!returnHandoffId || focusedReturn.current === returnHandoffId || busy) return;
    if (returnedGroup && returnedGroup !== group) {
      onGroupChange(returnedGroup, true);
      return;
    }
    const row = taskList.current?.querySelector(`[data-desk-handoff-id="${CSS.escape(returnHandoffId)}"]:enabled`);
    (row ?? headingRef.current)?.focus();
    focusedReturn.current = returnHandoffId;
  }, [returnHandoffId, returnedGroup, group, busy, headingRef, onGroupChange]);
  return <section className="assignment-tasks wb-ui-surface" aria-labelledby="assignment-tasks-title">
    <div className="assignment-section-title">
      <h2 id="assignment-tasks-title" tabIndex={-1} ref={headingRef}>我的任务</h2>
      {onFindTasks && <button className="text-link" type="button" disabled={busy} onClick={onFindTasks}>查找任务</button>}
    </div>
    {latestShortcut && <button className="text-link" type="button" disabled={busy}
      onClick={event => onOpenTask(latestShortcut.handoff, event.currentTarget)}>
      最近交办：{taskGoalPreview(latestShortcut.goal)}
    </button>}
    {rows.length > 0 && <div role="group" aria-label="筛选任务状态" className="assignment-filters">
      {Object.entries(taskGroups).map(([id, label]) => (
        <button type="button" key={id} className="button" aria-pressed={group === id} onClick={() => onGroupChange(id)}>
          {label} <span>{counts[id]}</span>
        </button>
      ))}
    </div>}
    {visible.length ? <ul className="assignment-task-list" ref={taskList}>
      {displayed.map(row => <li key={row.key}>
        <button type="button" className="assignment-task" data-desk-handoff-id={row.handoff?.id} data-desk-target-id={row.target?.id}
          data-awaiting-review={row.awaitingReview || undefined} disabled={busy}
          onClick={(event) => row.target ? onOpenTarget(row.target, event.currentTarget) : onOpenTask(row.handoff, event.currentTarget)}>
          <span className="assignment-task-copy"><strong>{taskGoalPreview(row.goal)}</strong>{row.detail && <small>{row.detail}</small>}</span>
          <span className="assignment-task-end">
            <span className="assignment-task-state">{row.status}</span>
            <span className="assignment-task-arrow" aria-hidden="true">›</span>
          </span>
        </button>
        {row === feedbackRow && readFeedback.content}
      </li>)}
    </ul> : <p className="empty">{rows.length === 0 ? '交办后在这里跟进进度和验收成果。'
      : `当前没有${group === 'attention' ? '需要你处理的' : group === 'running' ? '进行中的' : '已完成的'}任务。`}</p>}
    {!feedbackRow && readFeedback?.content}
    {remaining > 0 && <p className="note">{group === 'done'
      ? <button className="text-link" type="button" disabled={busy} onClick={onViewCompleted}>去待办查看全部</button>
      : <button className="text-link" type="button" disabled={busy} onClick={() => {
        nextTaskIndex.current = visibleLimit;
        onShowMore(group, visibleLimit + DESK_TASK_PAGE_SIZE);
      }}>显示更多（还有 {remaining} 项）</button>}</p>}
  </section>;
}

export function AssignmentArchive({ adapter, archiveState, revision, visible, targets, goalNextSteps, onOpenTarget, onOpenTask,
  archiveDisclosure, returnFile, onReturnFileShown, onSettings, onCreate, onDismiss, noticeDismissed, busy }) {
  const [expanded, setExpanded] = useState(Boolean(returnFile));
  const [snapshot, setSnapshot] = useState(null);
  const [selectedFile, setSelectedFile] = useState(returnFile?.path ?? null);
  const [sourceFiles, setSourceFiles] = useState(returnFile?.sourceFiles ?? []);
  const [archiveQuery, setArchiveQuery] = useState('');
  const [returnEntryPath, setReturnEntryPath] = useState(null);
  const [originalOpen, setOriginalOpen] = useState(Boolean(returnFile?.originalOpen));
  const [file, setFile] = useState(null);
  const [issue, setIssue] = useState('');
  const [previewIssue, setPreviewIssue] = useState('');
  const [preferenceDraft, setPreferenceDraft] = useState(null);
  const [preferenceExpanded, setPreferenceExpanded] = useState(false);
  const [unconfirmedPreference, setUnconfirmedPreference] = useState(null);
  const [preferenceFeedback, setPreferenceFeedback] = useState('');
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState(0);
  const [previewRetry, setPreviewRetry] = useState(0);
  const waiting = useRef(false);
  const archiveRead = useRef(null);
  const returningTarget = useRef(null);
  const returningEntry = useRef(null);
  const originalTaskButton = useRef(null);
  const taskSourceDisclosure = useRef(null);
  const taskArchiveHeading = useRef(null);
  const taskArchiveToFocus = useRef(null);
  const moreArchiveEntries = useRef(null);
  const filePicker = useRef(null);
  const preferenceInput = useRef(null);
  const checkPreferenceButton = useRef(null);
  const savedPreference = snapshot?.preference ?? '';
  const preference = preferenceDraft ?? savedPreference;
  const preferenceStatus = pending ? '处理中' : unconfirmedPreference !== null ? '待核对'
    : preferenceDraft !== null ? '有草稿' : savedPreference ? '已保存' : '未填写';
  const shownNotice = archiveFailureText[archiveState] && !noticeDismissed;
  const checkGenericArchive = archiveState === 'unbound' || archiveState === 'unavailable' || expanded;
  const archiveFiles = snapshot?.files;
  const initialFile = archiveFiles?.find(item => item.path === pendingTargetFile)
    ?? archiveFiles?.find(item => item.path === 'README.md');
  const selectedPath = selectedFile ?? initialFile?.path ?? '';
  const sourceFile = sourceFiles.at(-1);
  const fileShortcuts = [...archiveIndexLabels, [observationFile, '使用记录']]
    .filter(([path]) => archiveFiles?.some(file => file.path === path));
  const pendingTargets = selectedPath === pendingTargetFile ? targets.filter(target => !target.handoffId) : [];
  const showOriginal = pendingTargets.length === 0 || originalOpen;
  const fileLinks = useMemo(() => archiveFileLinks(file?.path === selectedPath ? file : null, archiveFiles),
    [file, selectedPath, archiveFiles]);
  const projectSummary = fileLinks?.project;
  const taskSummary = taskArchiveSummary(file?.path === selectedPath ? file : null);
  const archiveEntryKind = selectedPath === projectIndexFile ? '项目' : '任务';
  const archiveSearchTerms = archiveQuery.normalize('NFKC').trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const archiveEntries = fileLinks?.entries ?? [];
  const filteredArchiveEntries = archiveSearchTerms.length ? archiveEntries.filter(item => {
    const text = `${item.title} ${item.status ?? ''}`.normalize('NFKC').toLowerCase();
    return archiveSearchTerms.every(term => text.includes(term));
  }) : archiveEntries;
  const observationLines = selectedPath === observationFile && file?.path === observationFile
    ? file.content.split(/\r?\n/u) : [];
  const observationRecords = observationLines.filter(line => /^- [^：]+：\d+(?: 次)?$/u.test(line));
  const observationSource = observationLines.find(line => /^截至 \d{4}-\d{2}-\d{2}，/u.test(line));
  const fileGroups = useMemo(() => {
    const groups = new Map([...archiveFileGroupNames.values(), '其他文件'].map(label => [label, []]));
    for (const item of archiveFiles ?? []) {
      const folder = item.path.split('/', 1)[0];
      groups.get(archiveFileGroupNames.get(folder) ?? '其他文件').push(item);
    }
    return [...groups].filter(([, items]) => items.length);
  }, [archiveFiles]);

  useEffect(() => {
    if (!visible || !checkGenericArchive || pending) return;
    const controller = new AbortController();
    archiveRead.current = controller;
    readWithDeadline(() => adapter.getGenericArchiveState(), controller).then((data) => {
      if (controller.signal.aborted) return;
      setSnapshot(data);
      setIssue(data?.status === 'unavailable' ? '暂时无法读取通用档案，可以重新检查。' : '');
    }).catch(() => {
      if (controller.signal.reason?.name === 'AbortError') return;
      setIssue('暂时无法读取通用档案，可以重新检查。');
    });
    return () => controller.abort();
  }, [adapter, visible, checkGenericArchive, expanded, revision, retry, pending]);

  useEffect(() => {
    if (!visible || !expanded || !showOriginal || !selectedPath || snapshot?.status !== 'ready') return;
    if (!snapshot.files.some(item => item.path === selectedPath)) {
      setSelectedFile('');
      setFile(null);
      setPreviewIssue('当前档案中找不到这份文件。可选择其他文件查看。');
      return;
    }
    let current = true;
    setPreviewIssue('');
    readWithDeadline(() => adapter.previewGenericArchiveFile({ path: selectedPath })).then(next => {
      if (next?.path !== selectedPath || typeof next.content !== 'string') throw new Error('generic-archive-preview-unconfirmed');
      if (current) setFile(next);
    }).catch(() => {
      if (!current) return;
      setFile(null);
      setPreviewIssue('暂时无法读取此文件。');
    });
    return () => { current = false; };
  }, [adapter, expanded, selectedPath, snapshot, visible, previewRetry, showOriginal]);

  useEffect(() => {
    if (!returnFile || !archiveDisclosure.current) return;
    if (returnFile.targetId && !snapshot && !issue) return;
    const restoreTask = returnFile.restoreTaskAction && returnFile.path === selectedPath;
    if (restoreTask && !issue && !previewIssue
      && (!snapshot || (snapshot.status === 'ready' && file?.path !== selectedPath))) return;
    const summary = archiveDisclosure.current;
    const active = summary.ownerDocument.activeElement;
    if (active === summary || active === summary.ownerDocument.body) {
      (returningTarget.current ?? (restoreTask ? originalTaskButton.current : null) ?? filePicker.current ?? summary).focus();
    }
    if (snapshot || issue) onReturnFileShown();
  }, [returnFile, snapshot, issue, previewIssue, file, selectedPath, onReturnFileShown]);

  useEffect(() => {
    if (!returnEntryPath || !expanded || file?.path !== selectedPath || busy) return;
    const entry = returningEntry.current;
    if (entry && entry.ownerDocument.activeElement === filePicker.current) {
      const more = moreArchiveEntries.current;
      if (more?.contains(entry)) more.open = true;
      entry.focus();
    }
    setReturnEntryPath(null);
  }, [returnEntryPath, expanded, file, selectedPath, busy]);

  useEffect(() => {
    if (file?.path !== selectedPath || taskArchiveToFocus.current !== selectedPath) return;
    taskArchiveToFocus.current = null;
    const heading = taskArchiveHeading.current;
    if (heading && heading.ownerDocument.activeElement === filePicker.current) {
      heading.focus({ preventScroll: true });
      heading.parentElement.scrollIntoView({ block: 'nearest' });
    }
  }, [file, selectedPath]);

  function movePreferenceFocus(from, target) {
    requestAnimationFrame(() => {
      const doc = from?.ownerDocument;
      if (doc && (doc.activeElement === from || doc.activeElement === doc.body)) target.current?.focus();
    });
  }

  function finishPreferenceOperation() {
    waiting.current = false;
    setPending(false);
  }

  async function savePreference(event) {
    event.preventDefault();
    const proposed = preference.trim();
    if (waiting.current || unconfirmedPreference !== null || proposed === savedPreference) return;
    const control = event.nativeEvent.submitter ?? event.currentTarget.ownerDocument.activeElement;
    waiting.current = true;
    archiveRead.current?.abort();
    setPending(true);
    setPreferenceFeedback('正在保存偏好…');
    try {
      const result = await adapter.saveGenericArchivePreference({ preference: proposed });
      if (result?.saved !== true || typeof result.preference !== 'string') throw new Error();
      setSnapshot(current => ({ ...current, preference: result.preference }));
      setPreferenceDraft(null);
      setPreferenceFeedback('已保存到通用协作档案。');
    } catch {
      setUnconfirmedPreference(proposed);
      setPreferenceFeedback('暂时无法确认是否保存。请核对档案中的记录。');
      movePreferenceFocus(control, checkPreferenceButton);
    } finally {
      finishPreferenceOperation();
    }
  }

  async function checkPreference(event) {
    if (waiting.current || unconfirmedPreference === null) return;
    const control = event.currentTarget;
    waiting.current = true;
    archiveRead.current?.abort();
    setPending(true);
    setPreferenceFeedback('正在核对保存结果…');
    try {
      const current = await readWithDeadline(() => adapter.getGenericArchiveState());
      if (current?.status !== 'ready' || typeof current.preference !== 'string') throw new Error();
      setSnapshot(current);
      setIssue('');
      setUnconfirmedPreference(null);
      if (current.preference === unconfirmedPreference) {
        setPreferenceDraft(null);
        setPreferenceFeedback('已确认保存到通用协作档案。');
      } else {
        setPreferenceFeedback('已保存的内容与草稿不同。草稿已保留，可重新保存。');
      }
      movePreferenceFocus(control, preferenceInput);
    } catch {
      setPreferenceFeedback('暂时无法读取已保存的偏好。草稿已保留，可再次核对。');
      movePreferenceFocus(control, checkPreferenceButton);
    } finally {
      finishPreferenceOperation();
    }
  }

  function chooseFile(path, sources = [], { entryToRestore = null, query = '', focusTask = false } = {}) {
    if (path !== selectedPath) {
      taskArchiveToFocus.current = focusTask && path.startsWith('02-任务档案/') ? path : null;
      setOriginalOpen(false);
      setPreviewIssue('');
      setFile(null);
      setSelectedFile(path);
      setSourceFiles(sources);
      setArchiveQuery(query);
      setReturnEntryPath(entryToRestore);
    }
    filePicker.current?.focus();
  }

  const renderArchiveLinks = (items, label) => <ul className="assignment-task-list" aria-label={label}>
    {items.map(item => <li key={item.path}>
      <button type="button" className="assignment-task" disabled={busy} ref={item.path === returnEntryPath ? returningEntry : null}
        onClick={() => chooseFile(item.path, [...sourceFiles, { path: selectedPath, query: archiveQuery }], { focusTask: true })}>
        <span className="assignment-task-copy">{taskGoalPreview(item.title)}</span>
        {item.status && <span className="assignment-task-state">{item.status}</span>}
      </button>
    </li>)}
  </ul>;
  const originalFile = file?.path === selectedPath && <pre tabIndex={0} aria-label="档案文件正文">{file.content}</pre>;
  const openOriginalTask = file?.path === selectedPath && file.task && onOpenTask &&
    <button className="button" type="button" ref={originalTaskButton} disabled={busy || pending}
      onClick={event => onOpenTask(file.task, { path: file.path, sourceFiles,
        originalOpen: taskSourceDisclosure.current?.open ?? originalOpen, restoreTaskAction: true }, event.currentTarget)}>
      打开原任务</button>;
  const filePreview = <>
    {previewIssue && <p className="notice notice-error" role="alert">{previewIssue}</p>}
    {previewIssue && selectedPath && <button className="button" type="button" onClick={() => {
      filePicker.current?.focus();
      setPreviewRetry(value => value + 1);
    }}>重试读取文件</button>}
    {selectedPath && !file && !previewIssue && <p role="status">正在读取档案文件…</p>}
    {sourceFile && <button className="text-link" type="button" onClick={() => chooseFile(sourceFile.path, sourceFiles.slice(0, -1),
      { entryToRestore: selectedPath, query: sourceFile.query })}>
      返回{archiveIndexLabels.get(sourceFile.path) ?? '项目档案'}</button>}
    {taskSummary ? <section className="assignment-archive-summary" aria-label="任务档案摘要">
      <h3 ref={taskArchiveHeading} tabIndex={-1}>{taskSummary.name}</h3>
      <dl className="assignment-archive-facts">
        <div><dt>任务状态</dt><dd>{taskSummary.status}</dd></div>
        <div><dt>项目</dt><dd>{taskSummary.project}</dd></div>
        {taskSummary.acceptance && <div><dt>验收进度</dt><dd>{taskSummary.acceptance}</dd></div>}
      </dl>
      {taskSummary.goal !== taskSummary.name && <p>{taskSummary.goal}</p>}
      {openOriginalTask && <div className="button-row">{openOriginalTask}</div>}
    </section> : openOriginalTask}
    {taskSummary || fileLinks || observationRecords.length > 0 ? <>
      {fileLinks && <>
        {projectSummary && <section className="assignment-archive-summary" aria-label="档案摘要">
          <h3>{projectSummary.name}</h3>
          {projectSummary.status ? <dl className="assignment-archive-facts">
            <div><dt>项目状态</dt><dd>{projectSummary.status}</dd></div>
            {projectSummary.date && <div><dt>最近进展</dt><dd><time dateTime={projectSummary.date}>{projectSummary.date}</time></dd></div>}
          </dl> : <p className="note">暂无已保存的进展。</p>}
          {projectSummary.pendingGoals.length > 0 && <details>
            <summary>待安排的目标 · {projectSummary.pendingGoals.length} 项</summary>
            <ul>{projectSummary.pendingGoals.map(goal => <li key={goal}>{goal}</li>)}</ul>
          </details>}
        </section>}
        {fileLinks.summary && <pre tabIndex={0} aria-label="档案摘要">{fileLinks.summary}</pre>}
        {(archiveEntries.length > ARCHIVE_ENTRY_PAGE_SIZE || archiveSearchTerms.length > 0) && <input type="search" className="assignment-archive-search"
          aria-label={`搜索档案${archiveEntryKind}`} placeholder={archiveEntryKind === '项目' ? '按项目名称查找' : '按任务名称或状态查找'}
          value={archiveQuery} onChange={event => setArchiveQuery(event.target.value)} />}
        {filteredArchiveEntries.length > 0 && renderArchiveLinks(filteredArchiveEntries.slice(0, ARCHIVE_ENTRY_PAGE_SIZE), fileLinks.label)}
        {archiveSearchTerms.length > 0 && filteredArchiveEntries.length === 0 && <p className="empty" role="status">没有匹配的{archiveEntryKind}。</p>}
        {fileLinks.noLinkedTasks && <p className="empty">暂无关联任务。</p>}
        {fileLinks.unavailableLinks > 0 && <p className="note" role="status">
          有 {fileLinks.unavailableLinks} 项暂时无法从这里打开，可查看档案原文。
        </p>}
        {filteredArchiveEntries.length > ARCHIVE_ENTRY_PAGE_SIZE && <details key={selectedPath + '-more'} ref={moreArchiveEntries}>
          <summary>查看其余 {filteredArchiveEntries.length - ARCHIVE_ENTRY_PAGE_SIZE} 项</summary>
          {renderArchiveLinks(filteredArchiveEntries.slice(ARCHIVE_ENTRY_PAGE_SIZE), '其余档案')}
        </details>}
      </>}
      {observationRecords.length > 0 && <>
        {observationSource && <p className="note">{observationSource}</p>}
        <ul className="assignment-usage-records" aria-label="使用记录摘要">
          {observationRecords.map(line => <li key={line}>{line.slice(2)}</li>)}
        </ul>
      </>}
      <details key={selectedPath + '-source'} ref={taskSummary ? taskSourceDisclosure : null} open={taskSummary ? originalOpen : undefined}
        onToggle={taskSummary ? event => setOriginalOpen(event.currentTarget.open) : undefined}>
        <summary>查看档案原文</summary>
        {originalFile}
      </details>
    </> : originalFile}
  </>;
  return <div className="assignment-archive wb-ui-surface">
    {shownNotice && <section className="assignment-archive-hint" aria-label="协作档案提示">
      <div><strong>{archiveState === 'unbound' && snapshot?.status === 'ready' ? '已准备通用协作档案' : '协作档案'}</strong>
        <p>{archiveFailureText[archiveState]}</p></div>
      <div className="button-row">
        {archiveState === 'unbound' && onCreate && <button className="button" type="button" disabled={busy} onClick={onCreate}>创建个人档案</button>}
        <button className="button" type="button" disabled={busy} onClick={onSettings}>{archiveState === 'unbound' ? '导入已有档案' : '打开档案设置'}</button>
        <button className="text-link" type="button" onClick={() => { onDismiss(); archiveDisclosure.current?.focus(); }}>稍后再说</button>
      </div>
    </section>}
    <details className="assignment-generic" open={expanded} onToggle={(event) => {
      if (event.target !== event.currentTarget) return;
      setExpanded(event.currentTarget.open);
    }}>
      <summary ref={archiveDisclosure}>{archiveState === 'ready' ? '查看通用档案历史' : '查看通用协作档案'}</summary>
      {expanded && <>
        {archiveState === 'unbound' && noticeDismissed && <div className="button-row">
          {onCreate && <button className="text-link" type="button" disabled={busy} onClick={onCreate}>创建个人档案</button>}
          <button className="text-link" type="button" disabled={busy} onClick={onSettings}>导入已有档案</button>
        </div>}
        {issue && <div className="assignment-archive-empty">
          <p className="notice notice-error" role="alert">{issue}</p>
          <button className="button" type="button" onClick={() => {
            archiveDisclosure.current?.focus();
            setRetry(value => value + 1);
          }}>重新检查</button>
        </div>}
        {snapshot?.status !== 'ready' ? !issue && <div className="assignment-archive-empty">
          <p className="note">{snapshot ? '当前没有可查看的通用档案。' : '正在读取通用档案…'}</p>
        </div> : <div className="assignment-file-list">
            {fileShortcuts.length > 0 && <div className="button-row" role="group" aria-label="常用档案">
              {fileShortcuts.map(([path, label]) => <button key={path} type="button" className="button"
                aria-pressed={selectedPath === path} onClick={() => chooseFile(path)}>{label}</button>)}
            </div>}
            <details className="assignment-preference-disclosure" open={preferenceExpanded}
              onToggle={event => setPreferenceExpanded(event.currentTarget.open)}>
              <summary>协作偏好 · {preferenceStatus}</summary>
              <form onSubmit={savePreference} className="assignment-preference">
                <label>希望 AI 以后怎么和你配合？
                  <textarea ref={preferenceInput} value={preference} maxLength={600} rows={2}
                    placeholder="例如：先给结论，再补充依据。" disabled={pending || unconfirmedPreference !== null}
                    onChange={(event) => setPreferenceDraft(event.target.value === savedPreference ? null : event.target.value)} />
                </label>
                <div className="button-row">
                  <button className="button" type="submit" disabled={pending || unconfirmedPreference !== null || preference.trim() === savedPreference}>确认保存偏好</button>
                  {unconfirmedPreference !== null && <button ref={checkPreferenceButton} className="button" type="button" disabled={pending}
                    onClick={checkPreference}>核对保存结果</button>}
                  {preferenceFeedback && <span role="status">{preferenceFeedback}</span>}
                </div>
              </form>
            </details>
            <label>档案文件
              <select ref={filePicker} value={selectedPath} onChange={event => chooseFile(event.target.value)}>
                <option value="">选择文件查看</option>
                {fileGroups.map(([label, items]) => <optgroup key={label} label={label}>
                  {items.map(item => <option value={item.path} key={item.path}>{item.title || item.path}</option>)}
                </optgroup>)}
              </select>
            </label>
            {pendingTargets.length ? <>
              <ul className="assignment-task-list assignment-archive-targets" aria-label="待安排的目标">
                {pendingTargets.map(target => <li key={target.id}>
                  <button className="assignment-task" type="button" disabled={busy} ref={returnFile?.targetId === target.id ? returningTarget : null}
                    aria-label={'继续安排：' + taskGoalPreview(target.goal)} aria-description={goalNextSteps.get(target.id)}
                    onClick={() => onOpenTarget(target.id, { path: selectedPath, sourceFiles, targetId: target.id, originalOpen })}>
                    <span className="assignment-task-copy">{taskGoalPreview(target.goal)}</span>
                    <span className="assignment-task-state">{goalNextSteps.get(target.id)}</span>
                  </button>
                </li>)}
              </ul>
              <details open={originalOpen} onToggle={(event) => setOriginalOpen(event.currentTarget.open)}>
                <summary>查看档案原文</summary>
                {originalOpen && filePreview}
              </details>
            </> : filePreview}
        </div>}
      </>}
    </details>
  </div>;
}
