import { describe, expect, it } from 'vitest';

import {
  extractSectionExcerpt,
  extractStatusDate,
  parseFrontmatter,
  parseMarkdown,
} from '../../src/main/archive/markdown';

const SAMPLE = `---
type: current-state
project: AI工作台
updated: 2026-10-25
---
# 当前状态（2026-10-25）

> 本页记录当前阶段。

## 当前阶段

- 项目处于定位与需求讨论阶段；尚无代码。
- 已确认 **两面** 权限方向。

## 下一步

- 继续讨论。
`;

describe('parseFrontmatter', () => {
  it('解析键值并剥离 frontmatter', () => {
    const { frontmatter, body } = parseFrontmatter(SAMPLE);
    expect(frontmatter.updated).toBe('2026-10-25');
    expect(frontmatter.project).toBe('AI工作台');
    expect(body.startsWith('# 当前状态')).toBe(true);
  });

  it('没有 frontmatter 时原样返回', () => {
    const { frontmatter, body } = parseFrontmatter('# 标题\n正文');
    expect(frontmatter).toEqual({});
    expect(body).toContain('正文');
  });
});

describe('extractStatusDate', () => {
  it('优先使用 frontmatter.updated', () => {
    const parsed = parseMarkdown(SAMPLE);
    expect(parsed.statusDate).toBe('2026-10-25');
  });

  it('无 frontmatter 时从标题取日期', () => {
    const parsed = parseMarkdown('# 当前状态（2026-10-20）\n\n正文');
    expect(parsed.statusDate).toBe('2026-10-20');
  });

  it('没有日期时返回 null', () => {
    const parsed = parseMarkdown('# 无日期\n正文');
    expect(parsed.statusDate).toBeNull();
  });
});

describe('extractSectionExcerpt', () => {
  it('只取目标小节的首段并保留原文语义', () => {
    const { body } = parseFrontmatter(SAMPLE);
    const excerpt = extractSectionExcerpt(body, /当前阶段/);
    expect(excerpt).toContain('项目处于定位与需求讨论阶段');
    expect(excerpt).toContain('已确认 两面 权限方向');
    expect(excerpt).not.toContain('继续讨论');
  });

  it('去掉 wiki 链接语法但保留可读文字', () => {
    const excerpt = extractSectionExcerpt(
      '## 当前阶段\n\n- 见 [[../03-决策台账/决策台账|决策台账]] 与 [[当前状态]]。',
      /当前阶段/,
    );
    expect(excerpt).toBe('见 决策台账 与 当前状态。');
  });

  it('小节不存在时返回 null', () => {
    expect(extractSectionExcerpt('## 其他\n内容', /当前阶段/)).toBeNull();
  });

  it('超长内容截断并加省略号', () => {
    const long = `## 当前阶段\n\n- ${'内容'.repeat(200)}`;
    const excerpt = extractSectionExcerpt(long, /当前阶段/, 60);
    expect(excerpt?.endsWith('…')).toBe(true);
    expect(excerpt?.length).toBeLessThanOrEqual(61);
  });
});

describe('extractStatusDate（边界）', () => {
  it('忽略非日期格式的 updated', () => {
    expect(extractStatusDate('# 无日期', { updated: '待定' })).toBeNull();
  });
});
