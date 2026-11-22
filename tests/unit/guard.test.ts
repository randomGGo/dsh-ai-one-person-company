import { describe, expect, it } from 'vitest';

import {
  ArchiveAccessError,
  isBlockedSegment,
  normalizeRelPath,
  resolveInsideRoot,
  toPosix,
} from '../../src/main/archive/guard';

const ROOT = 'C:\\fixture\\archive';

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArchiveAccessError);
    expect((error as ArchiveAccessError).code).toBe(code);
    return;
  }
  throw new Error(`expected ArchiveAccessError(${code}) but nothing was thrown`);
}

describe('normalizeRelPath', () => {
  it('保留正常相对路径并统一分隔符', () => {
    expect(normalizeRelPath('02-项目档案\\AI工作台\\当前状态.md')).toBe(
      '02-项目档案/AI工作台/当前状态.md',
    );
    expect(normalizeRelPath('./01-个人档案//01-个人背景.md')).toBe('01-个人档案/01-个人背景.md');
  });

  it('拒绝绝对路径与盘符', () => {
    expectCode(() => normalizeRelPath('C:/Windows/win.ini'), 'outside-root');
    expectCode(() => normalizeRelPath('/etc/passwd'), 'outside-root');
  });

  it('拒绝路径上跳', () => {
    expectCode(() => normalizeRelPath('../secret.md'), 'outside-root');
    expectCode(() => normalizeRelPath('02-项目档案/../../secret.md'), 'outside-root');
  });

  it('任何层级命中 99-* 都拒绝', () => {
    expectCode(() => normalizeRelPath('99-杂项归档/a.md'), 'blocked-segment');
    expectCode(() => normalizeRelPath('02-项目档案/绿盟工作知识/99-原始资料/a.md'), 'blocked-segment');
  });

  it('拒绝隐藏缓存与桥接目录', () => {
    expectCode(() => normalizeRelPath('.obsidian/workspace.md'), 'blocked-segment');
    expectCode(() => normalizeRelPath('.workbuddy/state.json'), 'blocked-segment');
    expectCode(() => normalizeRelPath('CodeBuddy桥接/a.md'), 'blocked-segment');
    expectCode(() => normalizeRelPath('node_modules/x.md'), 'blocked-segment');
  });

  it('空路径与 NUL 抛 invalid-path', () => {
    expectCode(() => normalizeRelPath(''), 'invalid-path');
    expectCode(() => normalizeRelPath('a\0b.md'), 'invalid-path');
  });
});

describe('resolveInsideRoot', () => {
  it('根目录内路径解析成功', () => {
    const resolved = resolveInsideRoot(ROOT, '01-个人档案/01-个人背景.md');
    expect(toPosix(resolved)).toContain('/fixture/archive/01-个人档案/01-个人背景.md');
  });

  it('拒绝解析到根目录之外', () => {
    expectCode(() => resolveInsideRoot(ROOT, '02-项目档案/../../../etc/passwd'), 'outside-root');
  });
});

describe('isBlockedSegment', () => {
  it('命中策略目录', () => {
    expect(isBlockedSegment('99-杂项归档')).toBe(true);
    expect(isBlockedSegment('99-原始资料')).toBe(true);
    expect(isBlockedSegment('.obsidian')).toBe(true);
    expect(isBlockedSegment('01-个人档案')).toBe(false);
    expect(isBlockedSegment('04-推广')).toBe(false);
  });
});
