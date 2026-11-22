import fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';

import type {
  ArchiveCategoryId,
  ArchiveCategoryInfo,
  DocMeta,
  ProjectSourceRef,
  ProjectState,
  ProjectSummary,
} from '../../shared/types';
import type { ParsedDecisions } from './decisions';
import { parseDecisionLedger } from './decisions';
import {
  BLOCKED_TOP_DIRS,
  isBlockedSegment,
  LISTED_ONLY_TOP_DIRS,
  toPosix,
} from './guard';
import {
  CATEGORY_DEFS,
  classifyRelPath,
  shouldSkipDirName,
} from './mapping';
import {
  extractSectionExcerpt,
  firstParagraph,
  parseMarkdown,
  type ParsedMarkdown,
} from './markdown';
import { readTrustedText } from './resource-access';

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_DEPTH = 16;

/** 测试夹具目录：其他项目的历史验收快照，含演示档案；默认不纳入索引，但必须显式登记 */
const FIXTURE_DIR_NAMES = new Set(['fixtures', 'fixture']);

export type ExclusionReason = 'fixture' | 'depth';

export interface ExcludedDir {
  relPath: string;
  reason: ExclusionReason;
  markdownCount: number;
}

export interface IndexedDoc extends DocMeta {
  text: string;
  headings: string[];
  parsed: ParsedMarkdown;
  truncated: boolean;
  /**
   * 扫描时实际打开对象的身份（dev+ino）与硬链接计数。
   *
   * M2-B2A-R1：纳管清单必须绑定到**对象**，否则路径别名 / 硬链接可以让
   * 未纳管（含 scanner 排除、D052 目录）的内容冒充已纳管文档。
   */
  objectIdentity?: { dev: string; ino: string; nlink: string };
}

export interface ScanResult {
  archiveRoot: string;
  docs: IndexedDoc[];
  categories: ArchiveCategoryInfo[];
  projects: ProjectSummary[];
  decisions: Map<string, ParsedDecisions>;
  skippedFiles: number;
  excludedDirs: ExcludedDir[];
  listedOnlyCounts: Record<string, number>;
  blockedRoots: string[];
  scannedAt: string;
}

interface WalkEntry {
  relPath: string;
  absPath: string;
  size: number;
  mtimeMs: number;
}

interface WalkSkip {
  relPath: string;
  reason: ExclusionReason;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function isMarkdownFile(name: string): boolean {
  return /\.md$/i.test(name);
}

function isFixtureDir(name: string): boolean {
  return FIXTURE_DIR_NAMES.has(name.toLowerCase());
}

async function walk(
  rootAbs: string,
  relBase: string,
  depth = 0,
  skips?: WalkSkip[],
): Promise<WalkEntry[]> {
  if (depth > MAX_DEPTH) {
    skips?.push({ relPath: relBase, reason: 'depth' });
    return [];
  }
  const dirAbs = relBase ? path.join(rootAbs, ...relBase.split('/')) : rootAbs;
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dirAbs, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: WalkEntry[] = [];
  for (const entry of entries) {
    const childRel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (shouldSkipDirName(entry.name)) continue;
      if (isFixtureDir(entry.name)) {
        skips?.push({ relPath: childRel, reason: 'fixture' });
        continue;
      }
      out.push(...(await walk(rootAbs, childRel, depth + 1, skips)));
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const stat = await fs.stat(path.join(dirAbs, entry.name));
      out.push({
        relPath: childRel,
        absPath: path.join(dirAbs, entry.name),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // 文件在扫描期间消失时跳过，避免整个索引失败
    }
  }
  return out;
}

/** 仅按文件名统计，不读取正文；用于「仅登记」目录与被排除目录 */
async function countFiles(
  rootAbs: string,
  relBase: string,
): Promise<{ markdown: number; other: number }> {
  const files = await walk(rootAbs, relBase);
  let markdown = 0;
  let other = 0;
  for (const file of files) {
    if (isMarkdownFile(file.relPath)) markdown += 1;
    else other += 1;
  }
  return { markdown, other };
}

/**
 * 扫描阶段读取文档正文。
 *
 * 复用与 readDoc 相同的可信读取边界（readTrustedText）：索引阶段的读取同样会解析
 * 重解析点并拒绝根外 / 禁止段目标，而不是只看 Dirent 的类型判断。这样「扫描时」与
 * 「扫描后读取时」使用的是同一套最终目标校验，不会出现扫描入口更宽松的旁路。
 */
async function readDoc(
  rootAbs: string,
  relPath: string,
): Promise<IndexedDoc | null> {
  let read: Awaited<ReturnType<typeof readTrustedText>>;
  try {
    read = await readTrustedText(rootAbs, relPath, MAX_INDEX_BYTES);
  } catch {
    return null;
  }
  const parsed = parseMarkdown(read.text);
  const { category, projectName } = classifyRelPath(relPath);
  const fileName = relPath.split('/').pop() ?? relPath;
  return {
    relPath,
    title: parsed.title ?? fileName.replace(/\.md$/i, ''),
    category,
    projectName,
    bytes: read.size,
    modifiedAt: new Date(read.mtimeMs).toISOString(),
    lineCount: parsed.lineCount,
    text: parsed.body,
    headings: extractHeadings(parsed.body),
    parsed,
    truncated: read.truncated,
    objectIdentity: {
      dev: String(read.identity.dev),
      ino: String(read.identity.ino),
      nlink: String(read.identity.nlink),
    },
  };
}

function extractHeadings(body: string): string[] {
  const headings: string[] = [];
  for (const line of body.split('\n')) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match) headings.push(match[2].replace(/[*_`]/g, '').trim());
  }
  return headings;
}

function standardProjectPaths(name: string): {
  dir: string;
  entry: string;
  status: string;
  decision: string;
  execDir: string;
} {
  const dir = `02-项目档案/${name}`;
  return {
    dir,
    entry: `${dir}/00-项目入口.md`,
    status: `${dir}/02-计划与当前状态/当前状态.md`,
    decision: `${dir}/03-决策台账/决策台账.md`,
    execDir: `${dir}/08-执行记录`,
  };
}

function buildProject(
  name: string,
  docs: IndexedDoc[],
  otherFileCount: number,
): ProjectSummary {
  const paths = standardProjectPaths(name);
  const projectDocs = docs.filter((doc) => doc.projectName === name);
  const byPath = new Map(projectDocs.map((doc) => [doc.relPath, doc]));

  const entryDoc =
    byPath.get(paths.entry) ??
    projectDocs.find((doc) => doc.relPath === `${paths.dir}/00-项目入口.md`) ??
    null;

  // 状态与台账只在标准位置内回退，避免把项目内的历史快照当成当前权威来源
  const statusDir = `${paths.dir}/02-计划与当前状态`;
  const statusDoc =
    byPath.get(paths.status) ??
    projectDocs
      .filter(
        (doc) =>
          doc.relPath.startsWith(`${statusDir}/`) &&
          /^当前状态.*\.md$/i.test(doc.relPath.split('/').pop() ?? ''),
      )
      .sort((a, b) => (a.relPath.length > b.relPath.length ? 1 : -1))[0] ??
    byPath.get(`${paths.dir}/当前状态.md`) ??
    null;

  const decisionDir = `${paths.dir}/03-决策台账`;
  const decisionDoc =
    byPath.get(paths.decision) ??
    projectDocs
      .filter((doc) => {
        if (!doc.relPath.startsWith(`${decisionDir}/`)) return false;
        const file = doc.relPath.split('/').pop() ?? '';
        if (/^README\.md$/i.test(file)) return false;
        return /决策/.test(file);
      })
      .sort((a, b) => (a.relPath < b.relPath ? -1 : 1))[0] ??
    null;

  const execRecordCount = projectDocs.filter((doc) =>
    doc.relPath.startsWith(`${paths.execDir}/`),
  ).length;

  const missing: string[] = [];
  if (!entryDoc) missing.push('00-项目入口.md');
  if (!statusDoc) missing.push('02-计划与当前状态/当前状态.md');
  if (!decisionDoc) missing.push('03-决策台账/决策台账.md');
  if (execRecordCount === 0) missing.push('08-执行记录/（无记录）');

  let state: ProjectState;
  if (entryDoc && statusDoc) state = 'standard';
  else if (entryDoc || statusDoc) state = 'partial';
  else state = 'unstandardized';

  const lastRefreshMs = projectDocs.reduce((max, doc) => {
    const value = Date.parse(doc.modifiedAt);
    return Number.isFinite(value) && value > max ? value : max;
  }, 0);

  const statusExcerpt = statusDoc
    ? extractSectionExcerpt(statusDoc.parsed.body, /当前阶段|当前状态/) ??
      firstParagraph(statusDoc.parsed.body)
    : null;

  const sources: ProjectSourceRef[] = [
    { label: '项目入口', relPath: entryDoc?.relPath ?? paths.entry, exists: Boolean(entryDoc) },
    { label: '当前状态', relPath: statusDoc?.relPath ?? paths.status, exists: Boolean(statusDoc) },
    { label: '决策台账', relPath: decisionDoc?.relPath ?? paths.decision, exists: Boolean(decisionDoc) },
    { label: '执行记录目录', relPath: paths.execDir, exists: execRecordCount > 0 },
  ];

  return {
    name,
    relDir: paths.dir,
    state,
    hasEntry: Boolean(entryDoc),
    hasStatus: Boolean(statusDoc),
    hasDecision: Boolean(decisionDoc),
    entryRelPath: entryDoc?.relPath ?? null,
    statusRelPath: statusDoc?.relPath ?? null,
    decisionRelPath: decisionDoc?.relPath ?? null,
    markdownCount: projectDocs.length,
    otherFileCount,
    execRecordCount,
    statusUpdated: statusDoc?.parsed.statusDate ?? null,
    lastRefreshAt: lastRefreshMs > 0 ? new Date(lastRefreshMs).toISOString() : null,
    statusExcerpt,
    missing,
    sources,
  };
}

export async function scanArchive(archiveRoot: string): Promise<ScanResult> {
  const rootAbs = path.resolve(archiveRoot);
  const rootEntries = await fs.readdir(rootAbs, { withFileTypes: true });
  const topDirs = rootEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  let skippedFiles = 0;

  const docs: IndexedDoc[] = [];
  const listedOnlyCounts: Record<string, number> = {};
  const blockedRoots: string[] = [];
  const skips: WalkSkip[] = [];

  const indexableDirs = topDirs.filter(
    (name) =>
      !name.startsWith('.') &&
      !isBlockedSegment(name) &&
      !BLOCKED_TOP_DIRS.has(name) &&
      !LISTED_ONLY_TOP_DIRS.has(name),
  );

  // M2-B2A-R2：索引阶段不再枚举 04-推广 / 90-历史归档 / 99-杂项归档。
  // R1 曾递归遍历这些目录来识别"受限对象身份"，那对禁止数据的真实性构成了读取依赖，
  // 已移除。硬链接别名改由「nlink !== 1 一律不纳管」保守覆盖：
  // 一个对象若在受限目录还有名字，其 nlink 必然 > 1，因此不会进入索引，
  // broker 侧再由位置证明强制 nlink === 1，双重 fail closed。

  for (const dir of indexableDirs) {
    const files = await walk(rootAbs, dir, 0, skips);
    for (const file of files) {
      if (!isMarkdownFile(file.relPath)) continue;
      const doc = await readDoc(rootAbs, toPosix(file.relPath));
      if (!doc) {
        skippedFiles += 1;
        continue;
      }
      if (doc.objectIdentity && String(doc.objectIdentity.nlink) !== '1') {
        // 有多个硬链接：无法排除受限目录别名 → 不索引、不计入正文
        skippedFiles += 1;
        continue;
      }
      docs.push(doc);
    }
  }

  // 被排除的目录必须显式登记（含篇数），不能表现为「档案里没有这些文件」
  const excludedDirs: ExcludedDir[] = [];
  for (const skip of skips) {
    const counts = await countFiles(rootAbs, skip.relPath);
    excludedDirs.push({
      relPath: skip.relPath,
      reason: skip.reason,
      markdownCount: counts.markdown,
    });
  }
  excludedDirs.sort((a, b) => b.markdownCount - a.markdownCount);

  for (const dir of LISTED_ONLY_TOP_DIRS) {
    if (!topDirs.includes(dir)) continue;
    const counts = await countFiles(rootAbs, dir);
    listedOnlyCounts[dir] = counts.markdown;
  }

  for (const dir of BLOCKED_TOP_DIRS) {
    if (topDirs.includes(dir)) blockedRoots.push(dir);
  }

  docs.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  // 项目：02-项目档案 下的每个直接子目录都算一个待纳管项目，缺少标准文件时显式标记而不是丢弃
  const projects: ProjectSummary[] = [];
  const projectsRoot = path.join(rootAbs, '02-项目档案');
  if (await exists(projectsRoot)) {
    const projectDirs = (await fs.readdir(projectsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const name of projectDirs) {
      if (isBlockedSegment(name)) continue;
      const projectSkips: WalkSkip[] = [];
      const files = await walk(rootAbs, `02-项目档案/${name}`, 0, projectSkips);
      for (const skip of projectSkips) {
        if (excludedDirs.some((item) => item.relPath === skip.relPath)) continue;
        const counts = await countFiles(rootAbs, skip.relPath);
        excludedDirs.push({
          relPath: skip.relPath,
          reason: skip.reason,
          markdownCount: counts.markdown,
        });
      }
      const otherFileCount = files.filter((file) => !isMarkdownFile(file.relPath)).length;
      projects.push(buildProject(name, docs, otherFileCount));
    }
  }

  const decisions = new Map<string, ParsedDecisions>();
  for (const doc of docs) {
    if (/决策台账/.test(doc.relPath.split('/').pop() ?? '')) {
      decisions.set(doc.relPath, parseDecisionLedger(doc.parsed.body));
    }
  }

  const categories: ArchiveCategoryInfo[] = CATEGORY_DEFS.map((def) => {
    let docCount = 0;
    if (def.policy === 'blocked') docCount = 0;
    else if (def.policy === 'listed-only') docCount = listedOnlyCounts[def.roots[0]] ?? 0;
    else if (def.id === 'other') docCount = docs.filter((doc) => doc.category === 'other').length;
    else docCount = docs.filter((doc) => doc.category === def.id).length;
    return {
      id: def.id,
      name: def.name,
      roots: def.roots,
      policy: def.policy,
      docCount,
      note: def.note,
    };
  });

  return {
    archiveRoot: rootAbs,
    docs,
    categories,
    projects,
    decisions,
    skippedFiles,
    excludedDirs,
    listedOnlyCounts,
    blockedRoots,
    scannedAt: new Date().toISOString(),
  };
}

export function projectDetailDocs(result: ScanResult, projectName: string): IndexedDoc[] {
  return result.docs.filter((doc) => doc.projectName === projectName);
}

export function categoryDocs(result: ScanResult, category: ArchiveCategoryId): IndexedDoc[] {
  return result.docs.filter((doc) => doc.category === category);
}

export function findDecisionsForProject(
  result: ScanResult,
  project: ProjectSummary,
): ParsedDecisions | null {
  if (!project.decisionRelPath) return null;
  return result.decisions.get(project.decisionRelPath) ?? null;
}
