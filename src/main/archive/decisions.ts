/** 决策台账解析：只统计与摘录，不改写原文，也不把 AI 草案当成用户决定 */

export interface ParsedDecisions {
  decidedCount: number;
  pendingCount: number;
  proposalCount: number;
  pendingItems: { id: string | null; text: string }[];
}

type Section = 'decided' | 'pending' | 'proposal' | 'other';

function headingSection(line: string): Section | null {
  const match = /^(#{1,6})\s+(.*)$/.exec(line);
  if (!match) return null;
  const title = match[2];
  if (title.includes('用户已明确决定')) return 'decided';
  if (title.includes('尚未决定')) return 'pending';
  if (title.includes('待评估')) return 'proposal';
  return 'other';
}

function plainText(line: string): string {
  return line
    .replace(/^[-*+]\s+/, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseDecisionLedger(raw: string): ParsedDecisions {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const result: ParsedDecisions = {
    decidedCount: 0,
    pendingCount: 0,
    proposalCount: 0,
    pendingItems: [],
  };
  let section: Section = 'other';

  for (const line of lines) {
    const heading = headingSection(line);
    if (heading) {
      section = heading;
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (!bullet) continue;
    const text = plainText(bullet[1]);
    if (text.length === 0) continue;

    if (section === 'decided') {
      result.decidedCount += 1;
    } else if (section === 'pending') {
      result.pendingCount += 1;
      const id = /^D\d{3}/.exec(text);
      result.pendingItems.push({ id: id ? id[0] : null, text });
    } else if (section === 'proposal') {
      result.proposalCount += 1;
      const id = /^D\d{3}/.exec(text);
      result.pendingItems.push({ id: id ? id[0] : null, text });
    }
  }
  return result;
}
