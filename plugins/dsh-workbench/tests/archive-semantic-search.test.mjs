import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createArchiveSemanticSearch } from '../src/host/archive-semantic-search.mjs';
import { createOfflineEmbedding } from '../src/host/offline-embedding.mjs';

const temporary = []; const stores = [];
const vector = (value) => [value, 1 - value, ...Array(510).fill(0)];
function fixture(options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-semantic-')); temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir); stores.push(store);
  const documents = options.documents ?? new Map([['02-项目档案/budget.md', '预算不足，项目暂停等待经费。'], ['02-项目档案/fishing.md', '垂钓记录与鱼饵。']]);
  let bindingId = 'synthetic-binding'; let owner = true;
  const archiveWorkspace = {
    getArchiveLocation: async () => {
      await options.beforeLocation?.();
      return { bindingId, root: stateDir, identityValid: true };
    },
    readArchiveDocument: async (relativePath, unused, expected) => {
      if (bindingId !== expected) throw new Error('changed');
      if (!documents.has(relativePath)) throw new Error('missing');
      await options.beforeRead?.(relativePath);
      return { relativePath, text: documents.get(relativePath), truncated: false };
    },
  };
  let calls = 0;
  const embed = async ({ texts }) => { calls += 1; return texts.map((text) => vector(text.includes('鱼') ? 0 : 1)); };
  const service = createArchiveSemanticSearch({ store, archiveWorkspace, isOwnerAction: () => owner,
    embed: options.embed ?? embed, verifyModelDirectory: options.verifyModelDirectory ?? (async (dir) => dir) });
  return { service, store, documents, stateDir, calls: () => calls, changeBinding: () => { bindingId = 'changed-binding'; }, guest: () => { owner = false; }, owner: () => { owner = true; } };
}
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('local semantic index', () => {
  it('requires Owner configuration/index/search and performs no startup inference', async () => {
    const f = fixture(); expect(f.calls()).toBe(0);
    expect((await f.service.status()).modelDirectory).toBeNull();
    await expect(f.service.index(['02-项目档案/budget.md'])).rejects.toThrow('model-not-configured');
    f.guest();
    await expect(f.service.configure(f.stateDir)).rejects.toThrow('owner-required');
    await expect(f.service.status()).rejects.toThrow('owner-required');
    await expect(f.service.search({ query: '预算', relativePaths: ['02-项目档案/budget.md'] })).rejects.toThrow('owner-required');
  });

  it('stores vectors and source hashes, searches only the requested scope, and re-reads source snippets', async () => {
    const f = fixture(); await f.service.configure(f.stateDir);
    await f.service.index([...f.documents.keys()]);
    const stored = f.store.db.prepare('SELECT chunks_json FROM workbench_semantic_documents').all();
    expect(stored.every((row) => !row.chunks_json.includes('预算不足'))).toBe(true);
    expect(stored.every((row) => !row.chunks_json.includes('经费'))).toBe(true);
    const result = await f.service.search({ query: '缺少资金', relativePaths: ['02-项目档案/budget.md'] });
    expect(result.hits).toHaveLength(1); expect(result.hits[0].text).toContain('预算不足');
    expect(result.hits[0].line).toBe(1); expect(result.hits[0].contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.hits[0].passage).toMatchObject({ relativePath: '02-项目档案/budget.md', startLine: 1,
      bindingId: result.hits[0].bindingId, contentSha256: result.hits[0].contentSha256 });
    const onlyOther = await f.service.search({ query: '缺少资金', relativePaths: ['02-项目档案/fishing.md'] });
    expect(onlyOther.hits.map((item) => item.relativePath)).toEqual(['02-项目档案/fishing.md']);
  });

  it('excludes changed source text until explicitly reindexed', async () => {
    const f = fixture(); const relativePaths = ['02-项目档案/budget.md'];
    const search = () => f.service.search({ query: '项目暂停', relativePaths });
    await f.service.configure(f.stateDir); await f.service.index(relativePaths);
    const before = await search();
    f.documents.set(relativePaths[0], '修改后的新正文');
    expect(await search()).toMatchObject({ hits: [], stalePaths: relativePaths });
    await f.service.index(relativePaths);
    const refreshed = await search();
    expect(refreshed.stalePaths).toEqual([]);
    expect(refreshed.hits[0].text).toBe('修改后的新正文');
    expect(refreshed.hits[0].contentSha256).not.toBe(before.hits[0].contentSha256);
  });

  it('fills Owner results from the remaining scoped sources when earlier matches changed or moved', async () => {
    const { store, stateDir } = fixture();
    const archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-synthetic-archive-'));
    temporary.push(archiveRoot);
    const relativePaths = Array.from({ length: 7 }, (_, index) => `02-项目档案/source-${index}.md`);
    const text = '\n\n预算核对\n下一行合成正文\n';
    fs.mkdirSync(path.join(archiveRoot, '02-项目档案'), { recursive: true });
    for (const relativePath of relativePaths) fs.writeFileSync(path.join(archiveRoot, relativePath), text);
    const archiveWorkspace = createArchiveWorkspace({ store, stateDir, servedRoot: path.join(stateDir, 'served') });
    await archiveWorkspace.bindArchiveLocation(archiveRoot);
    const { bindingId } = await archiveWorkspace.getArchiveLocation();
    let queryRequests = 0;
    const service = createArchiveSemanticSearch({ store, archiveWorkspace, isOwnerAction: () => true, verifyModelDirectory: async dir => dir,
      embed: async ({ texts, kind }) => { if (kind === 'query') queryRequests += 1; return texts.map(() => vector(1)); } });
    try {
      await service.configure(stateDir);
      await service.index(relativePaths);
      const input = { query: '预算核对', relativePaths: relativePaths.slice(0, 6) };
      const before = await service.search(input);
      expect(before.hits.map(hit => hit.relativePath)).toEqual(relativePaths.slice(0, 4));
      fs.writeFileSync(path.join(archiveRoot, relativePaths[0]), '原文已更新');
      const afterEdit = await service.search(input);
      expect(afterEdit.hits.map(hit => hit.relativePath)).toEqual(relativePaths.slice(1, 5));
      expect(afterEdit.stalePaths).toEqual([relativePaths[0]]);
      fs.renameSync(path.join(archiveRoot, relativePaths[1]), path.join(archiveRoot, '02-项目档案', 'moved.md'));
      const after = await service.search(input);
      expect(after.hits.map(hit => hit.relativePath)).toEqual(relativePaths.slice(2, 6));
      expect(after.stalePaths).toEqual([relativePaths[0]]);
      expect(after.unavailablePaths).toEqual([relativePaths[1]]);
      expect(queryRequests).toBe(1);
      for (const hit of after.hits) {
        const source = await archiveWorkspace.readArchiveDocument(hit.passage.relativePath, null, hit.passage.bindingId);
        expect(hit.passage).toMatchObject({ startLine: 3, endLine: 4, bindingId, contentSha256: hit.contentSha256 });
        expect(source.text.split('\n').slice(hit.passage.startLine - 1, hit.passage.endLine).join('\n')).toBe(hit.text);
      }
      const taskMemoryRank = await service.rankAuthorizedPaths({ ...input, bindingId });
      expect(taskMemoryRank.hits.map(hit => hit.relativePath)).toEqual(relativePaths.slice(0, 4));
    } finally { await service.close(); }
  });

  it('reuses only the last Owner query after validating the model and re-reading the source', async () => {
    let verifies = 0;
    let modifiedModel = false;
    const f = fixture({ verifyModelDirectory: async dir => {
      verifies += 1;
      if (modifiedModel) throw new Error('offline-model-fingerprint-changed');
      return dir;
    } });
    const relativePaths = ['02-项目档案/budget.md'];
    const search = query => f.service.search({ query, relativePaths });
    await f.service.configure(f.stateDir);
    await f.service.index(relativePaths);
    const original = await search('资金短缺');
    const afterFirst = f.calls();
    expect(await search(' 资金短缺 ')).toEqual(original);
    expect(f.calls()).toBe(afterFirst);
    expect(verifies).toBe(2);

    await f.service.rankAuthorizedPaths({ query: '资金短缺', relativePaths, bindingId: 'synthetic-binding' });
    expect(f.calls()).toBe(afterFirst + 1);
    f.documents.set(relativePaths[0], '已经变动的合成正文');
    expect(await search('资金短缺')).toMatchObject({ hits: [], stalePaths: relativePaths });
    expect(f.calls()).toBe(afterFirst + 1);
    expect(verifies).toBe(3);

    modifiedModel = true;
    await expect(search('资金短缺')).rejects.toThrow('offline-model-fingerprint-changed');
    expect(f.calls()).toBe(afterFirst + 1);
    modifiedModel = false;
    await search('资金短缺');
    expect(f.calls()).toBe(afterFirst + 2);
    await search('采购计划');
    await search('资金短缺');
    expect(f.calls()).toBe(afterFirst + 4);
  });

  it('honors cancellation during cached model verification and drops the cached query', async () => {
    let onStart;
    const started = new Promise(resolve => { onStart = resolve; });
    const f = fixture({ verifyModelDirectory: async (dir, { signal } = {}) => {
      if (!signal) return dir;
      onStart();
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } });
    const relativePaths = ['02-项目档案/budget.md'];
    const input = { query: '资金短缺', relativePaths };
    await f.service.configure(f.stateDir);
    await f.service.index(relativePaths);
    await f.service.search(input);
    const calls = f.calls();
    const search = f.service.search(input);
    await Promise.race([started, search]);
    expect(f.service.cancelCurrentOwnerOperation()).toEqual({ cancelled: true });
    await expect(search).rejects.toThrow('semantic-operation-cancelled');
    expect(f.calls()).toBe(calls);
    expect(await f.service.search(input)).toMatchObject({ status: 'ranked' });
    expect(f.calls()).toBe(calls + 1);
    await f.service.close();
  });

  it('rejects protected paths and stops an index transaction if the binding changes during inference', async () => {
    let change;
    const f = fixture({ embed: async ({ texts }) => { change(); return texts.map(() => vector(1)); } });
    change = f.changeBinding; await f.service.configure(f.stateDir);
    await expect(f.service.index(['99-杂项归档/private.md'])).rejects.toThrow('策略禁止访问');
    await expect(f.service.index(['02-项目档案/budget.md'])).rejects.toThrow();
    expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_semantic_documents').get().n).toBe(0);
  });

  it('does not invoke a model for missing indexes and rejects invalid vectors without partial records', async () => {
    const f = fixture({ embed: async () => [[NaN]] }); await f.service.configure(f.stateDir);
    expect((await f.service.search({ query: '检索', relativePaths: ['02-项目档案/budget.md'] })).status).toBe('not-indexed');
    await expect(f.service.index(['02-项目档案/budget.md'])).rejects.toThrow('vectors-invalid');
    expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_semantic_documents').get().n).toBe(0);
  });

  it('uses hashed BM25 terms to rescue a relevant passage while retaining dense-only synonym matching', async () => {
    const documents = new Map([
      ['02-项目档案/shelf.md', '- 架构说明：工具部署在本机服务器上。'],
      ['02-项目档案/seafood.md', '- 鲜鱼冷链运输要求维持低温保鲜。'],
      ['02-项目档案/other.md', '- 其他记录。'],
    ]);
    const embed = async ({ texts, kind }) => texts.map((text) => kind === 'query' ? vector(1)
      : text.includes('工具部署') ? vector(1) : text.includes('鲜鱼') ? vector(0.9) : vector(0));
    const f = fixture({ documents, embed }); await f.service.configure(f.stateDir);
    await f.service.index([...documents.keys()]);
    const rescued = await f.service.search({ query: '鲜鱼冷链运输保鲜', relativePaths: [...documents.keys()] });
    expect(rescued.hits[0].relativePath).toBe('02-项目档案/seafood.md');
    expect(rescued.hits[0].text).toContain('冷链运输');
    const synonymFixture = fixture({ embed: async ({ texts, kind }) => texts.map((text) => kind === 'query' || text.includes('预算不足') ? vector(1) : vector(0)) });
    await synonymFixture.service.configure(synonymFixture.stateDir); await synonymFixture.service.index(['02-项目档案/budget.md', '02-项目档案/fishing.md']);
    const synonym = await synonymFixture.service.search({ query: '资金吃紧，暂缓开展', relativePaths: ['02-项目档案/budget.md', '02-项目档案/fishing.md'] });
    expect(synonym.hits[0].relativePath).toBe('02-项目档案/budget.md');
  });

  it('uses paragraph boundaries and preserves UTF-16 offsets through an emoji at the window boundary', async () => {
    const source = `${'汉'.repeat(319)}😀${'甲'.repeat(180)}唯一目标${'乙'.repeat(500)}\n\n## 另一段\n- 次要内容`;
    const documents = new Map([['02-项目档案/utf16.md', source]]);
    const embed = async ({ texts, kind }) => texts.map((text) => kind === 'query' ? vector(1)
      : text.includes('唯一目标') ? vector(1) : vector(0));
    const f = fixture({ documents, embed }); await f.service.configure(f.stateDir);
    const indexed = await f.service.index([...documents.keys()]);
    expect(indexed.indexedChunks).toBe(6);
    const result = await f.service.search({ query: '同义替代表达', relativePaths: [...documents.keys()] });
    expect(result.hits[0].start).toBe(319);
    expect(source.slice(result.hits[0].start, result.hits[0].end)).toContain('😀');
    expect(result.hits[0].text).toContain('唯一目标');
    expect(result.hits[0].text).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
  });

  it('excludes old index formats without inference and reports the refresh count', async () => {
    const f = fixture(); await f.service.configure(f.stateDir); await f.service.index(['02-项目档案/budget.md']);
    f.store.db.prepare("UPDATE workbench_semantic_documents SET model_key='old-format'").run();
    expect(await f.service.status()).toMatchObject({ outdatedDocumentCount: 1, documents: [] });
    const calls = f.calls();
    await expect(f.service.rankAuthorizedPaths({ query: '预算不足', bindingId: 'synthetic-binding', relativePaths: ['02-项目档案/budget.md'] }))
      .resolves.toMatchObject({ status: 'outdated-index', hits: [] });
    expect(f.calls()).toBe(calls);
  });

  it('rejects changed malformed index bytes after a successful rank without requesting a new embedding', async () => {
    const f = fixture(); await f.service.configure(f.stateDir); await f.service.index(['02-项目档案/budget.md']);
    const request = { query: '预算不足', bindingId: 'synthetic-binding', relativePaths: ['02-项目档案/budget.md'] };
    expect((await f.service.rankAuthorizedPaths(request)).hits).toHaveLength(1);
    const row = f.store.db.prepare('SELECT chunks_json FROM workbench_semantic_documents').get();
    const chunks = JSON.parse(row.chunks_json); chunks[0].termFrequencies[0][0] = '预算';
    f.store.db.prepare('UPDATE workbench_semantic_documents SET chunks_json=?').run(JSON.stringify(chunks));
    const calls = f.calls();
    await expect(f.service.rankAuthorizedPaths(request)).rejects.toThrow('semantic-index-cache-invalid');
    expect(f.calls()).toBe(calls);
  });

  it('reuses large verified rows only across a stable SQLite revision', async () => {
    const relativePath = '02-项目档案/large.md';
    const documents = new Map([[relativePath, Array.from({ length: 48 }, (_, index) => `- synthetic segment ${index}`).join('\n')]]);
    const denseVector = Array.from({ length: 512 }, (_, index) => index / 1024 + 0.0000000123);
    const f = fixture({ documents, embed: async ({ texts }) => texts.map(() => denseVector) });
    await f.service.configure(f.stateDir);
    await f.service.index([relativePath]);
    const db = f.store.db;
    const saved = db.prepare('SELECT chunks_json AS chunks FROM workbench_semantic_documents').get().chunks;
    expect(Buffer.byteLength(saved)).toBeGreaterThan(256 * 1024);
    const request = { query: 'synthetic', bindingId: 'synthetic-binding', relativePaths: [relativePath] };
    const rank = () => f.service.rankAuthorizedPaths(request);
    const writeLocal = db.prepare('UPDATE workbench_semantic_documents SET chunks_json=?');
    const writer = new DatabaseSync(f.store.databasePath);
    const writeExternal = writer.prepare('UPDATE workbench_semantic_documents SET chunks_json=?');
    const statements = Object.getPrototypeOf(db.prepare('SELECT 1'));
    const originalGet = statements.get;
    let reads = 0;
    let handleRevisionRead;
    const get = vi.spyOn(statements, 'get').mockImplementation(function (...args) {
      const result = originalGet.apply(this, args);
      if (this.sourceSQL.includes('FROM main.workbench_semantic_documents WHERE binding_id=? AND relative_path=?')) reads++;
      if (this.sourceSQL.includes('FROM pragma_data_version CROSS JOIN pragma_schema_version')) handleRevisionRead?.();
      return result;
    });
    try {
      const expected = await rank();
      await rank();
      reads = 0;
      expect(await rank()).toEqual(expected);
      expect(reads).toBe(0);

      writeLocal.run('{}');
      await expect(rank()).rejects.toThrow('semantic-index-cache-invalid');
      writeLocal.run(saved);
      await rank();
      await rank();

      handleRevisionRead = () => {
        handleRevisionRead = undefined;
        writeExternal.run('{}');
      };
      await expect(rank()).rejects.toThrow('semantic-index-cache-invalid');
      writeExternal.run(saved);
      expect(await rank()).toEqual(expected);
      await rank();

      db.exec('BEGIN');
      try {
        writeLocal.run('{}');
        await expect(rank()).rejects.toThrow('semantic-index-cache-invalid');
      } finally {
        db.exec('ROLLBACK');
      }
      expect(await rank()).toEqual(expected);
      await rank();
      db.exec('ALTER TABLE workbench_semantic_documents RENAME TO synthetic_index_backup');
      try {
        await expect(rank()).rejects.toThrow('no such table');
      } finally {
        db.exec('ALTER TABLE synthetic_index_backup RENAME TO workbench_semantic_documents');
      }
      expect(await rank()).toEqual(expected);
    } finally {
      get.mockRestore();
      writer.close();
    }
  });

  it('ranks 260 cached chunks across two separately indexed documents without exposing lexical cache fields', async () => {
    const documents = new Map([
      ['02-项目档案/alpha.md', Array.from({ length: 130 }, (_, index) => `- alpha segment ${index} evidence.`).join('\n\n')],
      ['02-项目档案/beta.md', Array.from({ length: 130 }, (_, index) => `- beta segment ${index} evidence.`).join('\n\n')],
    ]);
    const embed = async ({ texts, kind }) => texts.map((text) => kind === 'query' ? vector(1)
      : text.includes('alpha') ? vector(0.9) : vector(0.8));
    const f = fixture({ documents, embed }); await f.service.configure(f.stateDir);
    expect((await f.service.index(['02-项目档案/alpha.md'])).indexedChunks).toBe(130);
    expect((await f.service.index(['02-项目档案/beta.md'])).indexedChunks).toBe(130);
    const rows = f.store.db.prepare('SELECT relative_path,chunks_json FROM workbench_semantic_documents ORDER BY relative_path').all();
    expect(rows.map((row) => JSON.parse(row.chunks_json).length)).toEqual([130, 130]);
    expect(rows.every((row) => !row.chunks_json.includes('alpha segment') && !row.chunks_json.includes('beta segment'))).toBe(true);
    const result = await f.service.rankAuthorizedPaths({ query: 'no lexical overlap', bindingId: 'synthetic-binding', relativePaths: [...documents.keys()] });
    expect(result.status).toBe('ranked'); expect(result.hits).toHaveLength(2);
    expect(result.hits.map((hit) => hit.relativePath)).toEqual(['02-项目档案/alpha.md', '02-项目档案/beta.md']);
    expect(result.hits.every((hit) => !('text' in hit) && !('termFrequencies' in hit) && !('tokenLength' in hit))).toBe(true);
  });

  it('keeps source line offsets and rejects an over-limit batch before replacing any index', async () => {
    const first = '02-项目档案/first.md';
    const second = '02-项目档案/second.md';
    const blank = '02-项目档案/blank.md';
    const documents = new Map([
      [first, Array.from({ length: 240 }, (_, index) => `# 标题 ${index}`).join('\r\n\r\n')],
      [second, Array.from({ length: 16 }, (_, index) => `- 列表 ${index}`).join('\n\n')],
      [blank, '\r\n \n'],
    ]);
    const f = fixture({ documents });
    await f.service.configure(f.stateDir);
    expect(await f.service.index([...documents.keys()])).toMatchObject({ indexedChunks: 256, indexedDocuments: 3 });
    const stored = () => f.store.db.prepare('SELECT * FROM workbench_semantic_documents ORDER BY relative_path').all();
    const before = stored();
    for (const row of before) {
      const text = documents.get(row.relative_path);
      for (const chunk of JSON.parse(row.chunks_json)) {
        expect(chunk.line).toBe(text.slice(0, chunk.start).split('\n').length);
      }
    }
    documents.set(second, documents.get(second) + '\n- 超出剩余额度');
    const embeddingCalls = f.calls();
    await expect(f.service.index([...documents.keys()])).rejects.toThrow('semantic-index-limit');
    expect(f.calls()).toBe(embeddingCalls);
    expect(stored()).toEqual(before);
  });

  it('cancels before the first embedding and does not create an index row', async () => {
    let releaseRead; let markRead;
    const readStarted = new Promise((resolve) => { markRead = resolve; });
    const f = fixture({ beforeRead: async () => { markRead(); await new Promise((resolve) => { releaseRead = resolve; }); } });
    await f.service.configure(f.stateDir);
    const indexing = f.service.index(['02-项目档案/budget.md']);
    await readStarted;
    f.guest();
    expect(() => f.service.cancelCurrentOwnerOperation()).toThrow('semantic-owner-required');
    f.owner();
    expect(f.service.cancelCurrentOwnerOperation()).toEqual({ cancelled: true });
    releaseRead();
    await expect(indexing).rejects.toThrow('semantic-operation-cancelled');
    expect(f.calls()).toBe(0);
    expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_semantic_documents').get().n).toBe(0);
  });

  it('cancels an active embedding without replacing old index data or cancelling parallel TaskMemory ranking', async () => {
    let runEmbed = async ({ texts }) => texts.map(() => vector(1));
    let releaseOwner; let markOwner;
    const ownerStarted = new Promise((resolve) => { markOwner = resolve; });
    const f = fixture({ embed: (input) => runEmbed(input) });
    await f.service.configure(f.stateDir); await f.service.index(['02-项目档案/budget.md']);
    const prior = f.store.db.prepare('SELECT * FROM workbench_semantic_documents').get();
    f.documents.set('02-项目档案/budget.md', '更新后的预算说明。');
    runEmbed = ({ texts, signal }) => new Promise((resolve, reject) => {
      if (signal) { markOwner(); releaseOwner = () => resolve(texts.map(() => vector(0))); }
      else resolve(texts.map(() => vector(1)));
    });
    const indexing = f.service.index(['02-项目档案/budget.md']);
    await ownerStarted;
    await expect(f.service.rankAuthorizedPaths({ query: '预算项目', bindingId: 'synthetic-binding', relativePaths: ['02-项目档案/budget.md'] }))
      .resolves.toMatchObject({ status: 'ranked' });
    expect(f.service.cancelCurrentOwnerOperation()).toEqual({ cancelled: true });
    releaseOwner();
    await expect(indexing).rejects.toThrow('semantic-operation-cancelled');
    expect(f.store.db.prepare('SELECT * FROM workbench_semantic_documents').get()).toEqual(prior);
  });

  it('checks cancellation after source revalidation and immediately before the index transaction', async () => {
    let reads = 0; let holdRecheck = false; let releaseRecheck; let markRecheck;
    const recheckStarted = new Promise((resolve) => { markRecheck = resolve; });
    const f = fixture({ beforeRead: async () => {
      reads += 1;
      if (holdRecheck && reads === 2) { markRecheck(); await new Promise((resolve) => { releaseRecheck = resolve; }); }
    } });
    await f.service.configure(f.stateDir); await f.service.index(['02-项目档案/budget.md']);
    const prior = f.store.db.prepare('SELECT * FROM workbench_semantic_documents').get();
    f.documents.set('02-项目档案/budget.md', '重新核对的新正文。'); reads = 0; holdRecheck = true;
    const indexing = f.service.index(['02-项目档案/budget.md']);
    await recheckStarted;
    expect(f.service.cancelCurrentOwnerOperation()).toEqual({ cancelled: true });
    releaseRecheck();
    await expect(indexing).rejects.toThrow('semantic-operation-cancelled');
    expect(f.store.db.prepare('SELECT * FROM workbench_semantic_documents').get()).toEqual(prior);
  });

  it('rejects late and unbound cancellation while another identified search is active', async () => {
    let started;
    const secondStarted = new Promise(resolve => { started = resolve; });
    const f = fixture({ embed: ({ texts, kind, signal }) => {
      if (kind !== 'query' || texts[0] !== '第二个请求') return texts.map(() => vector(1));
      started(signal);
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(texts.map(() => vector(1))), { once: true }));
    } });
    const relativePaths = ['02-项目档案/budget.md'];
    const firstId = randomUUID(); const secondId = randomUUID();
    await f.service.configure(f.stateDir);
    await f.service.index(relativePaths, randomUUID());
    await f.service.search({ query: '第一个请求', relativePaths, operationId: firstId });
    const second = f.service.search({ query: '第二个请求', relativePaths, operationId: secondId });
    const signal = await secondStarted;
    const late = f.service.cancelCurrentOwnerOperation(firstId);
    const unbound = f.service.cancelCurrentOwnerOperation();
    const abortedBeforeMatching = signal.aborted;
    const matched = f.service.cancelCurrentOwnerOperation(secondId);
    await expect(second).rejects.toThrow('semantic-operation-cancelled');
    expect(late).toEqual({ cancelled: false });
    expect(unbound).toEqual({ cancelled: false });
    expect(abortedBeforeMatching).toBe(false);
    expect(matched).toEqual({ cancelled: true });
  });

  it('reports the index result when cancellation arrives after the index transaction', async () => {
    let holdStatus = false; let reads = 0; let releaseStatus; let markStatus;
    const statusStarted = new Promise(resolve => { markStatus = resolve; });
    const f = fixture({ beforeLocation: async () => {
      if (holdStatus && ++reads === 3) {
        markStatus();
        await new Promise(resolve => { releaseStatus = resolve; });
      }
    } });
    const operationId = randomUUID();
    await f.service.configure(f.stateDir);
    holdStatus = true;
    const indexing = f.service.index(['02-项目档案/budget.md'], operationId);
    await statusStarted;
    expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_semantic_documents').get().n).toBe(1);
    const cancelled = f.service.cancelCurrentOwnerOperation(operationId);
    releaseStatus();
    await expect(indexing).resolves.toMatchObject({ indexedDocuments: 1 });
    expect(cancelled).toEqual({ cancelled: false });
  });

  it('waits for the embedding child close after cancellation', async () => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => { child.killed = true; return true; };
    const controller = new AbortController();
    const embed = createOfflineEmbedding({ spawnProcess: () => child });
    let settled = false;
    const operation = embed({ modelDir: path.resolve(os.tmpdir()), texts: ['取消验证'], signal: controller.signal }).finally(() => { settled = true; });
    controller.abort(); await Promise.resolve();
    expect(child.killed).toBe(true); expect(settled).toBe(false);
    child.emit('close', null); child.stdout.end(); child.stderr.end();
    await expect(operation).rejects.toThrow('semantic-operation-cancelled');
    expect(settled).toBe(true);
  });

  it('reads ordered batch results from one child and requires every result before indexing', async () => {
    const spawned = [];
    const embed = createOfflineEmbedding({ spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
      child.kill = () => true;
      const record = { child, input: '' };
      child.stdin.on('data', chunk => { record.input += chunk; });
      spawned.push(record);
      return child;
    } });
    const modelDir = path.resolve(os.tmpdir());
    const first = { dimensions: 512, vectors: [vector(0.2), vector(0.3)] };
    const second = { dimensions: 512, vectors: [vector(0.7)] };
    const complete = embed.batches({ modelDir, batches: [['一', '二'], ['三']] });
    expect(spawned).toHaveLength(1);
    const { child: working, input } = spawned[0];
    expect(JSON.parse(input).batches).toEqual([['一', '二'], ['三']]);
    const firstLine = JSON.stringify(first);
    working.stdout.write(firstLine.slice(0, 32));
    working.stdout.end(`${firstLine.slice(32)}\n${JSON.stringify(second)}\n`);
    working.emit('close', 0);
    await expect(complete).resolves.toEqual([first.vectors, second.vectors]);

    const f = fixture({ embed }); await f.service.configure(f.stateDir);
    const work = f.service.index([...f.documents.keys()]);
    await expect.poll(() => spawned.length).toBe(2);
    const { child: incomplete, input: indexInput } = spawned[1];
    expect(JSON.parse(indexInput).batches).toEqual([...f.documents.values()].map(text => [text]));
    incomplete.stdout.end(`${JSON.stringify(second)}\n`);
    incomplete.emit('close', 0);
    await expect(work).rejects.toThrow('offline-embedding-output-invalid');
    expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_semantic_documents').get().n).toBe(0);
    await f.service.close();
  });

  it('closes its embedding instance workers, waits for close, and rejects new work', async () => {
    const children = []; let markFirstSpawn; let markSecondSpawn;
    const firstSpawned = new Promise((resolve) => { markFirstSpawn = resolve; });
    const secondSpawned = new Promise((resolve) => { markSecondSpawn = resolve; });
    const embed = createOfflineEmbedding({ spawnProcess: () => {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
      child.kill = () => { child.killed = true; return true; };
      children.push(child);
      (children.length === 1 ? markFirstSpawn : markSecondSpawn)();
      return child;
    } });
    const f = fixture({ embed });
    await f.service.configure(f.stateDir);
    const indexing = f.service.index(['02-项目档案/budget.md']);
    await firstSpawned;
    const parallelEmbedding = embed({ modelDir: f.stateDir, texts: ['TaskMemory并行查询'] });
    await secondSpawned;
    let closed = false;
    const closing = f.service.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(children[0].killed).toBe(true);
    expect(children[1].killed).toBeUndefined();
    expect(closed).toBe(false);
    children[0].emit('close', null); children[0].stdout.end(); children[0].stderr.end();
    await expect(indexing).rejects.toThrow('semantic-operation-cancelled');
    await Promise.resolve();
    expect(children[1].killed).toBe(true);
    expect(closed).toBe(false);
    children[1].emit('close', null); children[1].stdout.end(); children[1].stderr.end();
    await expect(parallelEmbedding).rejects.toThrow('offline-embedding-runtime-failed');
    await closing;
    expect(closed).toBe(true);
    await expect(f.service.index(['02-项目档案/budget.md'])).rejects.toThrow('semantic-service-closed');
  });

  it.skipIf(!process.env.AIWB_TEST_OFFLINE_MODEL)('retrieves Chinese paraphrases with the pinned real local model and no DSH call', async () => {
    const f = fixture({ embed: createOfflineEmbedding() });
    const actual = createArchiveSemanticSearch({ store: f.store, archiveWorkspace: {
      getArchiveLocation: async () => ({ bindingId: 'real-synthetic', root: f.stateDir, identityValid: true }),
      readArchiveDocument: async (relativePath) => ({ relativePath, text: f.documents.get(relativePath), truncated: false }),
    }, isOwnerAction: () => true });
    await actual.configure(process.env.AIWB_TEST_OFFLINE_MODEL);
    await actual.index([...f.documents.keys()]);
    const result = await actual.search({ query: '上次为何没钱做下去了？', relativePaths: [...f.documents.keys()] });
    expect(result.hits[0].relativePath).toBe('02-项目档案/budget.md');
    expect(result.hits[0].score).toBeGreaterThan(result.hits[1].score);
  });
});
