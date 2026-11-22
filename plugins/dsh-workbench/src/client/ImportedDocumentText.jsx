import React, { useEffect, useRef, useState } from 'react';

export function sourceLocationLabel(location) {
  if (location.kind === 'pdf-page') return `第 ${location.number} 页 · ${location.method === 'ocr' ? '整页 OCR' : '文本层'}`;
  if (location.kind === 'docx-table-row') return `表 ${location.table} · 第 ${location.number} 行`;
  return `正文段落 ${location.number}`;
}

function matchingLocationIndex(layout, match) {
  const location = layout?.locations[match?.index];
  return location && match.start >= location.start && match.end <= location.end ? match.index : -1;
}

export function ImportedDocumentText({ document, matches = [], matchesTruncated = false }) {
  const layout = document.layout;
  const body = layout ? document.text.slice(layout.textStart, layout.textStart + layout.textLength) : document.text;
  const verifiedMatches = matches.filter((match) => match?.documentSha256 && match.documentSha256 === document.documentSha256
    && Number.isSafeInteger(match.start) && Number.isSafeInteger(match.end)
    && match.start >= 0 && match.start < match.end && match.end <= body.length);
  const [selectedMatch, setSelectedMatch] = useState(0);
  const verifiedMatch = verifiedMatches[selectedMatch];
  const matchedIndex = matchingLocationIndex(layout, verifiedMatch);
  const [selected, setSelected] = useState(() => matchedIndex);
  const preview = useRef(null);
  const highlight = useRef(null);
  useEffect(() => {
    if (highlight.current) preview.current?.focus();
  }, []);
  useEffect(() => {
    highlight.current?.scrollIntoView?.({ block: 'nearest' });
  }, [verifiedMatch, selected]);
  const location = layout?.locations[selected];
  const start = location?.start ?? 0;
  const end = location?.end ?? body.length;
  const showMatch = verifiedMatch && verifiedMatch.start >= start && verifiedMatch.end <= end;
  return <div className="archive-import-text">
    {verifiedMatches.length > 1 && <label>检索命中<select value={selectedMatch} onChange={(event) => {
      const index = Number(event.target.value);
      setSelectedMatch(index);
      setSelected(matchingLocationIndex(layout, verifiedMatches[index]));
    }}>
      {selectedMatch === -1 && <option value={-1} disabled>手动浏览</option>}
      {verifiedMatches.map((match, index) => {
        const location = layout?.locations[matchingLocationIndex(layout, match)];
        return <option key={match.start} value={index}>第 {index + 1} 处 · {location ? sourceLocationLabel(location) : '提取文本'}</option>;
      })}
    </select></label>}
    {layout?.locations.length > 0 && <label>原文位置<select value={selected} onChange={(event) => {
      setSelected(Number(event.target.value));
      if (verifiedMatches.length > 1) setSelectedMatch(-1);
    }}>
      <option value={-1}>全部提取文本</option>
      {layout.locations.map((part, index) => <option value={index} key={index}>{sourceLocationLabel(part)}</option>)}
    </select></label>}
    {layout?.truncated && <small>部分段落超出定位记录上限，可在全部提取文本中查看。</small>}
    {matches.length > 0 && verifiedMatches.length === 0 && <small role="status">这条搜索结果对应的提取版本无法核对。</small>}
    {matchesTruncated && verifiedMatches.length > 0 && <small>仅显示前 {verifiedMatches.length} 处命中，可用更具体的关键词检索。</small>}
    {verifiedMatch && matchedIndex < 0 && <small role="status">命中位置已在提取文本中核对，原件页码或段落未登记。</small>}
    <pre ref={preview} tabIndex={0} aria-label={location ? sourceLocationLabel(location) : '提取文本'}>
      {showMatch ? <>{body.slice(start, verifiedMatch.start)}<mark ref={highlight}>{body.slice(verifiedMatch.start, verifiedMatch.end)}</mark>{body.slice(verifiedMatch.end, end)}</>
        : location ? body.slice(location.start, location.end) || '这一处没有提取到文字。'
          : body || '提取结果为空。'}
    </pre>
  </div>;
}

export function DownloadImportedSource({ adapter, document, busy }) {
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const download = async () => {
    setReading(true);
    setError('');
    try {
      const source = await adapter.readImportedDocumentSource({ id: document.id, sha256: document.sha256 });
      const bytes = Uint8Array.from(atob(source.base64), (char) => char.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      try {
        const link = globalThis.document.createElement('a');
        link.href = url; link.download = source.name; link.click();
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    } catch {
      setError('无法保存已核对的原件副本，请核对本机资料库。');
    } finally { setReading(false); }
  };
  return <>
    <button className="button" type="button" disabled={busy || reading} onClick={() => void download()}>{reading ? '正在核对副本…' : '下载已核验的原件副本'}</button>
    {error && <small role="alert">{error}</small>}
  </>;
}
