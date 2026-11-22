import path from 'node:path';

import type {
  AppInfo,
  ArchiveCategoryId,
  DocDetail,
  DocMeta,
  LocalResource,
  OverviewData,
  ProjectDetail,
  ProjectSummary,
  RecentDoc,
  SearchHit,
} from '../../shared/types';
import { classifyRelPath } from './mapping';
import { ArchiveAccessError } from './guard';
import { parseMarkdown } from './markdown';
import { readTrustedResource, readTrustedText, resolveResourceRelPath } from './resource-access';
import {
  categoryDocs,
  findDecisionsForProject,
  projectDetailDocs,
  scanArchive,
  type ScanResult,
} from './scanner';
import { searchDocs } from './search';

const MAX_DOC_BYTES = 512 * 1024;

export class ArchiveService {
  private cached: ScanResult | null = null;
  private building: Promise<ScanResult> | null = null;
  private builtAt: string | null = null;

  constructor(private readonly archiveRoot: string) {}

  get root(): string {
    return path.resolve(this.archiveRoot);
  }

  get indexBuiltAt(): string | null {
    return this.builtAt;
  }

  get indexedDocCount(): number {
    return this.cached?.docs.length ?? 0;
  }

  async ensureIndex(): Promise<ScanResult> {
    if (this.cached) return this.cached;
    if (!this.building) {
      this.building = scanArchive(this.root)
        .then((result) => {
          this.cached = result;
          this.builtAt = new Date().toISOString();
          return result;
        })
        .finally(() => {
          this.building = null;
        });
    }
    return this.building;
  }

  async rebuild(): Promise<ScanResult> {
    this.cached = null;
    return this.ensureIndex();
  }

  async appInfo(appVersion: string): Promise<AppInfo> {
    const result = await this.ensureIndex();
    return {
      appVersion,
      electron: process.versions.electron ?? 'unknown',
      chrome: process.versions.chrome ?? 'unknown',
      node: process.versions.node,
      archiveRoot: result.archiveRoot,
      readOnly: true,
      indexPath: null,
      indexBuiltAt: this.builtAt,
      indexedDocCount: result.docs.length,
    };
  }

  async overview(): Promise<OverviewData> {
    const result = await this.ensureIndex();
    const counts = {
      projects: result.projects.length,
      standardProjects: result.projects.filter((p) => p.state === 'standard').length,
      partialProjects: result.projects.filter((p) => p.state === 'partial').length,
      unstandardizedProjects: result.projects.filter((p) => p.state === 'unstandardized').length,
      indexedDocs: result.docs.length,
      listedOnlyDocs: Object.values(result.listedOnlyCounts).reduce((sum, n) => sum + n, 0),
      blockedCategories: result.categories.filter((c) => c.policy === 'blocked').length,
      skippedFiles: result.skippedFiles,
      excludedDocs: result.excludedDirs.reduce((sum, dir) => sum + dir.markdownCount, 0),
    };

    const digests = [];
    const pending: OverviewData['decisions']['pending'] = [];
    for (const project of result.projects) {
      const parsed = findDecisionsForProject(result, project);
      if (!parsed || !project.decisionRelPath) continue;
      digests.push({
        projectName: project.name,
        relPath: project.decisionRelPath,
        decidedCount: parsed.decidedCount,
        pendingCount: parsed.pendingCount,
        proposalCount: parsed.proposalCount,
      });
      for (const item of parsed.pendingItems) {
        if (pending.length >= 12) break;
        pending.push({
          projectName: project.name,
          relPath: project.decisionRelPath,
          id: item.id,
          text: item.text,
        });
      }
    }

    const recent: RecentDoc[] = [...result.docs]
      .sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt))
      .slice(0, 12)
      .map((doc) => ({
        relPath: doc.relPath,
        title: doc.title,
        projectName: doc.projectName,
        category: doc.category,
        modifiedAt: doc.modifiedAt,
      }));

    return {
      archiveRoot: result.archiveRoot,
      generatedAt: new Date().toISOString(),
      readOnly: true,
      categories: result.categories,
      projects: result.projects,
      counts,
      decisions: { digests, pending },
      recent,
      excludedDirs: result.excludedDirs,
      policy: {
        readOnly: true,
        indexedRoots: ['00-入口', '01-个人档案', '02-项目档案', '03-通用方法'],
        listedOnlyRoots: ['04-推广', '90-历史归档'],
        blockedRoots: ['99-杂项归档'],
        blockedPatterns: ['99-*（任意层级）', '.obsidian', '.workbuddy', 'CodeBuddy桥接', '.git', 'node_modules'],
      },
    };
  }

  async projects(): Promise<ProjectSummary[]> {
    return (await this.ensureIndex()).projects;
  }

  /** 只读判定：项目名是否属于已纳管项目（供任务归属校验，不读取正文） */
  async hasProject(name: string): Promise<boolean> {
    const result = await this.ensureIndex();
    return result.projects.some((project) => project.name === name);
  }

  async projectDetail(name: string): Promise<ProjectDetail> {
    const result = await this.ensureIndex();
    const project = result.projects.find((item) => item.name === name);
    if (!project) throw new ArchiveAccessError('not-indexed', `未纳管的项目：${name}`);
    const docs: DocMeta[] = projectDetailDocs(result, name).map((doc) => ({
      relPath: doc.relPath,
      title: doc.title,
      category: doc.category,
      projectName: doc.projectName,
      bytes: doc.bytes,
      modifiedAt: doc.modifiedAt,
      lineCount: doc.lineCount,
    }));
    return { project, docs };
  }

  async listCategory(category: ArchiveCategoryId): Promise<DocMeta[]> {
    const result = await this.ensureIndex();
    return categoryDocs(result, category).map((doc) => ({
      relPath: doc.relPath,
      title: doc.title,
      category: doc.category,
      projectName: doc.projectName,
      bytes: doc.bytes,
      modifiedAt: doc.modifiedAt,
      lineCount: doc.lineCount,
    }));
  }

  async search(query: string): Promise<SearchHit[]> {
    const result = await this.ensureIndex();
    return searchDocs(result.docs, query);
  }

  /**
   * 解析 Markdown 内的 wiki 链接或相对链接，返回已索引文档路径。
   * 解析失败返回 null（由界面提示未定位），不猜测、不读取索引外文件。
   */
  async resolveLink(fromRelPath: string, target: string): Promise<string | null> {
    const result = await this.ensureIndex();
    const cleanTarget = target.split('#')[0]?.split('|')[0]?.trim() ?? '';
    if (cleanTarget.length === 0) return null;

    const fromDir = fromRelPath.includes('/')
      ? fromRelPath.slice(0, fromRelPath.lastIndexOf('/'))
      : '';
    let candidate: string;
    if (cleanTarget.startsWith('/')) {
      candidate = cleanTarget.slice(1);
    } else if (cleanTarget.startsWith('.')) {
      const parts = `${fromDir}/${cleanTarget}`.split('/');
      const stack: string[] = [];
      for (const part of parts) {
        if (part === '' || part === '.') continue;
        if (part === '..') stack.pop();
        else stack.push(part);
      }
      candidate = stack.join('/');
    } else {
      candidate = cleanTarget;
    }
    candidate = candidate.replace(/\\/g, '/');

    const direct = result.docs.find(
      (doc) => doc.relPath === candidate || doc.relPath === `${candidate}.md`,
    );
    if (direct) return direct.relPath;

    const suffixMatches = result.docs.filter(
      (doc) => doc.relPath.endsWith(`/${candidate}`) || doc.relPath.endsWith(`/${candidate}.md`),
    );
    if (suffixMatches.length === 1) return suffixMatches[0].relPath;

    const byName = result.docs.filter((doc) => {
      const file = doc.relPath.split('/').pop() ?? '';
      const stem = file.replace(/\.md$/i, '');
      return stem === candidate || stem === candidate.replace(/\.md$/i, '');
    });
    if (byName.length === 1) return byName[0].relPath;
    return null;
  }

  /**
   * 只读取索引内的 Markdown。索引外路径不解析、不读取，
   * 避免通过 IPC 传入任意路径访问档案外文件。
   *
   * 索引只是「允许访问的清单」，不是「文件身份的证明」：实际读取走
   * readTrustedText，由它在读取时按真实路径复核根内归属与重解析点，
   * 因此索引之后目录被 junction / symlink 替换也会被拒绝。
   */
  async readDoc(relPath: string): Promise<DocDetail> {
    const result = await this.ensureIndex();
    const doc = result.docs.find((item) => item.relPath === relPath);
    if (!doc) throw new ArchiveAccessError('not-indexed', '该文件不在已索引范围内');
    if (!/\.md$/i.test(doc.relPath)) {
      throw new ArchiveAccessError('not-markdown', '只允许读取 Markdown 文件');
    }

    const read = await readTrustedText(result.archiveRoot, doc.relPath, MAX_DOC_BYTES);
    const parsed = parseMarkdown(read.text);
    const classified = classifyRelPath(doc.relPath);
    return {
      relPath: doc.relPath,
      title: parsed.title ?? doc.title,
      category: classified.category,
      projectName: classified.projectName,
      bytes: read.size,
      modifiedAt: new Date(read.mtimeMs).toISOString(),
      lineCount: parsed.lineCount,
      frontmatter: parsed.frontmatter,
      raw: parsed.body,
      truncated: read.truncated,
    };
  }

  /**
   * 正文内本地资源（目前仅图片）。渲染层不获得任何可读取 file 的入口：
   * 由渲染层提交「相对于当前文档的资源引用」，主进程解析、校验并转成 data URL 返回。
   *
   * 放行条件与正文读取共用同一套边界：档案根内、未命中禁止段、最终目标非重解析
   * 点、扩展名在图片白名单、大小受限。被拒绝时返回结构化失败而不是内容。
   */
  async readResource(fromDocRelPath: string, src: string): Promise<LocalResource> {
    const result = await this.ensureIndex();
    const doc = result.docs.find((item) => item.relPath === fromDocRelPath);
    if (!doc) throw new ArchiveAccessError('not-indexed', '来源文档不在已索引范围内');

    const candidate = resolveResourceRelPath(doc.relPath, src);
    if (!candidate) {
      throw new ArchiveAccessError('not-allowed', '不接受外部、协议或越出档案根的资源引用');
    }

    const bytes = await readTrustedResource(result.archiveRoot, candidate);
    const mime = mimeOf(bytes.realRelPath);
    return {
      relPath: bytes.realRelPath,
      mime,
      size: bytes.size,
      dataUrl: `data:${mime};base64,${bytes.bytes.toString('base64')}`,
    };
  }
}

function mimeOf(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.bmp':
      return 'image/bmp';
    case '.avif':
      return 'image/avif';
    default:
      return 'application/octet-stream';
  }
}
