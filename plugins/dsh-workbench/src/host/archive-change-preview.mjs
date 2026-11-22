import { archiveDocumentLines } from '../shared/archive-passage.mjs';

const MAX_LINES = 40;
const MAX_CHARS = 4096;

export function archiveChangePreview(baseline, proposal) {
  if (baseline === proposal) return { kind: 'unchanged' };
  const before = archiveDocumentLines(baseline);
  const after = archiveDocumentLines(proposal);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  if (beforeEnd === start && afterEnd === start) return { kind: 'line-endings' };
  const section = (lines, end) => {
    const count = end - start;
    const text = lines.slice(start, Math.min(end, start + MAX_LINES)).join('\n');
    const preview = text.slice(0, MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');
    return { count, text: preview, truncated: count > MAX_LINES || text.length > preview.length };
  };
  return { kind: 'lines', startLine: start + 1, before: section(before, beforeEnd), after: section(after, afterEnd) };
}
