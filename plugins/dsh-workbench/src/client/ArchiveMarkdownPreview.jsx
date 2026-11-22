import React, { useEffect, useRef, useState } from 'react';
import { archiveDocumentLines, validArchiveLineRange } from '../shared/archive-passage.mjs';

export function ArchiveMarkdownPreview({ adapter, preview, cardId, bindingId, busy, onSaved }) {
  const [expanded, setExpanded] = useState(false);
  const [showFull, setShowFull] = useState(false);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const { passage, contentSha256, truncated, text, relativePath } = preview;
  const lines = archiveDocumentLines(text);
  const exact = passage && !truncated && contentSha256 === passage.contentSha256
    && validArchiveLineRange(passage.startLine, passage.endLine, lines.length);
  const rangeStart = Number(start), rangeEnd = end ? Number(end) : rangeStart;
  const valid = validArchiveLineRange(rangeStart, rangeEnd, lines.length)
    && lines.slice(rangeStart - 1, rangeEnd).some((line) => line.trim());
  const canCite = Boolean(bindingId && contentSha256 && !truncated && typeof adapter.cardArchivePassages === 'function');
  const save = async () => {
    if (!valid || !canCite || !cardId || busy || saving) return;
    setSaving(true); setFeedback(null);
    try {
      await adapter.cardArchivePassages(cardId, { operation: 'save', relativePath, bindingId,
        contentSha256, startLine: rangeStart, endLine: rangeEnd });
      setFeedback({ text: '已保存到所选业务卡的资料引用。' });
      onSaved?.();
    } catch (error) {
      const text = /archive-passage-version-changed|archive-binding-changed/.test(error?.message ?? '')
        ? '原文版本或档案位置已变化，请重新打开文件后选择行号。'
        : /archive-passage-limit/.test(error?.message ?? '') ? '这张卡片的段落引用已达上限，可移除旧引用后再试。'
          : '未能保存引用，请核对业务卡和所选行。';
      setFeedback({ text, error: true });
    } finally { setSaving(false); }
  };
  const focused = exact && !showFull && !expanded;
  const focusedText = useRef(null);
  useEffect(() => { if (exact) focusedText.current?.scrollIntoView?.({ block: 'nearest' }); }, [exact, passage?.id]);
  const first = focused ? Math.max(0, passage.startLine - 3) : 0;
  const last = focused ? Math.min(lines.length, passage.endLine + 2) : lines.length;
  const numbered = (line, index) => `${index + 1} │ ${line}\n`;
  return <>
    {passage && (exact
      ? <p role="status">已定位 · 第 {passage.startLine}–{passage.endLine} 行</p>
      : <p className="archive-restricted-note" role="status">原文版本已变化，原引用行号待核对。下面显示当前原文。</p>)}
    <div className="archive-text-preview"><pre tabIndex={0} aria-label={focused ? '引用段落和上下文' : 'Markdown 原文'}>
      {focused ? <>
        {lines.slice(first, passage.startLine - 1).map((line, index) => numbered(line, first + index)).join('')}
        <mark ref={focusedText}>{lines.slice(passage.startLine - 1, passage.endLine).map((line, index) => numbered(line, passage.startLine - 1 + index)).join('')}</mark>
        {lines.slice(passage.endLine, last).map((line, index) => numbered(line, passage.endLine + index)).join('')}
      </> : expanded ? lines.map(numbered).join('') : text}
    </pre>{truncated && <small>文件较长，显示内容已截断。</small>}</div>
    {exact && !expanded && <button className="text-link" type="button" onClick={() => setShowFull(!showFull)}>{showFull ? '返回引用段落' : '查看完整原文'}</button>}
    {canCite && <details className="archive-passage-editor" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>引用 Markdown 段落</summary>
      <p>{cardId ? '按预览中的行号选择要引用的段落。' : '先在下方选择业务卡片，再保存所选行。'}</p>
      <div className="archive-passage-range">
        <label>起始行<input type="number" min="1" max={lines.length} step="1" disabled={busy || saving} value={start} onChange={(event) => { setStart(event.target.value); setFeedback(null); }} /></label>
        <label>结束行（可选）<input type="number" min="1" max={lines.length} step="1" disabled={busy || saving} value={end} onChange={(event) => { setEnd(event.target.value); setFeedback(null); }} /></label>
      </div>
      {start && !valid && <small>请选择包含内容的连续 1–80 行。</small>}
      <button className="button" type="button" disabled={busy || saving || !cardId || !valid} onClick={save}>{saving ? '正在保存…' : '保存段落引用'}</button>
      {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
    </details>}
  </>;
}
