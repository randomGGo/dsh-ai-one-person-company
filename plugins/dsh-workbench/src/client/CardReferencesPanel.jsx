import React, { useCallback, useEffect, useRef, useState } from 'react';

export function CardReferencesPanel({ adapter, cardId, busy, archiveBindingId, refreshRevision, onAction, onOpenArchive, onDraftDirtyChange }) {
  const [links, setLinks] = useState([]);
  const [passages, setPassages] = useState([]);
  const [passageError, setPassageError] = useState(false);
  const [status, setStatus] = useState('idle');
  const [relativePath, setRelativePath] = useState('');
  const [error, setError] = useState('');
  const alive = useRef(true);
  const requestSequence = useRef(0);
  const details = useRef(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; onDraftDirtyChange(false); }; }, [onDraftDirtyChange]);
  useEffect(() => { onDraftDirtyChange(Boolean(relativePath.trim())); }, [relativePath, onDraftDirtyChange]);

  const load = useCallback(async () => {
    const request = ++requestSequence.current;
    setStatus('loading'); setError('');
    try {
      const [files, excerpts] = await Promise.allSettled([
        adapter.listCardArchiveLinks(cardId),
        adapter.cardArchivePassages?.(cardId, { operation: 'list' }) ?? [],
      ]);
      if (!alive.current || request !== requestSequence.current) return;
      if (files.status === 'fulfilled') { setLinks(files.value); setStatus('loaded'); }
      else { setStatus('failed'); setError('文件引用读取失败，请重试。'); }
      setPassageError(excerpts.status === 'rejected');
      if (excerpts.status === 'fulfilled') setPassages(excerpts.value);
    } catch {
      if (alive.current && request === requestSequence.current) { setStatus('failed'); setError('资料引用读取失败，请重试。'); }
    }
  }, [adapter, cardId]);
  useEffect(() => { if (details.current?.open) void load(); }, [load, refreshRevision]);
  const save = () => onAction(async () => {
    const result = await adapter.saveCardArchiveLink(cardId, relativePath.trim());
    if (alive.current) { setLinks(result); setRelativePath(''); setStatus('loaded'); setError(''); }
  }, '资料引用已保存');
  const remove = (path) => onAction(async () => {
    const result = await adapter.removeCardArchiveLink(cardId, path);
    if (alive.current) { setLinks(result); setStatus('loaded'); setError(''); }
  }, '资料引用已移除');
  const removePassage = (id) => onAction(async () => {
    const result = await adapter.cardArchivePassages(cardId, { operation: 'remove', id });
    if (alive.current) {
      setPassages(result);
      setPassageError(false);
      if (details.current?.open) void load();
    }
  }, '段落引用已移除');

  return <details ref={details} className="card-detail-fold card-references" onToggle={(event) => { if (event.currentTarget.open) void load(); }}>
    <summary>资料引用{status === 'loaded' && <span className="muted"> {links.length + passages.length} 项</span>}</summary>
    {status === 'loading' && <p>正在读取引用…</p>}
    {error && <p role="alert">{error}</p>}
    {status === 'loaded' && (links.length ? <ul>{links.map((link) => <li key={link.relativePath}><button type="button" className="text-link" disabled={busy || Boolean(relativePath.trim())} onClick={() => onOpenArchive(link.relativePath)}>{link.relativePath}</button><button type="button" className="button" disabled={busy} onClick={() => remove(link.relativePath)}>移除引用</button></li>)}</ul> : <p className="empty">暂无整份文件引用。</p>)}
    {passageError && <p role="alert">段落引用读取失败，请刷新引用。</p>}
    {!passageError && passages.length > 0 && <ul>{passages.map((passage) => <li key={passage.id}>
      <button type="button" className="text-link" disabled={busy || Boolean(relativePath.trim()) || archiveBindingId !== passage.bindingId} onClick={() => onOpenArchive(passage.relativePath, passage)}>
        {passage.relativePath} · {passage.startLine === passage.endLine ? `第 ${passage.startLine} 行` : `第 ${passage.startLine}–${passage.endLine} 行`}
        {archiveBindingId !== passage.bindingId && ' · 旧档案绑定'}
      </button><button type="button" className="button" disabled={busy} onClick={() => removePassage(passage.id)}>移除段落引用</button>
    </li>)}</ul>}
    <div className="card-reference-editor"><label>档案相对路径<input value={relativePath} maxLength={1024} disabled={busy || status === 'loading'} placeholder="02-项目档案/项目名/说明.md" onChange={(event) => setRelativePath(event.target.value)} /></label><div className="edit-actions"><button type="button" className="button" disabled={busy || status !== 'loaded' || !relativePath.trim()} onClick={save}>添加引用</button><button type="button" className="button" disabled={busy || !relativePath} onClick={() => setRelativePath('')}>清空草稿</button><button type="button" className="text-link" disabled={busy || status === 'loading'} onClick={load}>刷新引用</button></div></div>
    <small>段落引用在档案 Markdown 预览中添加。任务读取仍按其资料权限核验。</small>
  </details>;
}
