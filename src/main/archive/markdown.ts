/** 最小 Markdown 解析：只取标题、frontmatter、状态日期与段落摘录，不做渲染 */

export interface ParsedMarkdown {
  frontmatter: Record<string, string>;
  body: string;
  title: string | null;
  statusDate: string | null;
  lineCount: number;
}

const FRONTMATTER_KEYS = /^[\w\u4e00-\u9fa5-]+$/;

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function parseFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
  const text = stripBom(raw).replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) return { frontmatter: {}, body: text };
  const end = text.indexOf('\n---', 4);
  if (end === -1) return { frontmatter: {}, body: text };
  const head = text.slice(4, end);
  const body = text.slice(end + 4).replace(/^\n/, '');
  const frontmatter: Record<string, string> = {};
  for (const line of head.split('\n')) {
    const match = /^([^\s:][^:]*):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1].trim();
    if (!FRONTMATTER_KEYS.test(key)) continue;
    frontmatter[key] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return { frontmatter, body };
}

export function firstHeading(body: string): string | null {
  const match = /^#\s+(.+?)\s*$/m.exec(body);
  return match ? match[1].replace(/[*_`]/g, '').trim() : null;
}

/** 从标题或 frontmatter 中取状态日期，例如 `# 当前状态（2026-10-25）` */
export function extractStatusDate(body: string, frontmatter: Record<string, string>): string | null {
  for (const key of ['updated', 'date', '更新']) {
    const value = frontmatter[key];
    if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  }
  const heading = firstHeading(body);
  const candidates = [heading ?? '', body.slice(0, 2000)];
  for (const text of candidates) {
    const match = /(\d{4}-\d{2}-\d{2})/.exec(text);
    if (match) return match[1];
  }
  return null;
}

/**
 * 取指定小节的首段摘录，保持原文，不重写。
 * 只匹配 2 级及更深的标题，避免把文档大标题当成小节。
 * 用于项目卡的「当前阶段」等来源可追溯的状态显示。
 */
export function extractSectionExcerpt(
  body: string,
  headingPattern: RegExp,
  maxChars = 180,
): string | null {
  const lines = body.split('\n');
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
    if (match && match[1].length >= 2 && headingPattern.test(match[2])) {
      start = i + 1;
      level = match[1].length;
      break;
    }
  }
  if (start === -1) return null;

  const collected: string[] = [];
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = /^(#{1,6})\s+/.exec(line);
    if (heading && heading[1].length <= level) break;
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      if (collected.length > 0) break;
      continue;
    }
    collected.push(trimmed);
    if (collected.join(' ').length > maxChars) break;
  }
  if (collected.length === 0) return null;

  let text = collected
    .join(' ')
    .replace(/^[-*+]\s+/, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}…`;
  return text;
}

/** 取文档 H1 之后的第一段可读正文，作为没有标准小节时的兜底摘录 */
export function firstParagraph(body: string, maxChars = 180): string | null {
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('>')) continue;
    const text = trimmed
      .replace(/^[-*+]\s+/, '')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length === 0) continue;
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  }
  return null;
}

export function parseMarkdown(raw: string): ParsedMarkdown {  const { frontmatter, body } = parseFrontmatter(raw);
  return {
    frontmatter,
    body,
    title: firstHeading(body),
    statusDate: extractStatusDate(body, frontmatter),
    lineCount: body.split('\n').length,
  };
}
