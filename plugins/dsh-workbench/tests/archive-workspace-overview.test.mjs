import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createArchiveWorkspace, nonWindowsDocumentsDir } from '../src/host/archive-workspace.mjs';
import { ArchiveMarkdownPreview } from '../src/client/ArchiveMarkdownPreview.jsx';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';

const temporary = [];
const databases = [];

afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fixture({ directoryPicker = null } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-workspace-overview-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  const servedRoot = path.join(base, 'served');
  const archiveRoot = path.join(base, 'AI协作档案');
  await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(archiveRoot)]);
  for (const dir of ['00-入口', '01-个人档案', '02-项目档案/项目甲/深层目录', '03-通用方法', '04-推广', '90-历史归档', '99-杂项归档', '.git']) {
    await fs.mkdir(path.join(archiveRoot, dir), { recursive: true });
  }
  await fs.writeFile(path.join(archiveRoot, '00-入口', 'README.md'), '# 合成入口\n正文仅供预览测试 body-only-token');
  await fs.writeFile(path.join(archiveRoot, '00-入口', '00-开始这里.md'), '# 合成档案导航');
  await fs.writeFile(path.join(archiveRoot, '01-个人档案', '个人说明.txt'), '合成个人说明\n纯文本');
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', '深层目录', '跨层目标.txt'), '名称搜索命中');
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'report.md'), '# 合成项目正文');
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'preview.txt'), Buffer.alloc(256 * 1024 + 10, 0x61));
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'truncated-utf8.txt'), Buffer.concat([Buffer.alloc(256 * 1024 - 1, 0x61), Buffer.from([0xe2, 0x82, 0xac])]));
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'invalid-utf8.txt'), Buffer.from([0x61, 0xc3]));
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'image.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'payload.bin'), Buffer.from([0, 1, 2, 3]));
  await fs.writeFile(path.join(archiveRoot, '04-推广', '只登记.md'), '# 不读取 body-only-token');
  await fs.writeFile(path.join(archiveRoot, '90-历史归档', '旧资料.md'), '# 不读取 body-only-token');
  await fs.writeFile(path.join(archiveRoot, '99-杂项归档', '禁止.md'), '# 不列出 body-only-token');
  await fs.writeFile(path.join(archiveRoot, '.git', 'config'), 'hidden');
  await fs.writeFile(path.join(archiveRoot, '.hidden.md'), '# hidden body-only-token');

  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE workbench_cards(id TEXT PRIMARY KEY, title TEXT, project_name TEXT, responsible_agent_id TEXT, description TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT)');
  db.prepare('INSERT INTO workbench_cards(id,title,project_name,responsible_agent_id,description,created_at,updated_at,deleted_at) VALUES(?,?,?,?,?,?,?,NULL)')
    .run('card-synthetic', '合成卡片', null, null, '', new Date().toISOString(), new Date().toISOString());
  const store = { db };
  const adapter = createArchiveWorkspace({ store, stateDir, servedRoot, documentsDir: path.join(base, 'Documents'), discoveryRoots: [archiveRoot], directoryPicker });
  return { adapter, archiveRoot };
}

describe('archive workspace overview and safe preview', () => {
  it('uses the OS home directory when a non-Windows USERPROFILE is absent', () => {
    const syntheticHome = path.join(os.tmpdir(), 'synthetic-home');
    const documents = nonWindowsDocumentsDir('', syntheticHome);
    expect(documents).toBe(path.join(syntheticHome, 'Documents'));
    expect(path.isAbsolute(documents)).toBe(true);
  });

  it('suggests an existing recognizable archive without binding or writing', async () => {
    const { adapter, archiveRoot } = await fixture();
    const overview = await adapter.getArchiveOverview();
    expect(overview).toEqual({ suggestedLocation: archiveRoot, sections: [], directoryPickerAvailable: false });
    expect((await adapter.getArchiveLocation()).root).toBeNull();
    await expect(fs.stat(path.join(archiveRoot, '00-入口'))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(path.dirname(archiveRoot), 'Documents'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('lists all supported entry kinds and recognizes the bound archive sections', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const overview = await adapter.getArchiveOverview();
    expect(overview.suggestedLocation).toBeNull();
    expect(overview.sections.map(({ id, relativePath }) => [id, relativePath])).toEqual([
      ['entry', '00-入口'], ['personal', '01-个人档案'], ['projects', '02-项目档案'], ['rules', '03-通用方法'],
    ]);
    const entries = await adapter.listArchiveEntries('02-项目档案/项目甲');
    expect(entries.map(({ name, type, readAllowed, linkAllowed, restricted }) => ({ name, type, readAllowed, linkAllowed, restricted }))).toEqual(expect.arrayContaining([
      { name: '深层目录', type: 'directory', readAllowed: false, linkAllowed: false, restricted: false },
      { name: 'report.md', type: 'markdown', readAllowed: true, linkAllowed: true, restricted: false },
      { name: 'preview.txt', type: 'text', readAllowed: true, linkAllowed: false, restricted: false },
      { name: 'image.png', type: 'image', readAllowed: true, linkAllowed: true, restricted: false },
      { name: 'payload.bin', type: 'file', readAllowed: false, linkAllowed: false, restricted: false },
    ]));
    const promotion = await adapter.listArchiveEntries('04-推广');
    expect(promotion.find((item) => item.name === '只登记.md')).toMatchObject({ readAllowed: false, linkAllowed: false, restricted: true });
    await expect(adapter.listArchiveEntries('.git')).rejects.toThrow();
    await expect(adapter.listArchiveEntries('99-杂项归档')).rejects.toThrow();
    await expect(adapter.listArchiveEntries('../00-入口')).rejects.toThrow();
  });

  it('searches names across nested paths without searching file bodies', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    await expect(adapter.searchArchiveEntries('跨层目标')).resolves.toMatchObject({
      truncated: false,
      entries: [expect.objectContaining({ relativePath: '02-项目档案/项目甲/深层目录/跨层目标.txt', type: 'text' })],
    });
    await expect(adapter.searchArchiveEntries('body-only-token')).resolves.toMatchObject({ entries: [], truncated: false });
    await expect(adapter.searchArchiveEntries('../')).resolves.toMatchObject({ entries: [], truncated: false });
  });

  it('searches Markdown and plain-text bodies only on explicit request and skips hidden, restricted, linked, oversized and invalid text', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    await fs.link(
      path.join(archiveRoot, '01-个人档案', '个人说明.txt'),
      path.join(archiveRoot, '02-项目档案', '项目甲', 'hardlink.md'),
    );

    const result = await adapter.searchArchiveEntries('body-only-token', { searchContent: true });
    expect(result).toMatchObject({ truncated: false, skippedOversize: true, skippedUnreadable: true });
    expect(result.entries).toEqual([
      expect.objectContaining({
        name: 'README.md', relativePath: '00-入口/README.md', type: 'markdown',
        matchLine: 2, snippet: '正文仅供预览测试 body-only-token', readAllowed: true,
      }),
    ]);
  });

  it('limits body search to the selected subtree and preserves a matching long-line snippet', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    await fs.writeFile(path.join(archiveRoot, '02-项目档案', '项目甲', 'long-line.md'), `${'前缀'.repeat(160)}命中关键词\n第二行也包含命中关键词`);

    const scoped = await adapter.searchArchiveEntries('命中关键词', { searchContent: true, relativePath: '02-项目档案' });
    const longLineHits = scoped.entries.filter((entry) => entry.relativePath === '02-项目档案/项目甲/long-line.md');
    expect(longLineHits).toHaveLength(1);
    expect(longLineHits[0]).toMatchObject({ matchLine: 1, readAllowed: true });
    expect(longLineHits[0].snippet).toContain('命中关键词');
    expect(scoped.entries.every((entry) => entry.relativePath.startsWith('02-项目档案/'))).toBe(true);
    await expect(adapter.searchArchiveEntries('命中关键词', { searchContent: true, relativePath: '04-推广' }))
      .rejects.toThrow('archive-content-search-restricted');
    await expect(adapter.searchArchiveEntries('命中关键词', { searchContent: true, relativePath: '99-杂项归档' }))
      .rejects.toMatchObject({ code: 'blocked-segment' });
  });

  it('stops body search at the aggregate byte and result limits', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const bytesDir = path.join(archiveRoot, '03-通用方法', '合成字节上限');
    await fs.mkdir(bytesDir);
    await Promise.all(Array.from({ length: 17 }, (_, index) => fs.writeFile(path.join(bytesDir, `body-${index}.md`), Buffer.alloc(256 * 1024, 0x61))));
    await expect(adapter.searchArchiveEntries('no-match', { searchContent: true, relativePath: '03-通用方法/合成字节上限' }))
      .resolves.toMatchObject({ entries: [], truncated: true });

    const resultsDir = path.join(archiveRoot, '03-通用方法', '合成结果上限');
    await fs.mkdir(resultsDir);
    await Promise.all(Array.from({ length: 201 }, (_, index) => fs.writeFile(path.join(resultsDir, `match-${index}.md`), 'result-cap-hit')));
    const result = await adapter.searchArchiveEntries('result-cap-hit', { searchContent: true, relativePath: '03-通用方法/合成结果上限' });
    expect(result.entries).toHaveLength(200);
    expect(new Set(result.entries.map(({ relativePath }) => relativePath)).size).toBe(200);
    expect(result.truncated).toBe(true);
  });

  it('rejects an expected binding mismatch before invoking the document reader', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const reader = vi.fn(async () => ({ text: 'must not be read' }));
    await expect(adapter.readArchiveDocument('02-项目档案/项目甲/report.md', reader, 'stale-binding'))
      .rejects.toThrow('archive-binding-changed-before-read');
    expect(reader).not.toHaveBeenCalled();
  });

  it('uses only the native DSH picker, handles cancellation, and never binds the selected path', async () => {
    const pick = vi.fn(async () => null);
    const { adapter, archiveRoot } = await fixture();
    const service = { capability: () => ({ kind: 'native', pick }) };
    adapter.setDirectoryPicker(service);
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ directoryPickerAvailable: true });
    await expect(adapter.chooseArchiveDirectory()).resolves.toBeNull();
    expect(pick).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect((await adapter.getArchiveLocation()).root).toBeNull();

    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: vi.fn(async () => archiveRoot) }) });
    await expect(adapter.chooseArchiveDirectory()).resolves.toBe(archiveRoot);
    expect((await adapter.getArchiveLocation()).root).toBeNull();
  });

  it('hides browse and unknown picker capabilities and aborts a pending native chooser when removed', async () => {
    const { adapter, archiveRoot } = await fixture();
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'browse', list: vi.fn(), createDirectory: vi.fn() }) });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ directoryPickerAvailable: false });
    await expect(adapter.chooseArchiveDirectory()).rejects.toThrow('archive-folder-picker-unavailable');
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'future' }) });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ directoryPickerAvailable: false });

    let finishPick;
    let signal;
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: (currentSignal) => {
      signal = currentSignal;
      return new Promise((resolve) => { finishPick = resolve; });
    } }) });
    const pending = adapter.chooseArchiveDirectory();
    await vi.waitFor(() => expect(finishPick).toBeTypeOf('function'));
    adapter.setDirectoryPicker(null);
    await expect(pending).rejects.toThrow('archive-folder-picker-unavailable');
    expect(signal.aborted).toBe(true);
    finishPick(archiveRoot);
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: null });
  });

  it('does not invoke a picker removed in the same tick and uses its replacement on the next request', async () => {
    const { adapter, archiveRoot } = await fixture();
    const oldPick = vi.fn(async () => archiveRoot);
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: oldPick }) });
    const withdrawn = adapter.chooseArchiveDirectory();
    const replacementPick = vi.fn(async () => archiveRoot);
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: replacementPick }) });

    await expect(withdrawn).rejects.toThrow('archive-folder-picker-unavailable');
    expect(oldPick).not.toHaveBeenCalled();
    expect(replacementPick).not.toHaveBeenCalled();
    await expect(adapter.chooseArchiveDirectory()).resolves.toBe(archiveRoot);
    expect(replacementPick).toHaveBeenCalledTimes(1);
  });

  it('allows one chooser at a time, propagates picker failure, and keeps unsafe selections unbound', async () => {
    const { adapter, archiveRoot } = await fixture();
    let finishPick;
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: () => new Promise((resolve) => { finishPick = resolve; }) }) });
    const pending = adapter.chooseArchiveDirectory();
    await vi.waitFor(() => expect(finishPick).toBeTypeOf('function'));
    await expect(adapter.chooseArchiveDirectory()).rejects.toThrow('archive-folder-picker-already-open');
    finishPick(archiveRoot);
    await expect(pending).resolves.toBe(archiveRoot);

    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: async () => { throw new Error('native-picker-failed'); } }) });
    await expect(adapter.chooseArchiveDirectory()).rejects.toThrow('native-picker-failed');
    adapter.setDirectoryPicker({ capability: () => ({ kind: 'native', pick: async () => path.join(archiveRoot, '00-入口', 'README.md') }) });
    await expect(adapter.chooseArchiveDirectory()).rejects.toThrow('archive-location-not-directory');
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: null });
  });

  it('bounds wide name searches and reports truncation', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    const folder = path.join(archiveRoot, '03-通用方法', '批量目录');
    await fs.mkdir(folder);
    await Promise.all(Array.from({ length: 501 }, (_, index) => fs.writeFile(path.join(folder, `受限搜索项-${index}.txt`), '')));
    const result = await adapter.searchArchiveEntries('受限搜索项');
    expect(result.entries).toHaveLength(500);
    expect(result.truncated).toBe(true);
  });

  it('previews only bounded trusted Markdown, plain text and fixed-MIME images', async () => {
    const { adapter, archiveRoot } = await fixture();
    await adapter.bindArchiveLocation(archiveRoot);
    await expect(adapter.previewArchiveEntry('00-入口/README.md')).resolves.toMatchObject({ type: 'markdown', text: '# 合成入口\n正文仅供预览测试 body-only-token', truncated: false });
    await expect(adapter.previewArchiveEntry('01-个人档案/个人说明.txt')).resolves.toMatchObject({ type: 'text', text: '合成个人说明\n纯文本', truncated: false });
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/preview.txt')).resolves.toMatchObject({ type: 'text', truncated: true });
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/truncated-utf8.txt')).resolves.toMatchObject({ type: 'text', truncated: true });
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/invalid-utf8.txt')).rejects.toThrow('archive-text-not-valid-encoding');
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/image.png')).resolves.toMatchObject({ type: 'image', mimeType: 'image/png', base64: expect.any(String) });
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/payload.bin')).resolves.toMatchObject({ type: 'file', previewAllowed: false });
    await expect(adapter.previewArchiveEntry('04-推广/只登记.md')).rejects.toThrow();
    await expect(adapter.previewArchiveEntry('../00-入口/README.md')).rejects.toThrow();
    await fs.link(path.join(archiveRoot, '02-项目档案', '项目甲', 'report.md'), path.join(archiveRoot, '02-项目档案', '项目甲', 'hardlink.md'));
    await expect(adapter.previewArchiveEntry('02-项目档案/项目甲/hardlink.md')).rejects.toThrow();
    await expect(adapter.listArchiveEntries('02-项目档案/项目甲')).resolves.not.toContainEqual(expect.objectContaining({ name: 'hardlink.md' }));
  });

  it('routes overview, search and preview through the isolated preview API', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-workspace-api-'));
    temporary.push(base);
    const stateDir = path.join(base, 'state');
    const servedRoot = path.join(base, 'served');
    const archiveRoot = path.join(base, 'AI协作档案');
    await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(path.join(archiveRoot, '00-入口'), { recursive: true}), fs.mkdir(path.join(archiveRoot, '02-项目档案'), { recursive: true})]);
    await fs.writeFile(path.join(archiveRoot, '00-入口', '00-开始这里.md'), '# 合成导航');
    await fs.writeFile(path.join(archiveRoot, '02-项目档案', 'API命中.txt'), 'API合成文本');
    const relativePath = '02-项目档案/可引用.md';
    const absolute = path.join(archiveRoot, relativePath);
    await fs.writeFile(absolute, '# 章节\r\n\r\n合成段落第一行\r\n合成段落第二行\r\n');
    const api = await createPreviewApi({
      WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir, port: 0, modelAdapter: null,
      archiveWorkspaceFactory: ({ store, stateDir: currentState }) => createArchiveWorkspace({ store, stateDir: currentState, servedRoot, documentsDir: path.join(base, 'Documents'), discoveryRoots: [archiveRoot] }),
    });
    try {
      await expect(api.call('getArchiveOverview', [])).resolves.toMatchObject({ suggestedLocation: archiveRoot, sections: [] });
      await api.call('bindArchiveLocation', [archiveRoot]);
      await expect(api.call('searchArchiveEntries', ['API命中'])).resolves.toMatchObject({ entries: [expect.objectContaining({ relativePath: '02-项目档案/API命中.txt' })], truncated: false });
      await expect(api.call('searchArchiveEntries', ['API合成文本', { searchContent: true, relativePath: '02-项目档案' }]))
        .resolves.toMatchObject({ entries: [expect.objectContaining({ relativePath: '02-项目档案/API命中.txt', matchLine: 1, snippet: 'API合成文本' })], truncated: false });
      await expect(api.call('previewArchiveEntry', ['02-项目档案/API命中.txt'])).resolves.toMatchObject({ type: 'text', text: 'API合成文本', truncated: false });
      const { bindingId } = await api.call('getArchiveLocation', []);
      const original = await api.call('previewArchiveEntry', [relativePath, bindingId]);
      const card = await api.call('saveCard', [{ title: '出处卡', projectName: '合成项目' }]);
      const request = { operation: 'save', relativePath, bindingId, contentSha256: original.contentSha256, startLine: 3, endLine: 4 };
      const passages = await api.call('cardArchivePassages', [card.id, request]);
      expect(passages).toEqual([expect.objectContaining({ bindingId, relativePath, startLine: 3, endLine: 4, contentSha256: original.contentSha256 })]);
      await expect(api.call('cardArchivePassages', [card.id, request])).resolves.toEqual(passages);
      await expect(api.call('listCardArchiveLinks', [card.id])).resolves.toEqual([]);
      await expect(api.call('cardArchivePassages', [card.id, { ...request, startLine: 2, endLine: 2 }])).rejects.toThrow('archive-passage-lines-invalid');
      await expect(api.call('cardArchivePassages', [card.id, { ...request, endLine: 5 }])).rejects.toThrow('archive-passage-lines-invalid');
      await expect(api.call('cardArchivePassages', [card.id, { ...request, relativePath: '04-推广/未公开.md' }])).rejects.toThrow('archive-document-read-denied');
      await expect(api.call('previewArchiveEntry', [relativePath, 'other-archive-binding'])).rejects.toThrow('archive-binding-changed-before-read');
      const passage = passages[0];
      const render = (source) => renderToStaticMarkup(React.createElement(ArchiveMarkdownPreview, {
        adapter: {}, preview: { ...source, passage }, bindingId, cardId: card.id, busy: false,
      }));
      expect(render(original)).toContain('<mark>3 │ 合成段落第一行');
      await fs.writeFile(absolute, '# 章节\n当前不同版本\n');
      await expect(api.call('cardArchivePassages', [card.id, request])).rejects.toThrow('archive-passage-version-changed');
      const changed = await api.call('previewArchiveEntry', [relativePath, bindingId]);
      expect(render(changed)).toContain('原文版本已变化');
      expect(render(changed)).not.toContain('<mark>');
      await expect(api.call('cardArchivePassages', [card.id, { operation: 'list' }])).resolves.toEqual(passages);
      await expect(api.call('cardArchivePassages', [card.id, { operation: 'remove', id: passage.id }])).resolves.toEqual([]);
    } finally { api.close(); }
  });
});
