import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatLocalDateTime, localDateKey } from '../shared/local-dates.mjs';
import { handoffsForCard } from './actions.mjs';
import { matchesTaskNumber, parseTaskNumberQuery, taskGoalPreview, taskGoalText, taskSearchMatchExcerpt } from './workspace-navigation.mjs';
import './card-run-history.css';

const BATCH_SIZE = 3;
const NO_UNREADABLE_HANDOFFS = [];

export function CardRunHistory({ cardId, agentId, handoffs, displayGoals, describeExecution, onOpen, restoreView, onRestore, readFeedback, busy = false,
  unreadableHandoffs = NO_UNREADABLE_HANDOFFS, onRefresh, refreshBlocked = false }) {
  const agentHistory = agentId !== undefined;
  const scope = agentHistory ? '该成员' : '本卡';
  const [query, setQuery] = useState(restoreView?.query ?? '');
  const [status, setStatus] = useState(restoreView?.status ?? '');
  const [date, setDate] = useState(restoreView?.date ?? '');
  const [limit, setLimit] = useState(restoreView?.limit ?? BATCH_SIZE);
  const [refreshState, setRefreshState] = useState(null);
  const historyId = useId();
  const heading = useRef(null);
  const restoredRow = useRef(null);
  const searchControl = useRef(null);
  const filterControl = useRef(null);
  const statusControl = useRef(null);
  const historyList = useRef(null);
  const nextFocusIndex = useRef(null);
  useEffect(() => {
    if (!restoreView) return;
    const filters = filterControl.current;
    if (filters) filters.parentElement.open = restoreView.filtersOpen;
    const target = restoredRow.current ?? (restoreView.query ? searchControl.current : filters) ?? heading.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    onRestore();
  }, [restoreView, onRestore]);
  useEffect(() => {
    if (nextFocusIndex.current === null) return;
    const row = historyList.current?.children[nextFocusIndex.current];
    (row?.querySelector('button:not(:disabled)') ?? row)?.focus();
    nextFocusIndex.current = null;
  }, [limit]);
  const { history, titleCounts } = useMemo(() => {
    const titleCounts = new Map();
    const scoped = agentHistory ? handoffs.filter(task => task.agentId === agentId)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)) : handoffsForCard(handoffs, cardId);
    const history = scoped.map(task => {
      const goal = taskGoalText(task, displayGoals);
      const title = taskGoalPreview(goal) || '未记录任务目标';
      const time = formatLocalDateTime(task.createdAt);
      titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
      return { task, goal, title, time, status: describeExecution(task.execution?.status ?? 'pending', task) };
    });
    return { history, titleCounts };
  }, [handoffs, cardId, agentId, agentHistory, describeExecution, displayGoals]);
  const states = Array.from(new Set(history.map(item => item.status)));
  // A disappearing state never silently changes the chosen filter to all records.
  const options = status && !states.includes(status) ? [status, ...states] : states;
  const needle = query.trim().toLocaleLowerCase();
  const numberLookup = parseTaskNumberQuery(query);
  const bySuffix = numberLookup?.kind === 'suffix';
  const unreadable = unreadableHandoffs.filter(item => agentHistory ? item.agentId === agentId : item.cardId === cardId);
  const advancedFilters = [status, date].filter(Boolean).join(' · ');
  const queryMatches = history.filter(item => numberLookup ? matchesTaskNumber(numberLookup, item.task.id)
    : !needle || item.goal.toLocaleLowerCase().includes(needle) || item.task.id.toLocaleLowerCase().includes(needle));
  const unavailableMatches = numberLookup?.value ? unreadable.filter(item => matchesTaskNumber(numberLookup, item.handoffId)
    && !queryMatches.some(({ task }) => task.id === item.handoffId)) : NO_UNREADABLE_HANDOFFS;
  const matches = numberLookup || !advancedFilters ? queryMatches : queryMatches.filter(
    item => (!status || item.status === status) && (!date || localDateKey(item.task.createdAt) === date),
  );
  const outsideMatches = needle ? queryMatches.length - matches.length : 0;
  const hasFilters = Boolean(needle || advancedFilters);
  const visible = matches.slice(0, limit);
  const remaining = matches.length - visible.length;
  const showFeedbackByRow = readFeedback && visible.some(({ task }) => task.id === readFeedback.taskId);
  const clearFilters = () => {
    const summary = filterControl.current;
    const target = !history.length ? heading.current : needle ? searchControl.current
      : summary?.parentElement.open ? statusControl.current : summary;
    target?.focus();
    setQuery(''); setStatus(''); setDate(''); setLimit(BATCH_SIZE);
  };
  return <section className="card-run-history" aria-label={agentHistory ? '该成员的历史交办' : '此卡片的运行历史'}>
    <h3 ref={heading} tabIndex={-1}>运行历史</h3>
    {!showFeedbackByRow && readFeedback?.content}
    {unreadable.length > 0 && <div className="card-run-history-unavailable">
      <p role="status">{scope}有 {unreadable.length} 条交办暂不可读。</p>
      {refreshState === 'failed' && <p role="alert">重新读取失败，请重试。</p>}
      {onRefresh && <button className="text-link" type="button" aria-disabled={refreshBlocked || refreshState === 'reading' || undefined}
        onClick={async event => {
          if (refreshBlocked || refreshState === 'reading') return;
          const control = event.currentTarget;
          const hadFocus = document.activeElement === control;
          setRefreshState('reading');
          const ok = await onRefresh();
          setRefreshState(ok ? null : 'failed');
          if (ok && hadFocus) requestAnimationFrame(() => {
            if (!control.isConnected && document.activeElement === document.body) (searchControl.current ?? heading.current)?.focus();
          });
        }}>{refreshState === 'reading' ? '正在重新读取…' : '重新读取交办'}</button>}
    </div>}
    {history.length > 0 || hasFilters || unreadable.length > 0 ? <>
      <label className="card-run-history-search">查找{scope}交办
        <input ref={searchControl} type="search" value={query} placeholder="任务目标或编号" onChange={event => { setQuery(event.target.value); setLimit(BATCH_SIZE); }} />
      </label>
      <div className="card-run-history-controls">
        <details className="card-run-history-filters">
          <summary ref={filterControl}><span>筛选运行记录</span>{advancedFilters && <small>{advancedFilters}</small>}</summary>
          <div>
            <label>执行状态<select ref={statusControl} value={status} onChange={event => { setStatus(event.target.value); setLimit(BATCH_SIZE); }}>
              <option value="">全部可见状态</option>
              {options.map(value => <option key={value} value={value}>{value}</option>)}
            </select></label>
            <label>创建日期<input type="date" value={date} onChange={event => { setDate(event.target.value); setLimit(BATCH_SIZE); }} /></label>
          </div>
        </details>
        {hasFilters && <button className="text-link" type="button" onClick={clearFilters}>清除筛选</button>}
      </div>
      <div className="card-run-history-controls">
        <p role="status" className="card-run-history-match">{numberLookup && !numberLookup.value
          ? bySuffix ? '编号末尾格式无效，请核对界面显示的尾号。' : '任务编号格式无效，请粘贴从任务详情复制的编号。'
          : !bySuffix && unavailableMatches.length > 0 ? `此任务属于${scope}，详情暂不可读。`
          : numberLookup ? `按${bySuffix ? '编号末尾' : '编号'}查找 · ${scope}全部状态和日期 · 匹配 ${matches.length} 条`
          : hasFilters ? `符合条件 ${matches.length} 条` : `已读回 ${matches.length} 条`}
          {bySuffix && unavailableMatches.length > 0 && ` · 另有 ${unavailableMatches.length} 条暂不可读`}
          {outsideMatches > 0 && ` · 筛选外还有 ${outsideMatches} 条`}
          {remaining > 0 && ` · 已显示 ${visible.length} 条`}</p>
        {outsideMatches > 0 && <button className="text-link" type="button" onClick={() => {
          searchControl.current?.focus();
          setStatus(''); setDate(''); setLimit(BATCH_SIZE);
        }}>查看全部 {queryMatches.length} 条匹配</button>}
      </div>
      {unavailableMatches.map(item => <p key={item.handoffId} className="note">{taskGoalPreview(displayGoals?.get(item.handoffId) ?? item.goal ?? '') || '未记录任务目标'} · 编号 {item.handoffId}</p>)}
      {matches.length === 0 ? (!numberLookup || numberLookup.value) && outsideMatches === 0 && !unavailableMatches.length
        && (hasFilters || unreadable.length === 0) && <p className="note">当前已读回记录中没有符合条件的交办。</p> : <ul ref={historyList}>
        {visible.map(({ task, goal, title, time, status: execution }, index) => {
          const goalId = `${historyId}-goal-${index}`;
          const timeId = `${historyId}-time-${index}`;
          const stateId = `${historyId}-state-${index}`;
          const contextId = `${historyId}-context-${index}`;
          const numberId = `${historyId}-number-${index}`;
          const excerptId = `${historyId}-excerpt-${index}`;
          const context = agentHistory ? task.snapshot?.card?.title || (task.snapshot?.purpose === 'query' ? '独立提问' : null)
            : task.snapshot?.agent?.name;
          const matchInGoal = needle && !numberLookup && !title.toLocaleLowerCase().includes(needle)
            ? taskSearchMatchExcerpt(goal, needle) : '';
          const showNumber = Boolean(numberLookup?.value) || titleCounts.get(title) > 1
            || Boolean(needle && task.id.toLocaleLowerCase().includes(needle));
          const description = [stateId, context && contextId, matchInGoal && excerptId].filter(Boolean).join(' ');
          return <li key={task.id} tabIndex={-1}>
            <button className="card-run-history-item" type="button" disabled={busy}
              ref={task.id === restoreView?.taskId ? restoredRow : undefined}
              onClick={event => onOpen(task, event.currentTarget, { query, status, date, limit, filtersOpen: filterControl.current?.parentElement.open ?? false })}
              aria-labelledby={`${goalId} ${timeId}${showNumber ? ` ${numberId}` : ''}`} aria-describedby={description}>
              <strong id={goalId}>{title}</strong>
              <small className="card-run-history-context">
                <span id={stateId} className="card-run-history-state">{execution}</span>
                <time id={timeId} dateTime={task.createdAt}>创建于 {time}</time>
                {context && <span id={contextId}>{context}</span>}
                {showNumber && <span id={numberId}>编号 {task.id}</span>}
              </small>
              <span className="card-run-history-open" aria-hidden="true">›</span>
              {matchInGoal && <small id={excerptId} className="card-run-history-excerpt">匹配内容 · {matchInGoal}</small>}
            </button>
            {readFeedback?.taskId === task.id && readFeedback.content}
          </li>;
        })}
      </ul>}
      {remaining > 0 && <button className="text-link" type="button" onClick={() => {
        nextFocusIndex.current = limit;
        setLimit(limit + BATCH_SIZE);
      }}>显示更多运行记录（剩余 {remaining} 条）</button>}
    </> : <p className="note">没有已读回的交办记录。</p>}
  </section>;
}
