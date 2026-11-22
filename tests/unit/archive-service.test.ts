import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ArchiveService } from '../../src/main/archive/archive-service';

const FILES: Record<string, string> = {
  '00-入口/00-开始这里.md': '# 开始这里\n\n导航正文。',
  '01-个人档案/01-个人背景.md': '---\ntype: profile\n---\n# 个人背景\n\n长期使用 Windows 与本机工具。',
  '03-通用方法/00-AI协作核心规则.md': '# 核心规则\n\n并发与权限需授权。',
  '03-通用方法/04-跨项目坑总表.md': '---\ntype: pitfalls\n---\n# 跨项目坑总表\n\n- 权限只写在 prompt 里是坑。',
  '02-项目档案/README.md': '# 项目档案\n\n项目索引。',
  '02-项目档案/标准项目/00-项目入口.md': '# 标准项目入口\n\n见 [[../标准项目/02-计划与当前状态/当前状态|当前状态]]。',
  '02-项目档案/标准项目/02-计划与当前状态/当前状态.md':
    '---\ntype: current-state\nproject: 标准项目\nupdated: 2026-10-25\n---\n# 当前状态（2026-10-25）\n\n## 当前阶段\n\n- 已有代码基线，等待验收。\n\n## 下一步\n\n- 继续实现。',
  '02-项目档案/标准项目/03-决策台账/决策台账.md':
    '# 决策台账\n\n## 用户已明确决定\n\n- **D001｜先自用**：先自用。\n- **D002｜本机运行**：本机运行。\n\n## 尚未决定\n\n- 交付形态仍待定。\n- 预算额度仍待定。\n',
  '02-项目档案/标准项目/08-执行记录/2026-10-01-首轮.md': '# 首轮执行\n\n记录。',
  '02-项目档案/标准项目/fixtures/演示快照/演示.md': '# 演示快照\n\n其他项目的演示资料，不应纳入索引。',
  '02-项目档案/快照项目/00-项目入口.md': '# 快照项目入口\n\n仅用于验证历史快照不会被当成决策台账。',
  '02-项目档案/快照项目/02-计划与当前状态/当前状态.md':
    '---\nupdated: 2026-10-20\n---\n# 当前状态（2026-10-20）\n\n## 当前阶段\n\n- 仅有历史快照，没有正式台账。',
  '02-项目档案/快照项目/03-决策台账/README.md': '# 决策台账目录\n\n本目录暂无正式台账。',
  '02-项目档案/快照项目/07-测试/历史快照/决策台账.md':
    '# 历史快照台账\n\n## 用户已明确决定\n\n- **D001｜历史条目**：不应被当作当前台账统计。',
  '04-推广/推广文案.md': '# 推广\n\n只登记不读取。',
  '90-历史归档/旧状态.md': '# 旧状态\n\n历史。',
  '99-杂项归档/secret.md': '# SECRET-PAYLOAD\n\n不应被读取。',
  '.obsidian/workspace.md': '# obsidian\n\n缓存。',
  'CodeBuddy桥接/bridge.md': '# bridge\n\n桥接状态。',
};

const BINARY_FILES: Record<string, string> = {
  '02-项目档案/非标准项目/基础需求.txt': '需求草稿',
};

let root: string;
let service: ArchiveService;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'aiwb-fixture-'));
  for (const [relPath, content] of Object.entries({ ...FILES, ...BINARY_FILES })) {
    const target = path.join(root, ...relPath.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
  service = new ArchiveService(root);
});

afterAll(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

describe('档案索引（集成）', () => {
  it('只索引授权目录，跳过 99-*、.obsidian、CodeBuddy桥接', async () => {
    const result = await service.ensureIndex();
    const paths = result.docs.map((doc) => doc.relPath);
    expect(paths).toHaveLength(13);
    expect(paths.some((p) => p.includes('99-杂项归档'))).toBe(false);
    expect(paths.some((p) => p.includes('.obsidian'))).toBe(false);
    expect(paths.some((p) => p.includes('CodeBuddy桥接'))).toBe(false);
    expect(paths.some((p) => p.startsWith('04-推广'))).toBe(false);
    expect(paths.some((p) => p.startsWith('90-历史归档'))).toBe(false);
  });

  it('敏感内容没有进入索引正文', async () => {
    const result = await service.ensureIndex();
    const joined = result.docs.map((doc) => doc.text).join('\n');
    expect(joined).not.toContain('SECRET-PAYLOAD');
  });

  it('仅登记目录只统计数量', async () => {
    const overview = await service.overview();
    expect(overview.counts.listedOnlyDocs).toBe(2);
    expect(overview.policy.listedOnlyRoots).toEqual(['04-推广', '90-历史归档']);
    expect(overview.policy.blockedRoots).toEqual(['99-杂项归档']);
  });

  it('测试夹具目录被显式排除并登记篇数，不静默丢弃', async () => {
    const overview = await service.overview();
    const fixture = overview.excludedDirs.find((dir) => dir.relPath.endsWith('/fixtures'));
    expect(fixture).toBeTruthy();
    expect(fixture?.reason).toBe('fixture');
    expect(fixture?.markdownCount).toBe(1);
    expect(overview.counts.excludedDocs).toBe(1);
    const paths = (await service.ensureIndex()).docs.map((doc) => doc.relPath);
    expect(paths.some((p) => p.includes('fixtures'))).toBe(false);
  });
});

describe('项目识别', () => {
  it('标准项目识别出入口、状态、台账与执行记录', async () => {
    const projects = await service.projects();
    const standard = projects.find((p) => p.name === '标准项目');
    expect(standard?.state).toBe('standard');
    expect(standard?.hasEntry).toBe(true);
    expect(standard?.hasStatus).toBe(true);
    expect(standard?.hasDecision).toBe(true);
    expect(standard?.execRecordCount).toBe(1);
    expect(standard?.statusUpdated).toBe('2026-10-25');
    expect(standard?.statusExcerpt).toContain('已有代码基线');
    expect(standard?.missing).toEqual([]);
  });

  it('非标准项目显式标为待识别，不静默漏项', async () => {
    const projects = await service.projects();
    const custom = projects.find((p) => p.name === '非标准项目');
    expect(custom).toBeTruthy();
    expect(custom?.state).toBe('unstandardized');
    expect(custom?.markdownCount).toBe(0);
    expect(custom?.otherFileCount).toBe(1);
    expect(custom?.missing).toContain('00-项目入口.md');
    expect(custom?.missing).toContain('02-计划与当前状态/当前状态.md');
  });

  it('历史快照不会被当成当前决策台账', async () => {
    const projects = await service.projects();
    const snapshot = projects.find((p) => p.name === '快照项目');
    expect(snapshot).toBeTruthy();
    expect(snapshot?.state).toBe('standard');
    expect(snapshot?.hasDecision).toBe(false);
    expect(snapshot?.decisionRelPath).toBeNull();
    expect(snapshot?.missing).toContain('03-决策台账/决策台账.md');
    // 台账来源不得指向 07-测试 下的历史快照
    const decisionSource = snapshot?.sources.find((source) => source.label === '决策台账');
    expect(decisionSource?.exists).toBe(false);
  });

  it('总览汇总项目与待决条目', async () => {
    const overview = await service.overview();
    expect(overview.counts.projects).toBe(3);
    expect(overview.counts.standardProjects).toBe(2);
    expect(overview.counts.unstandardizedProjects).toBe(1);
    const digest = overview.decisions.digests.find((d) => d.projectName === '标准项目');
    expect(digest?.decidedCount).toBe(2);
    expect(digest?.pendingCount).toBe(2);
    expect(overview.decisions.pending).toHaveLength(2);
    expect(overview.decisions.pending[0].relPath).toContain('03-决策台账/决策台账.md');
    // 快照里的历史台账不进入汇总
    expect(overview.decisions.digests.some((d) => d.projectName === '快照项目')).toBe(false);
  });
});

describe('只读文档访问', () => {
  it('读取已索引文档并返回原文与来源元数据', async () => {
    const doc = await service.readDoc('01-个人档案/01-个人背景.md');
    expect(doc.title).toBe('个人背景');
    expect(doc.raw).toContain('长期使用 Windows');
    expect(doc.frontmatter.type).toBe('profile');
    expect(doc.category).toBe('personal');
  });

  it('拒绝读取敏感目录、缓存目录、仅登记目录与索引外路径', async () => {
    await expect(service.readDoc('99-杂项归档/secret.md')).rejects.toMatchObject({
      code: 'not-indexed',
    });
    await expect(service.readDoc('.obsidian/workspace.md')).rejects.toMatchObject({
      code: 'not-indexed',
    });
    await expect(service.readDoc('04-推广/推广文案.md')).rejects.toMatchObject({
      code: 'not-indexed',
    });
    await expect(service.readDoc('02-项目档案/../../outside.md')).rejects.toMatchObject({
      code: 'not-indexed',
    });
    await expect(service.readDoc('C:/Windows/win.ini')).rejects.toMatchObject({
      code: 'not-indexed',
    });
  });

  it('检索不返回禁止访问目录内容', async () => {
    expect(await service.search('SECRET-PAYLOAD')).toEqual([]);
    const hits = await service.search('并发');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => !hit.relPath.includes('99-'))).toBe(true);
  });
});

describe('引用解析', () => {
  it('解析相对路径与唯一文件名', async () => {
    const relative = await service.resolveLink(
      '02-项目档案/标准项目/00-项目入口.md',
      '../标准项目/02-计划与当前状态/当前状态',
    );
    expect(relative).toBe('02-项目档案/标准项目/02-计划与当前状态/当前状态.md');

    const byName = await service.resolveLink('02-项目档案/标准项目/00-项目入口.md', '04-跨项目坑总表');
    expect(byName).toBe('03-通用方法/04-跨项目坑总表.md');
  });

  it('同名文件不猜测，返回 null 交给界面提示', async () => {
    // 标准项目与快照项目都有「决策台账」，按名称解析必须拒绝歧义
    expect(await service.resolveLink('02-项目档案/标准项目/00-项目入口.md', '决策台账')).toBeNull();
  });

  it('禁止访问目标不被解析', async () => {
    expect(await service.resolveLink('01-个人档案/01-个人背景.md', '99-杂项归档/secret')).toBeNull();
  });
});
