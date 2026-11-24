import React, { useEffect, useMemo, useRef, useState } from 'react';
import { formatLocalDateTime, localDateKey } from '../shared/local-dates.mjs';
import { handoffsForCard } from './actions.mjs';
import './card-run-history.css';

const BATCH_SIZE = 3;

export function CardRunHistory({ cardId, handoffs, describeExecution, onOpen, busy = false }) {
  const [status, setStatus] = useState('');
  const [date, setDate] = useState('');
  const [limit, setLimit] = useState(BATCH_SIZE);
  const statusControl = useRef(null);
  const historyList = useRef(null);
  const nextFocusIndex = useRef(null);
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
  return <section className="card-run-history" aria-label="此卡片的运行历史">
    <header><h3>运行历史</h3><small>此卡片已读回的交办记录</small></header>
    {history.length > 0 || status || date ? <>
      <details className="card-run-history-filters">
        <summary>{status || date ? '筛选运行记录（已筛选）' : '筛选运行记录'}</summary>
        <div>
          <label>执行状态<select ref={statusControl} value={status} onChange={event => { setStatus(event.target.value); setLimit(BATCH_SIZE); }}>
            <option value="">全部可见状态</option>
            {options.map(value => <option key={value} value={value}>{value}</option>)}
          </select></label>
          <label>创建日期<input type="date" value={date} onChange={event => { setDate(event.target.value); setLimit(BATCH_SIZE); }} /></label>
          {(status || date) && <button className="text-link" type="button" onClick={() => {
            statusControl.current?.focus();
            setStatus(''); setDate(''); setLimit(BATCH_SIZE);
          }}>清除筛选</button>}
        </div>
      </details>
      <p role="status" className="card-run-history-match">{status || date ? `符合条件 ${matches.length} 条` : `已读回 ${matches.length} 条`}</p>
      {matches.length === 0 ? <p className="note">当前已读回记录中没有符合条件的交办。</p> : <ul ref={historyList}>
        {matches.slice(0, limit).map(({ task, status: execution }) => <li key={task.id} tabIndex={-1}>
          <button className="card-run-history-item" type="button" disabled={busy} onClick={() => onOpen(task)}>
            <strong>{task.goal}</strong><small>{formatLocalDateTime(task.createdAt)}</small><span>{execution}</span>
          </button>
        </li>)}
      </ul>}
      {matches.length > limit && <button className="text-link" type="button" onClick={() => {
        nextFocusIndex.current = limit;
        setLimit(limit + BATCH_SIZE);
      }}>显示更多运行记录</button>}
    </> : <p className="note">没有已读回的交办记录。</p>}
  </section>;
}
