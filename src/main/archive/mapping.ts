import type { ArchiveCategoryId, CategoryPolicy } from '../../shared/types';
import { isBlockedSegment, LISTED_ONLY_TOP_DIRS, toPosix } from './guard';

/** 踩坑合集是跨项目坑总表，从通用方法中单独成类，便于在总览和档案页区分经验与坑 */
export const PITFALLS_REL_PATH = '03-通用方法/04-跨项目坑总表.md';

export interface CategoryDef {
  id: ArchiveCategoryId;
  name: string;
  roots: string[];
  policy: CategoryPolicy;
  note: string;
}

/**
 * 四类贯通资料 + 导航 / 登记类目录的映射（M1）。
 * 与《2026-10-24-档案升级接入范围与适配草案》一致：只引用正文，不复制成第二权威。
 */
export const CATEGORY_DEFS: CategoryDef[] = [
  {
    id: 'personal',
    name: '个人资料',
    roots: ['01-个人档案'],
    policy: 'indexed',
    note: '引用 01-个人档案 权威页面，仅索引 Markdown 正文',
  },
  {
    id: 'experience',
    name: '经验总结',
    roots: ['03-通用方法'],
    policy: 'indexed',
    note: '03-通用方法 中的规则与方法文档；跨项目坑总表单独归入踩坑合集',
  },
  {
    id: 'pitfalls',
    name: '踩坑合集',
    roots: [PITFALLS_REL_PATH],
    policy: 'indexed',
    note: '跨项目坑总表按原文引用',
  },
  {
    id: 'projects',
    name: '项目管理',
    roots: ['02-项目档案'],
    policy: 'indexed',
    note: '按项目目录索引入口、当前状态、决策台账与执行记录',
  },
  {
    id: 'navigation',
    name: '导航与优先级',
    roots: ['00-入口'],
    policy: 'indexed',
    note: '跨项目导航、当前优先级与索引入口',
  },
  {
    id: 'promotion',
    name: '推广素材（仅登记）',
    roots: ['04-推广'],
    policy: 'listed-only',
    note: '本轮只登记目录，不读取正文；需要时另行授权',
  },
  {
    id: 'history',
    name: '历史归档（仅登记）',
    roots: ['90-历史归档'],
    policy: 'listed-only',
    note: '历史材料用于追溯，不作为当前事实，不进入默认索引',
  },
  {
    id: 'blocked',
    name: '敏感原始资料（禁止访问）',
    roots: ['99-杂项归档'],
    policy: 'blocked',
    note: '程序默认拒绝读取，未在本轮索引或读取',
  },
  {
    id: 'other',
    name: '其他未分类',
    roots: [],
    policy: 'indexed',
    note: '位置未纳入四类映射的 Markdown，显式列出而不静默丢弃',
  },
];

export function getCategoryDef(id: ArchiveCategoryId): CategoryDef | undefined {
  return CATEGORY_DEFS.find((c) => c.id === id);
}

export interface ClassifiedPath {
  category: ArchiveCategoryId;
  projectName: string | null;
}

/** 依据档案内相对路径（posix）判定类别与所属项目 */
export function classifyRelPath(relPath: string): ClassifiedPath {
  const normalized = toPosix(relPath);
  const segments = normalized.split('/').filter(Boolean);
  const top = segments[0] ?? '';

  if (top === '02-项目档案') {
    const projectName = segments.length > 2 ? segments[1] : null;
    return { category: 'projects', projectName };
  }
  if (top === '01-个人档案') return { category: 'personal', projectName: null };
  if (top === '03-通用方法') {
    return {
      category: normalized === PITFALLS_REL_PATH ? 'pitfalls' : 'experience',
      projectName: null,
    };
  }
  if (top === '00-入口') return { category: 'navigation', projectName: null };
  if (LISTED_ONLY_TOP_DIRS.has(top)) {
    return { category: top === '04-推广' ? 'promotion' : 'history', projectName: null };
  }
  if (top === '99-杂项归档') return { category: 'blocked', projectName: null };
  return { category: 'other', projectName: null };
}

/** 该相对目录是否属于「仅登记」或禁止访问范围（不进入索引，不读取正文） */
export function isNonIndexableTopDir(topDir: string): boolean {
  return LISTED_ONLY_TOP_DIRS.has(topDir) || topDir === '99-杂项归档';
}

export function shouldSkipDirName(name: string): boolean {
  return name.startsWith('.') || isBlockedSegment(name);
}
