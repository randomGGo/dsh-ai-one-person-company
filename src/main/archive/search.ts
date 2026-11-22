import type { SearchHit } from '../../shared/types';
import type { IndexedDoc } from './scanner';

const SNIPPET_RADIUS = 70;

function snippetAround(text: string, index: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(text.length, index + SNIPPET_RADIUS * 2);
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${raw}${end < text.length ? '…' : ''}`;
}

/**
 * 本地关键词检索：大小写不敏感的子串匹配，标题权重最高。
 * 不调用外部服务，不把档案正文发到本机以外。
 */
export function searchDocs(docs: IndexedDoc[], query: string, limit = 40): SearchHit[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return [];
  const tokens = normalized.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return [];

  const hits: SearchHit[] = [];
  for (const doc of docs) {
    const title = doc.title.toLowerCase();
    const headings = doc.headings.join('\n').toLowerCase();
    const body = doc.text.toLowerCase();
    let score = 0;
    let firstIndex = -1;

    for (const token of tokens) {
      let tokenScore = 0;
      if (title.includes(token)) tokenScore += 6;
      if (headings.includes(token)) tokenScore += 3;
      let from = 0;
      let occurrences = 0;
      let index = body.indexOf(token, from);
      while (index !== -1 && occurrences < 20) {
        occurrences += 1;
        if (firstIndex === -1) firstIndex = index;
        from = index + token.length;
        index = body.indexOf(token, from);
      }
      tokenScore += occurrences;
      if (tokenScore === 0) {
        score = 0;
        break;
      }
      score += tokenScore;
    }

    if (score <= 0) continue;
    hits.push({
      relPath: doc.relPath,
      title: doc.title,
      category: doc.category,
      projectName: doc.projectName,
      score,
      snippet:
        firstIndex >= 0
          ? snippetAround(doc.text, firstIndex)
          : snippetAround(doc.text, 0),
    });
  }

  hits.sort((a, b) => b.score - a.score || (a.relPath < b.relPath ? -1 : 1));
  return hits.slice(0, limit);
}
