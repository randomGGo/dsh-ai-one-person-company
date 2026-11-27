import { createHash } from 'node:crypto';
import { normalizeRelPath, LISTED_ONLY_TOP_DIRS } from '../../../../src/main/archive/guard.ts';
import { createOfflineEmbedding, verifyOfflineModelDirectory, OFFLINE_EMBEDDING_MODEL,
  OFFLINE_EMBEDDING_BATCH_SIZE, MAX_OFFLINE_EMBEDDING_TEXTS } from './offline-embedding.mjs';
import { archiveDocumentLines, validArchiveLineRange } from '../shared/archive-passage.mjs';

const digest = (text) => createHash('sha256').update(text).digest('hex');
const INDEX_FORMAT_VERSION = 2;
const MAX_INDEX_CHUNKS = MAX_OFFLINE_EMBEDDING_TEXTS;
const MAX_SEARCH_PATHS = 16;
const MAX_SEARCH_RESULTS = 4;
const MAX_CHUNK_CHARS = 400;
const MAX_INDEX_JSON_BYTES = 12 * 1024 * 1024;
const MAX_DECODED_INDEX_CHUNKS = 1024;
const MIN_REVISION_CHECK_BYTES = 256 * 1024;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const RRF_K = 60;
const segmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' });
const INDEX_KEY = digest(JSON.stringify({ model: OFFLINE_EMBEDDING_MODEL, indexFormatVersion: INDEX_FORMAT_VERSION,
  tokenizer: { id: 'Intl.Segmenter', locale: 'zh-Hans', granularity: 'word', normalization: 'NFKC', lowercase: true, icu: process.versions.icu },
  bm25: { k1: BM25_K1, b: BM25_B } }));
const tokenize = (text) => [...segmenter.segment(text)].filter((item) => item.isWordLike)
  .map((item) => item.segment.normalize('NFKC').toLocaleLowerCase('zh-Hans'));
const termFrequenciesFor = (text) => {
  const frequencies = new Map(); const terms = tokenize(text);
  for (const term of terms) { const hash = digest(term); frequencies.set(hash, (frequencies.get(hash) ?? 0) + 1); }
  return { tokenLength: terms.length, termFrequencies: [...frequencies].sort(([left], [right]) => left.localeCompare(right)) };
};
const validatePaths = (paths) => {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_SEARCH_PATHS) throw new Error('semantic-paths-invalid');
  const normalized = paths.map((value) => {
    if (typeof value !== 'string' || value.length > 1024) throw new Error('semantic-paths-invalid');
    const relative = normalizeRelPath(value);
    if (!/\.md$/i.test(relative) || LISTED_ONLY_TOP_DIRS.has(relative.split('/')[0])) throw new Error('semantic-path-denied');
    return relative;
  });
  if (new Set(normalized).size !== normalized.length) throw new Error('semantic-paths-duplicate');
  return normalized;
};
function chunksFor(text, limit) {
  if (Buffer.byteLength(text) > 128 * 1024) throw new Error('semantic-document-too-large');
  const lines = []; let offset = 0;
  for (const raw of text.match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!raw) continue;
    const value = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    lines.push({ start: offset, end: offset + value.length, value }); offset += raw.length;
  }
  const blocks = []; let current = null;
  const flush = () => { if (current) { blocks.push(current); current = null; } };
  for (const line of lines) {
    if (!line.value.trim()) { flush(); continue; }
    const listItem = /^\s{0,3}(?:[-+*]|\d+[.)])\s+/.test(line.value);
    const heading = /^\s{0,3}#{1,6}\s/.test(line.value);
    if (listItem) { flush(); current = { start: line.start, end: line.end }; }
    else if (heading) { flush(); current = { start: line.start, end: line.end }; flush(); }
    else if (!current) current = { start: line.start, end: line.end };
    else current.end = line.end;
  }
  flush();
  const chunks = [];
  let lineIndex = 0;
  for (const block of blocks) {
    for (let cursor = block.start; cursor < block.end; cursor += 320) {
      const start = cursor > block.start && /[\uDC00-\uDFFF]/.test(text[cursor]) ? cursor - 1 : cursor;
      let end = Math.min(start + MAX_CHUNK_CHARS, block.end);
      if (end < block.end && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
      const excerpt = text.slice(start, end);
      if (!excerpt.trim()) continue;
      if (chunks.length === limit) throw new Error('semantic-index-limit');
      while (lineIndex + 1 < lines.length && lines[lineIndex + 1].start <= start) lineIndex += 1;
      chunks.push({ start, end, line: lineIndex + 1, text: excerpt, ...termFrequenciesFor(excerpt) });
    }
  }
  return chunks;
}
function validateVectors(vectors, count) {
  if (!Array.isArray(vectors) || vectors.length !== count || vectors.some((vector) => !Array.isArray(vector) || vector.length !== 512 || vector.some((value) => !Number.isFinite(value) || Math.abs(value) > 1))) throw new Error('semantic-vectors-invalid');
}
function validateCachedChunks(serialized) {
  if (typeof serialized !== 'string') throw new Error('semantic-index-cache-invalid');
  const bytes = Buffer.byteLength(serialized);
  if (bytes > MAX_INDEX_JSON_BYTES) throw new Error('semantic-index-cache-invalid');
  let chunks;
  try { chunks = JSON.parse(serialized); } catch { throw new Error('semantic-index-cache-invalid'); }
  if (!Array.isArray(chunks) || chunks.length > MAX_INDEX_CHUNKS) throw new Error('semantic-index-cache-invalid');
  const expectedKeys = ['end', 'line', 'start', 'termFrequencies', 'tokenLength', 'vector'];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk) || Object.keys(chunk).sort().join(',') !== expectedKeys.join(',')) throw new Error('semantic-index-cache-invalid');
    if (!Number.isSafeInteger(chunk.start) || chunk.start < 0 || !Number.isSafeInteger(chunk.end) || chunk.end <= chunk.start
      || chunk.end - chunk.start > MAX_CHUNK_CHARS || !Number.isSafeInteger(chunk.line) || chunk.line < 1
      || !Number.isSafeInteger(chunk.tokenLength) || chunk.tokenLength < 0 || chunk.tokenLength > MAX_CHUNK_CHARS
      || !Array.isArray(chunk.termFrequencies) || chunk.termFrequencies.length > MAX_CHUNK_CHARS) throw new Error('semantic-index-cache-invalid');
    validateVectors([chunk.vector], 1);
    let total = 0; const seen = new Set();
    for (const pair of chunk.termFrequencies) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !/^[a-f0-9]{64}$/.test(pair[0])
        || !Number.isSafeInteger(pair[1]) || pair[1] < 1 || pair[1] > MAX_CHUNK_CHARS || seen.has(pair[0])) throw new Error('semantic-index-cache-invalid');
      seen.add(pair[0]); total += pair[1];
    }
    if (total !== chunk.tokenLength) throw new Error('semantic-index-cache-invalid');
  }
  return { serialized, bytes, chunks };
}

export function createArchiveSemanticSearch({ store, archiveWorkspace, isOwnerAction, embed = createOfflineEmbedding(), verifyModelDirectory = verifyOfflineModelDirectory } = {}) {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS workbench_semantic_settings (id INTEGER PRIMARY KEY CHECK(id=1),model_dir TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS workbench_semantic_documents (
      binding_id TEXT NOT NULL,relative_path TEXT NOT NULL,content_sha256 TEXT NOT NULL,model_key TEXT NOT NULL,
      chunks_json TEXT NOT NULL,indexed_at TEXT NOT NULL,PRIMARY KEY(binding_id,relative_path)) STRICT;`);
  const owner = () => { if (isOwnerAction?.() !== true) throw new Error('semantic-owner-required'); };
  const settings = () => db.prepare('SELECT model_dir AS modelDir FROM workbench_semantic_settings WHERE id=1').get();
  const readIndexedDocument = db.prepare(`SELECT relative_path, content_sha256, model_key, chunks_json
    FROM main.workbench_semantic_documents WHERE binding_id=? AND relative_path=?`);
  const readIndexRevision = db.prepare(`SELECT total_changes() AS changes, data_version, schema_version
    FROM pragma_data_version CROSS JOIN pragma_schema_version`);
  const indexRevision = () => {
    if (db.isTransaction) return null;
    const { changes, data_version: dataVersion, schema_version: schemaVersion } = readIndexRevision.get();
    return `${changes}:${dataVersion}:${schemaVersion}`;
  };
  const location = async () => {
    const value = await archiveWorkspace.getArchiveLocation();
    if (!value?.identityValid || typeof value.bindingId !== 'string' || !value.bindingId) throw new Error('semantic-archive-unavailable');
    return value;
  };
  const unchanged = async (before) => { const after = await location(); if (after.bindingId !== before.bindingId || after.root !== before.root) throw new Error('semantic-binding-changed'); };
  let activeOwnerOperation = null; let serviceClosed = false; let closePromise = null;
  let lastOwnerQuery = null;
  let lastDecodedIndex = null;
  const assertOpen = () => { if (serviceClosed) throw new Error('semantic-service-closed'); };
  const checkNotCancelled = (signal) => { if (signal.aborted) throw new Error('semantic-operation-cancelled'); };
  const validateOperationId = (id) => {
    if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) {
      throw new Error('invalid-semantic-operation-id');
    }
  };
  const runOwnerOperation = async (id, action) => {
    owner(); assertOpen(); if (activeOwnerOperation) throw new Error('semantic-operation-busy');
    validateOperationId(id);
    const controller = new AbortController(); let resolveCompletion;
    const operation = { id, controller, committed: false, completion: new Promise((resolve) => { resolveCompletion = resolve; }) };
    activeOwnerOperation = operation;
    try {
      const result = await action(controller.signal, () => { operation.committed = true; });
      if (!operation.committed) checkNotCancelled(controller.signal);
      return result;
    } finally { if (activeOwnerOperation === operation) activeOwnerOperation = null; resolveCompletion(); }
  };
  const status = async () => {
    owner(); assertOpen();
    const current = await location();
    return { model: { id: OFFLINE_EMBEDDING_MODEL.id, revision: OFFLINE_EMBEDDING_MODEL.revision, dimensions: 512, offline: true },
      modelDirectory: settings()?.modelDir ?? null,
      outdatedDocumentCount: db.prepare('SELECT count(*) AS count FROM workbench_semantic_documents WHERE binding_id=? AND model_key<>?').get(current.bindingId, INDEX_KEY).count,
      documents: db.prepare('SELECT relative_path AS relativePath,content_sha256 AS contentSha256,indexed_at AS indexedAt FROM workbench_semantic_documents WHERE binding_id=? AND model_key=? ORDER BY relative_path').all(current.bindingId, INDEX_KEY) };
  };
  const configure = async (directory) => {
    owner(); assertOpen(); if (activeOwnerOperation) throw new Error('semantic-operation-busy');
    const canonical = await verifyModelDirectory(directory); owner();
    db.prepare('INSERT INTO workbench_semantic_settings(id,model_dir) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET model_dir=excluded.model_dir').run(canonical);
    lastOwnerQuery = null;
    lastDecodedIndex = null;
    return status();
  };
  const index = async (relativePaths, operationId) => runOwnerOperation(operationId, async (signal, markCommitted) => {
    const paths = validatePaths(relativePaths); const config = settings();
    if (!config) throw new Error('semantic-model-not-configured');
    const current = await location(); const docs = []; let totalChunks = 0;
    for (const relativePath of paths) {
      checkNotCancelled(signal);
      const document = await archiveWorkspace.readArchiveDocument(relativePath, null, current.bindingId);
      if (document.truncated || typeof document.text !== 'string') throw new Error('semantic-document-incomplete');
      const chunks = chunksFor(document.text, MAX_INDEX_CHUNKS - totalChunks);
      totalChunks += chunks.length;
      docs.push({ relativePath, contentSha256: digest(document.text), chunks });
    }
    const batches = [];
    for (const { chunks } of docs) {
      for (let start = 0; start < chunks.length; start += OFFLINE_EMBEDDING_BATCH_SIZE) {
        batches.push(chunks.slice(start, start + OFFLINE_EMBEDDING_BATCH_SIZE));
      }
    }
    const inputs = batches.map((chunks) => chunks.map((chunk) => chunk.text));
    const runOptions = { modelDir: config.modelDir, kind: 'document', signal };
    checkNotCancelled(signal);
    const results = batches.length && typeof embed.batches === 'function' ? await embed.batches({ ...runOptions, batches: inputs }) : null;
    if (results !== null && (!Array.isArray(results) || results.length !== batches.length)) throw new Error('semantic-vectors-invalid');
    for (const [index, chunks] of batches.entries()) {
      checkNotCancelled(signal);
      const vectors = results === null ? await embed({ ...runOptions, texts: inputs[index] }) : results[index];
      checkNotCancelled(signal);
      validateVectors(vectors, chunks.length);
      chunks.forEach((chunk, position) => { chunk.vector = vectors[position]; delete chunk.text; });
    }
    for (const document of docs) {
      checkNotCancelled(signal);
      const again = await archiveWorkspace.readArchiveDocument(document.relativePath, null, current.bindingId);
      if (again.truncated || digest(again.text) !== document.contentSha256) throw new Error('semantic-document-changed');
      document.chunksJson = JSON.stringify(document.chunks);
      validateCachedChunks(document.chunksJson);
    }
    checkNotCancelled(signal); owner(); await unchanged(current);
    if (settings()?.modelDir !== config.modelDir) throw new Error('semantic-model-changed');
    checkNotCancelled(signal);
    store.transaction(() => {
      for (const document of docs) db.prepare(`INSERT INTO workbench_semantic_documents VALUES(?,?,?,?,?,?)
        ON CONFLICT(binding_id,relative_path) DO UPDATE SET content_sha256=excluded.content_sha256,model_key=excluded.model_key,chunks_json=excluded.chunks_json,indexed_at=excluded.indexed_at`)
        .run(current.bindingId, document.relativePath, document.contentSha256, INDEX_KEY, document.chunksJson, new Date().toISOString());
    });
    markCommitted();
    lastDecodedIndex = null;
    return { indexedDocuments: docs.length, indexedChunks: totalChunks, ...(await status()) };
  });
  // Caller supplies a previously authorized path list. This function returns only
  // index metadata; the caller must re-read the authoritative document and verify its digest.
  const rankAuthorizedPathsWithSignal = async ({ query, bindingId, relativePaths }, signal) => {
    assertOpen();
    if (typeof query !== 'string' || !query.trim() || query.length > 200) throw new Error('semantic-query-invalid');
    const paths = validatePaths(relativePaths); const current = await location();
    if (bindingId !== current.bindingId) throw new Error('semantic-binding-changed');
    const config = settings(); if (!config) throw new Error('semantic-model-not-configured');
    const previous = lastDecodedIndex?.bindingId === bindingId ? lastDecodedIndex : null;
    const cachedBytes = previous ? paths.reduce((bytes, relativePath) => bytes + (previous.entries.get(relativePath)?.bytes ?? 0), 0) : 0;
    const revision = cachedBytes >= MIN_REVISION_CHECK_BYTES ? indexRevision() : null;
    const reusable = revision !== null && revision === previous?.revision ? previous.entries : null;
    const readRows = (cached) => paths.map((relativePath) =>
      cached?.get(relativePath)?.document ?? readIndexedDocument.get(bindingId, relativePath)).filter(Boolean);
    let selectedRows = readRows(reusable);
    // Do not reuse a row across another connection's commit, or publish a cache from an open transaction.
    const stableRevision = revision !== null && revision === indexRevision() ? revision : null;
    if (reusable && stableRevision === null) selectedRows = readRows(null);
    const documents = selectedRows.filter((document) => document.model_key === INDEX_KEY);
    lastDecodedIndex = null;
    if (!documents.length) return { hits: [], status: selectedRows.length ? 'outdated-index' : 'not-indexed' };
    const entries = new Map();
    let retainedBytes = 0;
    let retainedChunks = 0;
    const chunksByDocument = documents.map((document) => {
      const saved = previous?.entries.get(document.relative_path);
      // If SQLite had to be reread, only the exact validated input can reuse its decoding.
      const entry = saved && saved.serialized === document.chunks_json ? saved : validateCachedChunks(document.chunks_json);
      if (retainedBytes + entry.bytes <= MAX_INDEX_JSON_BYTES && retainedChunks + entry.chunks.length <= MAX_DECODED_INDEX_CHUNKS) {
        entries.set(document.relative_path, { ...entry, document: { ...document, chunks_json: entry.serialized } });
        retainedBytes += entry.bytes;
        retainedChunks += entry.chunks.length;
      }
      return { document, chunks: entry.chunks };
    });
    lastDecodedIndex = { bindingId, revision: stableRevision, entries };
    const chunks = chunksByDocument.flatMap(({ document, chunks: values }) => values.map((chunk) => ({ ...chunk, relativePath: document.relative_path, contentSha256: document.content_sha256 })));
    const queryText = query.trim();
    const cacheKey = signal ? digest(JSON.stringify([bindingId, config.modelDir, queryText])) : null;
    const cached = cacheKey && lastOwnerQuery?.key === cacheKey ? lastOwnerQuery : null;
    if (cached) {
      try { await verifyModelDirectory(config.modelDir, { signal }); }
      catch (error) {
        lastOwnerQuery = null;
        checkNotCancelled(signal);
        if (error?.message === 'offline-model-fingerprint-changed') throw error;
        throw new Error('offline-embedding-runtime-failed');
      }
    }
    const vectors = cached?.vectors ?? await embed({ modelDir: config.modelDir, texts: [queryText], kind: 'query', ...(signal ? { signal } : {}) });
    if (signal) checkNotCancelled(signal);
    validateVectors(vectors, 1);
    await unchanged(current);
    if (cacheKey) { checkNotCancelled(signal); owner(); lastOwnerQuery = { key: cacheKey, vectors }; }
    const queryTerms = [...new Set(tokenize(queryText))].map((term) => digest(term));
    const frequenciesByChunk = chunks.map((chunk) => new Map(chunk.termFrequencies));
    const documentFrequency = new Map();
    for (const frequencies of frequenciesByChunk) for (const term of frequencies.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    const averageLength = chunks.length ? chunks.reduce((sum, chunk) => sum + chunk.tokenLength, 0) / chunks.length : 0;
    const scored = chunks.map((chunk, order) => {
      let bm25Score = 0;
      for (const term of queryTerms) {
        const termCount = frequenciesByChunk[order].get(term) ?? 0;
        if (!termCount) continue;
        const frequency = documentFrequency.get(term) ?? 0;
        const idf = Math.log(1 + (chunks.length - frequency + 0.5) / (frequency + 0.5));
        bm25Score += idf * (termCount * (BM25_K1 + 1)) / (termCount + BM25_K1 * (1 - BM25_B + BM25_B * chunk.tokenLength / (averageLength || 1)));
      }
      return { ...chunk, order, bm25Score, denseScore: chunk.vector.reduce((sum, value, i) => sum + value * vectors[0][i], 0) };
    });
    const denseRank = new Map([...scored].sort((a, b) => b.denseScore - a.denseScore || a.order - b.order).map((chunk, index) => [chunk.order, index + 1]));
    const bm25Rank = new Map(scored.filter((chunk) => chunk.bm25Score > 0).sort((a, b) => b.bm25Score - a.bm25Score || a.order - b.order).map((chunk, index) => [chunk.order, index + 1]));
    const ranked = scored.map((chunk) => ({ ...chunk, score: 1 / (RRF_K + denseRank.get(chunk.order)) + (bm25Rank.has(chunk.order) ? 1 / (RRF_K + bm25Rank.get(chunk.order)) : 0) }));
    const hits = chunksByDocument.map(({ document }) => ranked.filter((chunk) => chunk.relativePath === document.relative_path)
      .sort((a, b) => b.score - a.score || a.order - b.order)[0]).filter(Boolean)
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .map((best) => ({ relativePath: best.relativePath, contentSha256: best.contentSha256, start: best.start, end: best.end, line: best.line, score: best.score }));
    return { hits, status: 'ranked', model: OFFLINE_EMBEDDING_MODEL.id };
  };
  const rankAuthorizedPaths = async (input) => {
    const ranked = await rankAuthorizedPathsWithSignal(input);
    return { ...ranked, hits: ranked.hits.slice(0, MAX_SEARCH_RESULTS) };
  };
  const search = async ({ query, relativePaths, operationId }) => runOwnerOperation(operationId, async (signal) => {
    const current = await location();
    const ranked = await rankAuthorizedPathsWithSignal({ query, relativePaths, bindingId: current.bindingId }, signal);
    const hits = []; const stalePaths = []; const unavailablePaths = [];
    // Only verified originals consume a result slot. Scope and rank order still come from the requested paths.
    for (const hit of ranked.hits) {
      checkNotCancelled(signal);
      let document;
      try { document = await archiveWorkspace.readArchiveDocument(hit.relativePath, null, current.bindingId); }
      catch (error) {
        if (['ENOENT', 'ENOTDIR', 'not-indexed'].includes(error?.code) || error?.code === 'invalid-path' && error.cause?.code === 'ENOENT') {
          unavailablePaths.push(hit.relativePath);
        } else if (error?.message === 'archive-document-changed-during-read' || error?.code === 'changed-during-read') {
          stalePaths.push(hit.relativePath);
        } else throw error;
        continue;
      }
      if (document.truncated || typeof document.text !== 'string' || hit.end > document.text.length
        || digest(document.text) !== hit.contentSha256) { stalePaths.push(hit.relativePath); continue; }
      const startLine = document.text.slice(0, hit.start).split(/\r\n?|\n/).length;
      const endLine = document.text.slice(0, hit.end).replace(/[\r\n]+$/, '').split(/\r\n?|\n/).length;
      const passage = validArchiveLineRange(startLine, endLine, archiveDocumentLines(document.text).length)
        ? { id: `semantic:${hit.start}:${hit.end}`, relativePath: hit.relativePath, contentSha256: hit.contentSha256,
          bindingId: current.bindingId, startLine, endLine } : null;
      hits.push({ ...hit, line: startLine, bindingId: current.bindingId, passage, text: document.text.slice(hit.start, hit.end) });
      if (hits.length === MAX_SEARCH_RESULTS) break;
    }
    checkNotCancelled(signal); owner(); await unchanged(current);
    return { ...ranked, hits, stalePaths, unavailablePaths };
  });
  const cancelCurrentOwnerOperation = (operationId) => {
    owner(); assertOpen();
    validateOperationId(operationId);
    if (!activeOwnerOperation || activeOwnerOperation.id !== operationId || activeOwnerOperation.committed) return { cancelled: false };
    lastOwnerQuery = null;
    lastDecodedIndex = null;
    activeOwnerOperation.controller.abort();
    return { cancelled: true };
  };
  const close = () => {
    if (closePromise) return closePromise;
    serviceClosed = true;
    lastOwnerQuery = null;
    lastDecodedIndex = null;
    const current = activeOwnerOperation;
    current?.controller.abort();
    closePromise = (async () => {
      if (current) await current.completion;
      await embed.close?.();
    })();
    return closePromise;
  };
  return { status, configure, index, search, cancelCurrentOwnerOperation, rankAuthorizedPaths, close };
}
