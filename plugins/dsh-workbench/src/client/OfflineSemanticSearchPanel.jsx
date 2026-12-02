import React, { useEffect, useRef, useState } from 'react';

const messages = {
  'semantic-model-not-configured': '请先选择并核对本机模型目录。',
  'offline-model-fingerprint-changed': '模型文件与本项目支持的版本不一致，未使用。',
  'offline-model-file-invalid': '模型文件不完整或不是普通文件。',
  'offline-embedding-runtime-unavailable': '本机离线推理组件不可用，请先完成本机模型环境配置。',
  'offline-embedding-runtime-failed': '本机模型运行失败，请核对离线推理组件和模型文件。',
  'semantic-document-changed': '正文已变化，请重新建立所选文件的索引。',
  'semantic-index-limit': '所选内容超过本次索引上限，请分批选择。',
  'semantic-binding-changed': '档案绑定已变化，请重新展开后操作。',
  'semantic-operation-cancelled': '已取消本次语义操作；旧索引保持不变。',
  'semantic-operation-busy': '已有语义操作正在进行，请稍后再试。',
};
export function OfflineSemanticSearchPanel({ adapter, selectedPath, onOpen, onDraftDirtyChange }) {
  const [directory, setDirectory] = useState('');
  const [paths, setPaths] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancellable, setCancellable] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const pending = useRef(null); const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; onDraftDirtyChange?.(false); }; }, [onDraftDirtyChange]);
  useEffect(() => { onDraftDirtyChange?.(busy || Boolean(directory && directory !== status?.modelDirectory)); }, [busy, directory, status, onDraftDirtyChange]);
  const run = async (action, canCancel = false) => {
    if (pending.current) return;
    const operation = { id: canCancel ? crypto.randomUUID() : null, cancelling: false };
    pending.current = operation; setBusy(true); setCancellable(canCancel); setError('');
    try { await action(operation.id); if (alive.current) setError(''); }
    catch (cause) { if (alive.current) setError(messages[cause?.message] ?? '语义检索未完成，请核对所选文件、模型和读取范围。'); }
    finally { pending.current = null; if (alive.current) { setBusy(false); setCancellable(false); setCancelling(false); } }
  };
  const cancel = async () => {
    const operation = pending.current;
    if (!operation?.id || operation.cancelling) return;
    operation.cancelling = true;
    setCancelling(true);
    try {
      const outcome = await adapter.cancelSemanticOperation(operation.id);
      if (outcome?.cancelled === true) return;
      if (alive.current && pending.current === operation) setError('未接受取消请求，请查看本次操作的结果。');
    } catch {
      if (alive.current && pending.current === operation) setError('取消请求未能确认，请查看本次操作的结果。');
    }
    if (alive.current && pending.current === operation) {
      operation.cancelling = false;
      setCancelling(false);
    }
  };
  const readStatus = () => run(async () => {
    const next = await adapter.getSemanticSearchStatus();
    if (alive.current) {
      setStatus(next);
      setDirectory(draft => draft || next.modelDirectory || '');
    }
  });
  const relativePaths = () => paths.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  const search = () => run(async (operationId) => {
    setResult(null);
    const next = await adapter.searchSemanticDocuments({ query: query.trim(), relativePaths: relativePaths(), operationId });
    if (alive.current) setResult(next);
  }, true);
  return <details className="archive-settings semantic-search-panel" onToggle={(event) => { if (event.target === event.currentTarget && event.currentTarget.open && !status) readStatus(); }}>
    <summary>本机语义检索</summary>
    <div className="archive-settings-body">
    <p>按意思查找所选 Markdown。正文和索引留在本机，点击“建立索引”才读取所列文件。</p>
    <label>本机模型目录<input value={directory} disabled={busy} onChange={(event) => setDirectory(event.target.value)} /></label>
    <button type="button" className="button" disabled={busy || !directory.trim()} onClick={() => run(async () => { const next = await adapter.configureSemanticSearchModel(directory.trim()); if (alive.current) { setStatus(next); setDirectory(next.modelDirectory); } })}>核对模型文件</button>
    <label>索引范围：每行一个档案相对路径<textarea rows={3} value={paths} disabled={busy} onChange={(event) => setPaths(event.target.value)} placeholder="02-项目档案/项目名/当前状态.md" /></label>
    <div className="archive-heading-actions"><button type="button" className="button" disabled={busy || !selectedPath?.endsWith('.md')} onClick={() => setPaths((old) => [...new Set([...old.split(/\r?\n/).filter(Boolean), selectedPath])].join('\n'))}>加入当前文件</button><button type="button" className="button" disabled={busy || !status?.modelDirectory || !paths.trim()} onClick={() => run(async (operationId) => { const next = await adapter.indexSemanticDocuments({ relativePaths: relativePaths(), operationId }); if (alive.current) { setStatus(next); setResult(null); } }, true)}>建立／刷新索引</button></div>
    {status && <small>已索引 {status.documents.length} 份文件；模型 {status.model.id}。索引辅助定位，原文仍是依据。</small>}
    {status?.outdatedDocumentCount > 0 && <p role="status">有 {status.outdatedDocumentCount} 份旧版索引未使用，请填写所需文件后点击“建立／刷新索引”。</p>}
    <label>按意思提问<input maxLength={200} value={query} disabled={busy} onChange={(event) => setQuery(event.target.value)} placeholder="例如：上次为什么暂停？" /></label>
    <div className="archive-heading-actions"><button type="button" className="button" disabled={busy || !query.trim() || !paths.trim()} onClick={search}>检索所列文件</button><button type="button" className="text-link" disabled={busy} onClick={() => { setPaths(''); setQuery(''); setDirectory(status?.modelDirectory ?? ''); setResult(null); }}>清空草稿</button></div>
    {busy && <div className="archive-heading-actions"><p role="status">{cancelling ? '正在取消，等待本机操作结束…' : '正在本机处理…'}</p>{cancellable && <button type="button" className="button" disabled={cancelling} onClick={() => { void cancel(); }}>取消当前操作</button>}</div>}{error && <p role="alert">{error}</p>}
    {result && <div>
      {result.hits.length ? result.hits.map((hit) => <section key={hit.relativePath}><button type="button" className="text-link" disabled={busy} onClick={() => onOpen(hit)}>{hit.relativePath} · 第 {hit.line} 行</button><p>{hit.text}</p></section>) : <p>{result.status === 'not-indexed' ? '这些文件尚未建立索引。' : result.status === 'outdated-index' ? '这些文件的索引版本已变化，请先建立／刷新索引。' : '没有可用结果。'}</p>}
      {result.stalePaths?.length > 0 && <p>原文有变化，请刷新这些文件的索引。{result.stalePaths.join('、')}</p>}
      {result.unavailablePaths?.length > 0 && <p>原路径找不到文件，请核对路径。{result.unavailablePaths.join('、')}</p>}
    </div>}
    </div>
  </details>;
}
