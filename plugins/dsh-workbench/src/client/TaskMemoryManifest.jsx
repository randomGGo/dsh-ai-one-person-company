import React, { useCallback, useEffect, useRef, useState } from 'react';
import { readWithDeadline } from './workspace-read.mjs';
import './TaskMemoryManifest.css';

const stateLabels = {
  listed_only: '候选未读', read_failed: '读取失败', read_unverified: '读取待核验', read: '有读取回执',
};
const outcomeLabels = {
  'prompt-selected': '纳入提示词构建', 'tool-direct': '构建工具读取结果', 'search-selected': '纳入工具搜索结果',
  'search-candidate': '已扫描候选', 'search-no-match': '已扫描，未命中', 'search-limit': '达到结果上限',
  'semantic-stale': '原文与索引不一致',
  'semantic-source-incomplete': '原文截断，未能核对索引',
};
const verificationLabels = {
  matched: '当前原文与读取回执一致。', 'partial-match': '已核对当时读到的部分，整份原文未核验。',
  'binding-changed': '档案绑定已变化，未打开同名文件。', 'source-unavailable': '当前原文无法读取。',
  'source-incomplete': '当前返回内容不完整，无法核对原版本。', 'source-changed': '当前原文版本已变化，旧片段无法复原。',
  'excerpt-unverified': '原文已核对，片段范围或指纹无法核验。',
};

function ReceiptEvidence({ adapter, handoffId, receipt, busy, onOpenArchive }) {
  const [checked, setChecked] = useState(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(null);
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);
  const check = async () => {
    if (busy || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setChecking(true); setChecked(null); setError('');
    try {
      const result = await readWithDeadline(() => adapter.inspectTaskMemorySource({ handoffId, receiptId: receipt.receiptId }), controller);
      if (pending.current === controller) setChecked(result);
    } catch (reason) {
      if (pending.current === controller) setError(reason?.name === 'TimeoutError'
        ? '核对来源超过 15 秒。可在此重试。' : '核对来源失败。可在此重试。');
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setChecking(false);
      }
    }
  };
  const partialReasons = [
    receipt.sourceTruncated && '源文件读取已截断',
    receipt.excerptStartOffset > 0 && '片段从原文中间开始',
    receipt.excerptByteCount < receipt.byteCount && !receipt.excerptStartOffset && '片段仅含部分内容',
  ].filter(Boolean);
  return <>
    {receipt.readAt && <small>读取时间 {receipt.readAt} · 读到 {receipt.byteCount} 字节 · 回执片段 {receipt.excerptByteCount} 字节
      {partialReasons.length > 0 && ` · ${partialReasons.join('、')}`}</small>}
    {receipt.readContentSha256 && <details className="task-memory-digests"><summary>版本指纹</summary>
      <small>读取内容 SHA-256 <code>{receipt.readContentSha256}</code></small>
      {receipt.excerptSha256 && <small>片段 SHA-256 <code>{receipt.excerptSha256}</code></small>}
    </details>}
    {receipt.receiptId && typeof adapter.inspectTaskMemorySource === 'function' && <div className="task-memory-source">
      <button className="button" type="button" disabled={busy} aria-disabled={checking || undefined}
        onClick={() => void check()}>核对来源和片段</button>
      {checking && <p role="status">正在核对档案来源和片段…</p>}
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {checked && <>
        <p role="status">{verificationLabels[checked.status] ?? '当前片段无法核验。'}</p>
        {checked.excerpt && <pre aria-label="核验过的读取片段" tabIndex={0}>{checked.excerpt}</pre>}
        {checked.source && onOpenArchive && <button className="text-link" type="button" disabled={busy} onClick={() => onOpenArchive(
          checked.source.relativePath, checked.passage, checked.source.bindingId,
        )}>{checked.passage ? '定位原文对应行' : '查看当前原文'}</button>}
      </>}
    </div>}
  </>;
}

function ReadReceipt({ document, ...props }) {
  const failed = ['read_failed', 'read_unverified'].includes(document.state);
  const label = (!failed && (outcomeLabels[document.deliveryOutcome] || (document.readKind === 'prompt_selected' && outcomeLabels['prompt-selected'])))
    || stateLabels[document.state] || '状态未知';
  return <li>
    <b>{document.relativePath}</b>
    <small>{label}</small>
    <p>{document.reason}</p>
    {failed && document.receiptId && <small>以下版本来自最近一次成功读取。</small>}
    <ReceiptEvidence key={document.receiptId ?? 'no-receipt'} receipt={document} {...props} />
    {document.earlierReads?.length > 0 && <details className="task-memory-earlier"><summary>较早读取回执 · {document.earlierReads.length} 条</summary>
      <ul>{document.earlierReads.map((receipt) => <li key={receipt.receiptId}>
        <small>{outcomeLabels[receipt.deliveryOutcome] || (receipt.readKind === 'prompt_selected' ? outcomeLabels['prompt-selected'] : '有读取回执')}</small>
        <ReceiptEvidence receipt={receipt} {...props} />
      </li>)}</ul>
    </details>}
  </li>;
}

function RequestManifest({ title, sessionId, requestId, documents, ...props }) {
  return <section>
    <h4>{title}</h4>
    <small>会话 {sessionId} · 请求 {requestId}</small>
    {documents.length > 0
      ? <ul>{documents.map((item) => <ReadReceipt key={item.relativePath} document={item} {...props} />)}</ul>
      : <p>此请求暂无可核验的读取记录。</p>}
  </section>;
}

function matchesRequest(execution, requestId, sessionId) {
  return (execution?.requestId ?? null) === (requestId ?? null) && (execution?.sessionId ?? null) === (sessionId ?? null);
}

export function TaskMemoryManifest({ adapter, handoffId, requestId, sessionId, archiveBindingId, busy, onOpenArchive, onTaskRead }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(null);
  const pending = useRef(null);
  const cancelRead = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
  }, []);
  const context = JSON.stringify([handoffId, sessionId, requestId, archiveBindingId]);
  const refresh = useCallback(async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setView({ context, adapter, loading: true });
    try {
      const next = await readWithDeadline(() => adapter.getTaskMemoryManifest(handoffId), controller);
      if (pending.current !== controller) return;
      if (!next?.current || (next.handoffId != null && next.handoffId !== handoffId)) throw new Error('task-memory-manifest-scope-invalid');
      setView(matchesRequest(next.current, requestId, sessionId)
        ? { context, adapter, manifest: next } : { context, adapter, taskChanged: true });
    } catch (reason) {
      if (pending.current === controller) setView({ context, adapter, error: reason?.name === 'TimeoutError'
        ? '读取资料清单超过 15 秒。可在此重试。' : '资料清单读取失败。可在此重试。' });
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }, [adapter, handoffId, context, requestId, sessionId]);
  useEffect(() => {
    if (!open) return;
    void refresh();
    return cancelRead;
  }, [open, refresh, cancelRead]);

  const readCurrentTask = async () => {
    if (busy || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setView({ context, adapter, loading: true, taskChanged: true });
    try {
      const task = await readWithDeadline(() => adapter.getHandoff(handoffId), controller);
      if (pending.current !== controller) return;
      if (task?.id !== handoffId) throw new Error('task-memory-task-scope-invalid');
      onTaskRead(task);
      if (matchesRequest(task.execution, requestId, sessionId)) {
        pending.current = null;
        await refresh();
      }
    } catch (reason) {
      if (pending.current === controller) setView({ context, adapter, taskChanged: true, error: reason?.name === 'TimeoutError'
        ? '读取当前任务超过 15 秒。可在此重试。' : '当前任务记录读取失败。可在此重试。' });
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };
  const { manifest, error, taskChanged, loading = false } = open && view?.context === context && view.adapter === adapter ? view : {};
  const canReadTask = typeof adapter.getHandoff === 'function' && typeof onTaskRead === 'function';
  const current = manifest?.current;
  const history = manifest?.history ?? [];
  const documents = [...(current?.documents ?? []), ...history.flatMap((group) => group.documents)];
  const sourceProps = { adapter, handoffId, busy, onOpenArchive };
  return <section className="task-memory-manifest">
    <details onToggle={(event) => {
      if (event.target !== event.currentTarget) return;
      if (!event.currentTarget.open) {
        cancelRead();
        setView(null);
      }
      setOpen(event.currentTarget.open);
    }}>
      <summary>本轮读取了哪些资料</summary>
      <header><p>候选来自当时的任务授权范围。已纳入结果的片段仍需以执行回执核对是否送达。</p>
        {taskChanged && canReadTask
          ? <button className="text-link" type="button" disabled={busy} aria-disabled={loading || undefined}
            onClick={() => void readCurrentTask()}>读取当前任务记录</button>
          : <button className="text-link" type="button" aria-disabled={loading || undefined} onClick={() => void refresh()}>重新读取资料清单</button>}
      </header>
      {loading && <p role="status">{taskChanged ? '正在读取当前任务记录…' : '正在读取资料清单…'}</p>}
      {taskChanged && !loading && !error && <p role="status">{canReadTask ? '任务执行请求已变化。请读取当前任务记录，再核对资料清单。'
        : '任务执行请求已变化。请刷新工作台后重新查看资料清单。'}</p>}
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {!error && manifest?.status === 'no-records' && <p>暂无可核验的档案读取记录。工作台没有记录的读取无法判断。</p>}
      {manifest?.truncated && <p role="status">记录超过展示上限，部分来源或读取回执未显示。</p>}
      {documents.some((item) => item.listingTruncated) && <p role="status">候选清单达到上限，其余候选未显示。</p>}
      {current?.sessionId && current?.requestId && <RequestManifest key={`${current.sessionId}:${current.requestId}`}
        title="当前执行请求" sessionId={current.sessionId} requestId={current.requestId} documents={current.documents} {...sourceProps} />}
      {manifest && !current?.requestId && history.length > 0 && <p>当前无执行请求。</p>}
      {history.length > 0 && <details className="task-memory-earlier"><summary>历史请求 · {history.length} 轮</summary>
        {history.map((group, index) => <RequestManifest key={`${group.sessionId}:${group.requestId}`}
          title={`历史请求 ${index + 1}`} sessionId={group.sessionId} requestId={group.requestId} documents={group.documents} {...sourceProps} />)}
      </details>}
    </details>
  </section>;
}
