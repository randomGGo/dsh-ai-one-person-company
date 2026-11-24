import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatLocalDateTime, localDateKey } from '../shared/local-dates.mjs';
import { handoffsForCard } from './actions.mjs';
import { taskGoalPreview } from './workspace-navigation.mjs';
import './card-run-history.css';

const BATCH_SIZE = 3;

export function CardRunHistory({ cardId, handoffs, describeExecution, onOpen, restoreView, onRestore, busy = false }) {
  const [status, setStatus] = useState(restoreView?.status ?? '');
  const [date, setDate] = useState(restoreView?.date ?? '');
  const [limit, setLimit] = useState(restoreView?.limit ?? BATCH_SIZE);
  const historyId = useId();
  const heading = useRef(null);
  const restoredRow = useRef(null);
  const filterControl = useRef(null);
  const statusControl = useRef(null);
  const historyList = useRef(null);
  const nextFocusIndex = useRef(null);
  useEffect(() => {
    if (!restoreView) return;
    const filters = filterControl.current;
    if (filters) filters.parentElement.open = restoreView.filtersOpen;
    const target = restoredRow.current ?? filters ?? heading.current;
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
  const history = useMemo(() => handoffsForCard(handoffs, cardId).map(task => ({
    task,
    status: describeExecution(task.execution?.status ?? 'pending', task),
  })), [handoffs, cardId, describeExecution]);
  const states = Array.from(new Set(history.map(item => item.status)));
  // A disappearing state never silently changes the chosen filter to all records.
  const options = status && !states.includes(status) ? [status, ...states] : states;
  const matches = history.filter(item => (!status || item.status === status) && (!date || localDateKey(item.task.createdAt) === date));
  const activeFilters = [status, date].filter(Boolean).join(' · ');
  return <section className="card-run-history" aria-label="此卡片的运行历史">
    <h3 ref={heading} tabIndex={-1}>运行历史</h3>
    {history.length > 0 || activeFilters ? <>
      <div className="card-run-history-controls">
        <details className="card-run-history-filters">
          <summary ref={filterControl}><span>筛选运行记录</span>{activeFilters && <small>{activeFilters}</small>}</summary>
          <div>
            <label>执行状态<select ref={statusControl} value={status} onChange={event => { setStatus(event.target.value); setLimit(BATCH_SIZE); }}>
              <option value="">全部可见状态</option>
              {options.map(value => <option key={value} value={value}>{value}</option>)}
            </select></label>
            <label>创建日期<input type="date" value={date} onChange={event => { setDate(event.target.value); setLimit(BATCH_SIZE); }} /></label>
          </div>
        </details>
        {activeFilters && <button className="text-link" type="button" onClick={() => {
          const summary = filterControl.current;
          (summary?.parentElement.open ? statusControl.current : summary)?.focus();
          setStatus(''); setDate(''); setLimit(BATCH_SIZE);
        }}>清除筛选</button>}
      </div>
      <p role="status" className="card-run-history-match">{activeFilters ? `符合条件 ${matches.length} 条` : `已读回 ${matches.length} 条`}</p>
      {matches.length === 0 ? <p className="note">当前已读回记录中没有符合条件的交办。</p> : <ul ref={historyList}>
        {matches.slice(0, limit).map(({ task, status: execution }, index) => {
          const goalId = `${historyId}-goal-${index}`;
          const timeId = `${historyId}-time-${index}`;
          const stateId = `${historyId}-state-${index}`;
          const agentId = `${historyId}-agent-${index}`;
          const agent = task.snapshot?.agent?.name;
          return <li key={task.id} tabIndex={-1}>
            <button className="card-run-history-item" type="button" disabled={busy}
              ref={task.id === restoreView?.taskId ? restoredRow : undefined}
              onClick={event => onOpen(task, event.currentTarget, { status, date, limit, filtersOpen: filterControl.current?.parentElement.open ?? false })}
              aria-labelledby={`${goalId} ${timeId}`} aria-describedby={agent ? `${stateId} ${agentId}` : stateId}>
              <strong id={goalId}>{taskGoalPreview(task.goal)}</strong>
              <small className="card-run-history-context">
                <span id={stateId} className="card-run-history-state">{execution}</span>
                <time id={timeId} dateTime={task.createdAt}>{formatLocalDateTime(task.createdAt)}</time>
                {agent && <span id={agentId}>{agent}</span>}
              </small>
              <span className="card-run-history-open" aria-hidden="true">›</span>
            </button>
          </li>;
        })}
      </ul>}
      {matches.length > limit && <button className="text-link" type="button" onClick={() => {
        nextFocusIndex.current = limit;
        setLimit(limit + BATCH_SIZE);
      }}>显示更多运行记录</button>}
    </> : <p className="note">没有已读回的交办记录。</p>}
  </section>;
}
