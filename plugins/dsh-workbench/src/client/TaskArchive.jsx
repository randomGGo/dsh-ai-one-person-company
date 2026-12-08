import React, { useEffect, useRef, useState } from 'react';

const taskStatus = {
  pending: '待处理', starting: '正在启动', running: '进行中', completed: '已完成',
  failed: '失败', interrupted: '已中断', unknown: '待核对', cancelled: '已取消',
};

export function TaskArchiveActions({ task, busy, archived = false, onChange }) {
  const menu = useRef(null);
  const confirm = useRef(null);
  const [deleting, setDeleting] = useState(false);
  const run = async (action) => {
    if (await onChange(task, action) && menu.current) menu.current.open = false;
  };
  return <details className="task-archive-actions" ref={menu} onToggle={() => {
    if (!menu.current?.open) setDeleting(false);
  }}>
    <summary className="button" aria-label="归档或删除任务">更多</summary>
    <div className="task-archive-menu">
      {deleting ? <>
        <p><strong>删除此任务？</strong></p>
        <p>此任务及关联的执行记录将从工作台移除，无法在归档页还原。原 DSH 会话和交付文件仍保留。</p>
        <div className="task-archive-buttons">
          <button type="button" className="button button-danger" ref={confirm} disabled={busy} onClick={() => run('delete')}>确认删除</button>
          <button type="button" className="button" disabled={busy} onClick={() => setDeleting(false)}>取消</button>
        </div>
      </> : <div className="task-archive-buttons">
        {!archived && <button type="button" className="button" disabled={busy} onClick={() => run('archive')}>归档任务</button>}
        <button type="button" className="button button-danger" disabled={busy} onClick={() => {
          setDeleting(true);
          requestAnimationFrame(() => confirm.current?.focus());
        }}>删除任务</button>
      </div>}
    </div>
  </details>;
}

function ArchiveTaskRow({ task, adapter, busy, onChange }) {
  const [detail, setDetail] = useState(null);
  const [reading, setReading] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const toggle = async () => {
    if (detail) { setDetail(null); return; }
    setReading(true);
    setReadFailed(false);
    try {
      setDetail(await adapter.readArchivedTask({ kind: task.kind, id: task.id }));
    } catch {
      setReadFailed(true);
    } finally {
      setReading(false);
    }
  };
  return <li className="task-archive-row">
    <div className="task-archive-row-head">
      <div>
        <strong>{task.goal}</strong>
        <small>归档于 {new Date(task.archivedAt).toLocaleString()} · <code>{task.id}</code></small>
      </div>
      <div className="task-archive-buttons">
        <button type="button" className="button" aria-expanded={Boolean(detail)} disabled={busy || reading} onClick={toggle}>
          {reading ? '读取中…' : detail ? '收起' : readFailed ? '重试查看' : '查看'}
        </button>
        <button type="button" className="button" disabled={busy || reading} onClick={() => onChange(task, 'restore')}>还原</button>
        <TaskArchiveActions task={task} busy={busy || reading} archived onChange={onChange} />
      </div>
    </div>
    {readFailed && <p role="alert">暂时无法读取该任务，请重试。</p>}
    {detail && <section className="task-archive-detail" aria-label="任务归档详情">
      <p>创建于 {new Date(detail.createdAt).toLocaleString()}</p>
      {detail.handoffs.length ? <ul>{detail.handoffs.map(record => <li key={record.id}>
        <strong>{record.goal}</strong>
        <small>{[record.agent, taskStatus[record.status] ?? '待核对', record.id].filter(Boolean).join(' · ')}</small>
        {record.summary && <p>{record.summary}</p>}
        {record.unreadable && <p>该条历史的详情暂不可读取。</p>}
      </li>)}</ul> : <p>归档时尚未派发。</p>}
    </section>}
  </li>;
}

export function TaskArchiveSection({ adapter, active, busy, revision, onChange }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active) return;
    let subscribed = true;
    setError(false);
    adapter.listArchivedTasks().then(items => {
      if (subscribed) setRows(items);
    }).catch(() => {
      if (subscribed) setError(true);
    });
    return () => { subscribed = false; };
  }, [adapter, active, revision, retry]);
  return <section className="task-archive-section" aria-label="已归档任务">
    <h3>已归档任务</h3>
    {error ? <p role="alert">暂时无法读取归档任务。 <button className="button" type="button" onClick={() => setRetry(n => n + 1)}>重试</button></p>
      : !rows ? <p role="status">正在读取归档任务…</p>
        : !rows.length ? <p className="empty">暂无归档任务。</p>
          : <ul className="task-archive-list">{rows.map(task => <ArchiveTaskRow key={task.kind + ':' + task.id}
            task={task} adapter={adapter} busy={busy} onChange={onChange} />)}</ul>}
  </section>;
}
