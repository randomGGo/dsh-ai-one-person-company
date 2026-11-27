import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArchiveReferenceRemoval } from './ArchiveReferenceRemoval.jsx';
import { useArchiveReferenceList } from './use-archive-reference-list.mjs';
import { readWithDeadline } from './workspace-read.mjs';

function ReferenceReadFeedback({ label, read }) {
  if (read.phase === 'loading') return <p role="status">正在读取{label}…</p>;
  if (read.phase === 'failed') return <p role="alert">{label}读取{read.timedOut ? '超时' : '失败'}。{read.items && '下方保留上次读取结果。'}请刷新引用。</p>;
  return null;
}

export function CardReferencesPanel({ adapter, cardId, busy, archiveBindingId, refreshRevision, onAction, onOpenArchive, onDraftDirtyChange }) {
  const [open, setOpen] = useState(false);
  const [relativePath, setRelativePath] = useState('');
  const refreshControl = useRef(null);
  const scope = `${archiveBindingId}:${cardId}`;
  const listFiles = useCallback(() => adapter.listCardArchiveLinks(cardId), [adapter, cardId]);
  const listPassages = useCallback(() => adapter.cardArchivePassages?.(cardId, { operation: 'list' }) ?? [], [adapter, cardId]);
  const files = useArchiveReferenceList(scope, listFiles, open, refreshRevision);
  const passages = useArchiveReferenceList(scope, listPassages, open, refreshRevision);
  const loading = [files, passages].some((read) => read.phase === 'loading');
  const loaded = [files, passages].every((read) => read.phase === 'loaded');
  useEffect(() => () => onDraftDirtyChange(false), [onDraftDirtyChange]);
  useEffect(() => { onDraftDirtyChange(Boolean(relativePath.trim())); }, [relativePath, onDraftDirtyChange]);

  const save = () => onAction(async () => {
    try {
      files.replace(await adapter.saveCardArchiveLink(cardId, relativePath.trim(), archiveBindingId));
    } catch (error) {
      if (error?.message === 'archive-reference-binding-changed') {
        throw new Error('档案位置已变化。请先清空路径草稿，到「协作档案」核对位置，再重新添加。');
      }
      throw error;
    }
    setRelativePath('');
  }, '资料引用已保存');
  const remove = (path) => onAction(async () => {
    files.replace(await readWithDeadline(() => adapter.removeCardArchiveLink(cardId, path, archiveBindingId)));
  }, '资料引用已移除', () => {});
  const removePassage = (id) => onAction(async () => {
    passages.replace(await readWithDeadline(() => adapter.cardArchivePassages(cardId, { operation: 'remove', id })));
  }, '段落引用已移除', () => {});

  return <details className="card-detail-fold card-references" onToggle={(event) => {
    if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
  }}>
    <summary>资料引用{loaded && <span className="muted"> {files.items.length + passages.items.length} 项</span>}</summary>
    <ReferenceReadFeedback label="文件引用" read={files} />
    {files.items?.length > 0 ? <ul>{files.items.map((link) => <li key={link.relativePath}>
      <button type="button" className="text-link" disabled={busy || Boolean(relativePath.trim()) || files.phase !== 'loaded'}
        onClick={() => onOpenArchive(link.relativePath, null, archiveBindingId)}>{link.relativePath}</button>
      <ArchiveReferenceRemoval label="移除引用" source={link.relativePath} busy={busy || files.phase !== 'loaded'}
        onRemove={() => remove(link.relativePath)} returnFocus={refreshControl} />
    </li>)}</ul> : files.phase === 'loaded' && <p className="empty">暂无整份文件引用。</p>}
    <ReferenceReadFeedback label="段落引用" read={passages} />
    {passages.items?.length > 0 && <ul>{passages.items.map((passage) => {
      const lines = passage.startLine === passage.endLine ? `第 ${passage.startLine} 行` : `第 ${passage.startLine}–${passage.endLine} 行`;
      const source = `${passage.relativePath} · ${lines}`;
      return <li key={passage.id}>
        <button type="button" className="text-link" disabled={busy || Boolean(relativePath.trim()) || passages.phase !== 'loaded' || archiveBindingId !== passage.bindingId}
          onClick={() => onOpenArchive(passage.relativePath, passage)}>
          {source}{archiveBindingId !== passage.bindingId && ' · 旧档案绑定'}
        </button>
        <ArchiveReferenceRemoval label="移除段落引用" source={source} busy={busy || passages.phase !== 'loaded'}
          onRemove={() => removePassage(passage.id)} returnFocus={refreshControl} />
      </li>;
    })}</ul>}
    <div className="card-reference-editor">
      <label>档案相对路径<input value={relativePath} maxLength={1024} disabled={busy}
        placeholder="02-项目档案/项目名/说明.md" onChange={(event) => setRelativePath(event.target.value)} /></label>
      <div className="edit-actions">
        <button type="button" className="button" disabled={busy || files.phase !== 'loaded' || !relativePath.trim()} onClick={save}>添加引用</button>
        <button type="button" className="button" disabled={busy || !relativePath} onClick={() => setRelativePath('')}>清空草稿</button>
        <button ref={refreshControl} type="button" className="text-link" aria-disabled={busy || loading || undefined}
          onClick={() => { if (!busy && !loading) { void files.reload(); void passages.reload(); } }}>刷新引用</button>
      </div>
    </div>
    <small>段落引用在档案 Markdown 预览中添加。任务读取仍按其资料权限核验。</small>
  </details>;
}
