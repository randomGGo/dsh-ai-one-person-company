/**
 * 工作台与主进程共享的数据合同（M0/M1）。
 * 只描述只读档案浏览所需的最小结构；不定义正式档案字段，也不形成第二份权威。
 */

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

export type ArchiveCategoryId =
  | 'navigation'
  | 'personal'
  | 'experience'
  | 'pitfalls'
  | 'projects'
  | 'promotion'
  | 'history'
  | 'blocked'
  | 'other';

export type CategoryPolicy = 'indexed' | 'listed-only' | 'blocked';

export interface ArchiveCategoryInfo {
  id: ArchiveCategoryId;
  name: string;
  /** 档案内相对目录（posix），如 `01-个人档案` */
  roots: string[];
  policy: CategoryPolicy;
  docCount: number;
  note: string;
}

export interface DocMeta {
  relPath: string;
  title: string;
  category: ArchiveCategoryId;
  projectName: string | null;
  bytes: number;
  modifiedAt: string;
  lineCount: number;
}

export interface DocDetail extends DocMeta {
  frontmatter: Record<string, string>;
  raw: string;
  truncated: boolean;
}

/**
 * 正文内本地资源。渲染层只拿到 data URL，不拿到任何可直接读取文件的路径，
 * 因此正文里的资源引用必须经过主进程策略校验才会出现内容。
 */
export interface LocalResource {
  relPath: string;
  mime: string;
  size: number;
  dataUrl: string;
}

export interface SearchHit {
  relPath: string;
  title: string;
  category: ArchiveCategoryId;
  projectName: string | null;
  score: number;
  snippet: string;
}

export interface ProjectSourceRef {
  label: string;
  relPath: string;
  exists: boolean;
}

export type ProjectState = 'standard' | 'partial' | 'unstandardized';

export interface ProjectSummary {
  name: string;
  relDir: string;
  state: ProjectState;
  hasEntry: boolean;
  hasStatus: boolean;
  hasDecision: boolean;
  entryRelPath: string | null;
  statusRelPath: string | null;
  decisionRelPath: string | null;
  markdownCount: number;
  otherFileCount: number;
  execRecordCount: number;
  statusUpdated: string | null;
  lastRefreshAt: string | null;
  /** 当前状态原文摘录（只读），保持原文，不做改写 */
  statusExcerpt: string | null;
  missing: string[];
  sources: ProjectSourceRef[];
}

export interface PendingDecision {
  projectName: string;
  relPath: string;
  id: string | null;
  text: string;
}

export interface DecisionDigest {
  projectName: string;
  relPath: string | null;
  decidedCount: number;
  pendingCount: number;
  proposalCount: number;
}

export interface RecentDoc {
  relPath: string;
  title: string;
  projectName: string | null;
  category: ArchiveCategoryId;
  modifiedAt: string;
}

export interface ExcludedDirInfo {
  relPath: string;
  reason: 'fixture' | 'depth';
  markdownCount: number;
}

export interface OverviewData {
  archiveRoot: string;
  generatedAt: string;
  readOnly: true;
  categories: ArchiveCategoryInfo[];
  projects: ProjectSummary[];
  counts: {
    projects: number;
    standardProjects: number;
    partialProjects: number;
    unstandardizedProjects: number;
    indexedDocs: number;
    listedOnlyDocs: number;
    blockedCategories: number;
    skippedFiles: number;
    excludedDocs: number;
  };
  decisions: {
    digests: DecisionDigest[];
    pending: PendingDecision[];
  };
  recent: RecentDoc[];
  excludedDirs: ExcludedDirInfo[];
  policy: {
    readOnly: true;
    indexedRoots: string[];
    listedOnlyRoots: string[];
    blockedRoots: string[];
    blockedPatterns: string[];
  };
}

export interface AppInfo {
  appVersion: string;
  electron: string;
  chrome: string;
  node: string;
  archiveRoot: string;
  readOnly: true;
  indexPath: string | null;
  indexBuiltAt: string | null;
  indexedDocCount: number;
}

export interface ProjectDetail {
  project: ProjectSummary;
  docs: DocMeta[];
}
