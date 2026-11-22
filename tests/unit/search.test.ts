import { describe, expect, it } from 'vitest';

import { searchDocs } from '../../src/main/archive/search';
import type { IndexedDoc } from '../../src/main/archive/scanner';

function makeDoc(overrides: Partial<IndexedDoc> & { relPath: string; text: string }): IndexedDoc {
  const title = overrides.title ?? '未命名';
  return {
    relPath: overrides.relPath,
    title,
    category: overrides.category ?? 'projects',
    projectName: overrides.projectName ?? null,
    bytes: overrides.text.length,
    modifiedAt: '2026-10-25T00:00:00.000Z',
    lineCount: overrides.text.split('\n').length,
    text: overrides.text,
    headings: overrides.headings ?? [],
    parsed: {
      frontmatter: {},
      body: overrides.text,
      title,
      statusDate: null,
      lineCount: 1,
    },
    truncated: false,
  };
}

const DOCS: IndexedDoc[] = [
  makeDoc({
    relPath: '02-项目档案/AI工作台/02-计划与当前状态/当前状态.md',
    title: '当前状态（2026-10-25）',
    text: '项目处于定位与需求讨论阶段；尚无代码。Agent 并发默认同时运行 1 个，可调整。',
    headings: ['当前状态', '当前阶段', '下一步'],
    projectName: 'AI工作台',
  }),
  makeDoc({
    relPath: '03-通用方法/04-跨项目坑总表.md',
    title: '跨项目坑总表',
    category: 'pitfalls',
    text: '常见坑：权限只写在 prompt 里、没有程序强制校验。并发设置要避免越权。',
    headings: ['跨项目坑总表'],
  }),
  makeDoc({
    relPath: '01-个人档案/01-个人背景.md',
    title: '个人背景',
    category: 'personal',
    text: '长期使用 Windows，本机开发与写作。',
    headings: ['个人背景'],
  }),
];

describe('searchDocs', () => {
  it('命中中文关键词并给出片段', () => {
    const hits = searchDocs(DOCS, '并发');
    expect(hits.length).toBe(2);
    expect(hits[0].snippet.length).toBeGreaterThan(0);
    expect(hits[0].snippet).toContain('并发');
  });

  it('标题命中权重高于正文', () => {
    const hits = searchDocs(DOCS, '跨项目坑总表');
    expect(hits[0].relPath).toBe('03-通用方法/04-跨项目坑总表.md');
    // 标题 6 + 标题级 3 + 正文 0
    expect(hits[0].score).toBeGreaterThanOrEqual(9);
  });

  it('多关键词需全部命中', () => {
    expect(searchDocs(DOCS, '并发 Windows')).toHaveLength(0);
    expect(searchDocs(DOCS, '并发 越权')).toHaveLength(1);
  });

  it('空查询与纯空白返回空结果', () => {
    expect(searchDocs(DOCS, '')).toEqual([]);
    expect(searchDocs(DOCS, '   ')).toEqual([]);
  });

  it('无命中返回空数组', () => {
    expect(searchDocs(DOCS, '不存在的词')).toEqual([]);
  });

  it('结果包含来源路径与分类，便于追溯', () => {
    const [hit] = searchDocs(DOCS, 'Windows');
    expect(hit.category).toBe('personal');
    expect(hit.relPath).toContain('01-个人档案');
  });
});
