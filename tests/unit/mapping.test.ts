import { describe, expect, it } from 'vitest';

import { classifyRelPath, getCategoryDef, PITFALLS_REL_PATH } from '../../src/main/archive/mapping';

describe('classifyRelPath', () => {
  it('识别四类贯通资料', () => {
    expect(classifyRelPath('01-个人档案/01-个人背景.md')).toEqual({
      category: 'personal',
      projectName: null,
    });
    expect(classifyRelPath('03-通用方法/00-AI协作核心规则.md')).toEqual({
      category: 'experience',
      projectName: null,
    });
    expect(classifyRelPath(PITFALLS_REL_PATH)).toEqual({
      category: 'pitfalls',
      projectName: null,
    });
    expect(classifyRelPath('02-项目档案/AI工作台/02-计划与当前状态/当前状态.md')).toEqual({
      category: 'projects',
      projectName: 'AI工作台',
    });
  });

  it('识别导航、仅登记与禁止访问目录', () => {
    expect(classifyRelPath('00-入口/00-开始这里.md').category).toBe('navigation');
    expect(classifyRelPath('04-推广/a.md').category).toBe('promotion');
    expect(classifyRelPath('90-历史归档/old.md').category).toBe('history');
    expect(classifyRelPath('99-杂项归档/x.md').category).toBe('blocked');
  });

  it('未知位置不静默归类为四类之一', () => {
    expect(classifyRelPath('docs/readme.md').category).toBe('other');
  });

  it('项目根 README 不归属具体项目', () => {
    expect(classifyRelPath('02-项目档案/README.md')).toEqual({
      category: 'projects',
      projectName: null,
    });
  });
});

describe('category definitions', () => {
  it('包含四类与导航、仅登记、禁止访问', () => {
    const ids = ['personal', 'experience', 'pitfalls', 'projects', 'navigation', 'promotion', 'history', 'blocked'];
    for (const id of ids) {
      expect(getCategoryDef(id as never), id).toBeTruthy();
    }
  });

  it('仅登记与禁止访问策略明确', () => {
    expect(getCategoryDef('promotion')?.policy).toBe('listed-only');
    expect(getCategoryDef('history')?.policy).toBe('listed-only');
    expect(getCategoryDef('blocked')?.policy).toBe('blocked');
    expect(getCategoryDef('personal')?.policy).toBe('indexed');
  });
});
