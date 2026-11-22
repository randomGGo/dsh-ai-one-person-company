import { createHash, randomUUID } from 'node:crypto';
import { archiveDocumentLines, validArchiveLineRange } from '../shared/archive-passage.mjs';

const RECEIPT_TABLE = 'workbench_task_memory_read_receipts';
const MANIFEST_TABLE = 'workbench_task_memory_manifest';
const MAX_LISTED_DOCUMENTS = 20;
const MAX_SEARCH_DOCUMENTS = 8;
const MAX_DOCUMENT_BYTES = 12 * 1024;
const MAX_PROMPT_DOCUMENTS = 4;
const MAX_PROMPT_BYTES = 24 * 1024;

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function tuple(context) {
  return [context.employeeId, context.taskId, context.handoffId, context.sessionId, context.requestId];
}

function sameTuple(left, right) {
  return tuple(left).every((value, index) => value === tuple(right)[index]);
}

function queryTerms(value) {
  if (typeof value !== 'string') return [];
  const normalized = value.normalize('NFKC').toLocaleLowerCase().slice(0, 1000);
  const terms = new Set();
  for (const part of normalized.match(/[a-z0-9_]{2,}|[\u3400-\u9fff]+/gu) ?? []) {
    if (/^[\u3400-\u9fff]+$/u.test(part)) {
      if (part.length === 1) terms.add(part);
      for (let index = 0; index < part.length - 1; index += 1) terms.add(part.slice(index, index + 2));
    } else terms.add(part);
    if (terms.size >= 24) break;
  }
  return [...terms].slice(0, 24);
}

function relevance(text, terms) {
  const value = text.normalize('NFKC').toLocaleLowerCase();
  let score = 0;
  for (const term of terms) {
    if (value.includes(term)) score += 1;
  }
  return score;
}

function boundedText(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false, bytes: bytes.length };
  let excerpt = bytes.subarray(0, maxBytes).toString('utf8');
  if (excerpt.endsWith('\uFFFD')) excerpt = excerpt.slice(0, -1);
  return { text: excerpt, truncated: true, bytes: Buffer.byteLength(excerpt, 'utf8') };
}

export function createTaskMemoryService({ store, taskScopedAccess, previewTaskScopedAccess = null, agentRegistry, resolveTrustedContext,
  authorizeArchiveExcerptRead, authorizeOwnerPreview = null, archiveWorkspace = null, isOwnerInspection = () => false,
  rankSemanticDocuments = null, now = Date.now }) {
  if (!store?.db || typeof taskScopedAccess?.issue !== 'function' || typeof taskScopedAccess?.read !== 'function'
    || typeof taskScopedAccess?.listArchiveDocuments !== 'function' || typeof taskScopedAccess?.issueForPrePrompt !== 'function'
    || typeof previewTaskScopedAccess?.previewArchiveDocuments !== 'function' || typeof authorizeOwnerPreview !== 'function'
    || typeof agentRegistry?.get !== 'function' || typeof resolveTrustedContext !== 'function'
    || typeof authorizeArchiveExcerptRead !== 'function') throw new Error('task-memory-dependencies-invalid');

  store.db.exec(`CREATE TABLE IF NOT EXISTS ${RECEIPT_TABLE} (
    receipt_id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    handoff_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    authorization_ref TEXT NOT NULL,
    model_route_digest TEXT NOT NULL,
    grant_expires_at INTEGER NOT NULL,
    archive_binding_id TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    read_content_sha256 TEXT NOT NULL,
    candidate_excerpt_sha256 TEXT NOT NULL,
    candidate_excerpt_byte_count INTEGER NOT NULL,
    excerpt_sha256 TEXT NOT NULL,
    source_version TEXT NOT NULL,
    byte_count INTEGER NOT NULL,
    excerpt_byte_count INTEGER NOT NULL,
    source_truncated INTEGER NOT NULL CHECK (source_truncated IN (0,1)),
    read_scope TEXT NOT NULL CHECK (read_scope IN ('full-document-content','returned-document-content')),
    read_kind TEXT NOT NULL CHECK (read_kind IN ('tool', 'prompt_candidate', 'prompt_selected')),
    created_at TEXT NOT NULL
  );`);
  const columns = new Set(store.db.prepare(`PRAGMA table_info(${RECEIPT_TABLE})`).all().map((column) => column.name));
  if (!columns.has('excerpt_start_offset')) {
    store.db.exec(`ALTER TABLE ${RECEIPT_TABLE} ADD COLUMN excerpt_start_offset INTEGER`);
  }
  if (!columns.has('delivery_outcome')) store.db.exec(`ALTER TABLE ${RECEIPT_TABLE} ADD COLUMN delivery_outcome TEXT`);
  store.db.exec(`CREATE TABLE IF NOT EXISTS ${MANIFEST_TABLE} (
    handoff_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    archive_binding_id TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    listed_at TEXT NOT NULL,
    listing_truncated INTEGER NOT NULL CHECK (listing_truncated IN (0,1)),
    state TEXT NOT NULL CHECK (state IN ('listed_only','read','read_failed','read_unverified')),
    skip_reason TEXT NOT NULL DEFAULT 'listed-only',
    receipt_id TEXT,
    failure_code TEXT,
    PRIMARY KEY (handoff_id, session_id, request_id, relative_path)
  );`);

  const saveListedDocuments = store.db.prepare(`INSERT INTO ${MANIFEST_TABLE}
    (handoff_id,task_id,session_id,request_id,archive_binding_id,relative_path,listed_at,listing_truncated,state,skip_reason)
    VALUES (?,?,?,?,?,?,?,?, 'listed_only','listed-only') ON CONFLICT(handoff_id,session_id,request_id,relative_path) DO NOTHING`);

  function recordListedDocuments(context, listed) {
    const listedAt = new Date(now()).toISOString();
    for (const document of listed.documents ?? []) {
      if (typeof document.relativePath !== 'string' || typeof document.bindingId !== 'string') continue;
      saveListedDocuments.run(context.handoffId, context.taskId, context.sessionId, context.requestId,
        document.bindingId, document.relativePath, listedAt, listed.truncated === true ? 1 : 0);
    }
  }

  function markListedOnly(context, documents, reason) {
    const update = store.db.prepare(`UPDATE ${MANIFEST_TABLE} SET skip_reason=?
      WHERE handoff_id=? AND session_id=? AND request_id=? AND relative_path=? AND state='listed_only'`);
    for (const document of documents) update.run(reason, context.handoffId, context.sessionId, context.requestId, document.relativePath);
  }

  const setOutcome = store.db.prepare(`UPDATE ${RECEIPT_TABLE} SET delivery_outcome=? WHERE receipt_id=?`);
  const selectReceipt = store.db.prepare(`UPDATE ${RECEIPT_TABLE}
    SET excerpt_sha256=?,excerpt_byte_count=?,read_kind=?,delivery_outcome=? WHERE receipt_id=?`);

  function trustedContext(phase) {
    const context = resolveTrustedContext({ action: 'task-memory-read', phase });
    if (!context || typeof context !== 'object' || !context.agent
      || ![context.employeeId, context.taskId, context.handoffId, context.sessionId, context.requestId].every((value) => typeof value === 'string' && value)
      || context.taskId !== context.handoffId) {
      throw new Error('task-memory-context-unavailable');
    }
    if (agentRegistry.get(context.sessionId) !== context.agent || context.agent.id !== context.sessionId || context.agent.session?.id !== context.sessionId) {
      throw new Error('task-memory-agent-handle-stale');
    }
    const handoff = store.getHandoff(context.handoffId);
    const promptIntentActive = typeof handoff?.execution?.promptIntentAt === 'string' && handoff.execution.promptIntentAt.length > 0;
    const phaseLive = phase === 'prompt'
      ? handoff?.execution?.status === 'starting'
      : handoff?.execution?.status === 'running' || (handoff?.execution?.status === 'starting' && promptIntentActive);
    if (!handoff || handoff.id !== context.taskId || handoff.agentId !== context.employeeId
      || !phaseLive || handoff.execution.sessionId !== context.sessionId
      || handoff.execution.requestId !== context.requestId) throw new Error('task-memory-task-binding-changed');
    return { ...context, handoff };
  }

  async function assertReadContext(expected, phase) {
    const before = trustedContext(phase);
    if (!sameTuple(expected, before)) throw new Error('task-memory-task-binding-changed');
    const authorization = await authorizeArchiveExcerptRead({ ...before, phase });
    const authorizationRef = authorization?.authorizationRef ?? authorization?.grantId;
    if (authorization?.authorized !== true || typeof authorizationRef !== 'string' || !authorizationRef.trim() || authorizationRef.length > 256
      || typeof authorization.modelRouteDigest !== 'string' || !/^[a-f0-9]{64}$/.test(authorization.modelRouteDigest)
      || !Number.isSafeInteger(authorization.expiresAt) || now() >= authorization.expiresAt) throw new Error('task-memory-archive-excerpt-not-authorized');
    const normalizedAuthorization = { authorizationRef, modelRouteDigest: authorization.modelRouteDigest, expiresAt: authorization.expiresAt };
    if (expected.authorization && (expected.authorization.authorizationRef !== normalizedAuthorization.authorizationRef
      || expected.authorization.modelRouteDigest !== normalizedAuthorization.modelRouteDigest
      || expected.authorization.expiresAt !== normalizedAuthorization.expiresAt)) throw new Error('task-memory-authorization-changed');
    const after = trustedContext(phase);
    if (!sameTuple(before, after)) throw new Error('task-memory-task-binding-changed');
    return { ...after, authorization: normalizedAuthorization };
  }

  async function withScopedToken(phase, operation) {
    const context = await assertReadContext(trustedContext(phase), phase);
    const promptIntentTool = phase === 'tool' && context.handoff.execution.status === 'starting';
    const token = phase === 'prompt' || promptIntentTool
      ? await taskScopedAccess.issueForPrePrompt({ handoffId: context.handoffId, sessionId: context.sessionId, requestId: context.requestId,
        purpose: promptIntentTool ? 'model-tool' : 'prompt-loader' })
      : await taskScopedAccess.issue(context.handoffId);
    try {
      await assertReadContext(context, phase);
      return await operation(context, token);
    } finally {
      taskScopedAccess.revoke?.(token);
    }
  }

  async function listAllowedDocuments({ phase = 'tool', limit = MAX_LISTED_DOCUMENTS } = {}) {
    if (!['tool', 'prompt'].includes(phase) || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LISTED_DOCUMENTS) throw new Error('task-memory-list-invalid');
    return withScopedToken(phase, async (_context, token) => {
      const listed = await taskScopedAccess.listArchiveDocuments(token, { limit });
      const context = await assertReadContext(_context, phase);
      recordListedDocuments(context, listed);
      return listed;
    });
  }

  async function readDocument({ relativePath, phase = 'tool', excerptStartOffset = 0, searchCandidate = false } = {}) {
    if (!Number.isSafeInteger(excerptStartOffset) || excerptStartOffset < 0) throw new Error('task-memory-excerpt-offset-invalid');
    if (typeof relativePath !== 'string' || !['tool', 'prompt'].includes(phase)) throw new Error('task-memory-read-invalid');
    return withScopedToken(phase, async (context, token) => {
      const allowed = await taskScopedAccess.listArchiveDocuments(token, { limit: MAX_LISTED_DOCUMENTS });
      const listedContext = await assertReadContext(context, phase);
      recordListedDocuments(listedContext, allowed);
      const source = allowed.documents.find((entry) => entry.relativePath === relativePath);
      if (!source) throw new Error('task-memory-source-not-linked-or-granted');
      let result;
      try {
        result = await taskScopedAccess.read(token, { operation: 'archive', relativePath });
      } catch (error) {
        store.db.prepare(`UPDATE ${MANIFEST_TABLE} SET state='read_failed',failure_code='archive-read-failed'
          WHERE handoff_id=? AND session_id=? AND request_id=? AND relative_path=?`)
          .run(context.handoffId, context.sessionId, context.requestId, relativePath);
        throw error;
      }
      const markReadUnverified = () => store.db.prepare(`UPDATE ${MANIFEST_TABLE}
        SET state='read_unverified',failure_code='read-receipt-verification-failed'
        WHERE handoff_id=? AND session_id=? AND request_id=? AND relative_path=?`)
        .run(context.handoffId, context.sessionId, context.requestId, relativePath);
      let current;
      let confirmed;
      let finalContext;
      try {
        current = await assertReadContext(context, phase);
        confirmed = await taskScopedAccess.listArchiveDocuments(token, { limit: MAX_LISTED_DOCUMENTS });
        finalContext = await assertReadContext(current, phase);
      } catch (error) {
        markReadUnverified();
        throw error;
      }
      const after = confirmed.documents.find((entry) => entry.relativePath === relativePath);
      if (!after || after.bindingId !== source.bindingId) { markReadUnverified(); throw new Error('task-memory-source-binding-changed'); }
      if (result.document.relativePath !== relativePath || typeof result.document.text !== 'string') { markReadUnverified(); throw new Error('task-memory-source-read-incomplete'); }
      const digest = sha256(result.document.text);
      const byteCount = Buffer.byteLength(result.document.text, 'utf8');
      excerptStartOffset = Math.min(excerptStartOffset, result.document.text.length);
      const excerpt = boundedText(result.document.text.slice(excerptStartOffset), MAX_DOCUMENT_BYTES);
      const excerptDigest = sha256(excerpt.text);
      const sourceTruncated = result.document.truncated === true;
      const deliveryOutcome = searchCandidate || phase === 'prompt' ? 'search-candidate' : 'tool-direct';
      const receiptId = randomUUID();
      const createdAt = new Date(now()).toISOString();
      store.db.prepare(`INSERT INTO ${RECEIPT_TABLE}
        (receipt_id,employee_id,task_id,handoff_id,session_id,request_id,authorization_ref,model_route_digest,grant_expires_at,
         archive_binding_id,relative_path,read_content_sha256,candidate_excerpt_sha256,candidate_excerpt_byte_count,excerpt_sha256,source_version,byte_count,excerpt_byte_count,source_truncated,read_scope,read_kind,delivery_outcome,excerpt_start_offset,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(receiptId, finalContext.employeeId, finalContext.taskId, finalContext.handoffId,
        finalContext.sessionId, finalContext.requestId, finalContext.authorization.authorizationRef, finalContext.authorization.modelRouteDigest, finalContext.authorization.expiresAt,
        source.bindingId, relativePath, digest, excerptDigest, excerpt.bytes, excerptDigest, `read-content-sha256:${digest}`, byteCount, excerpt.bytes, sourceTruncated ? 1 : 0,
        sourceTruncated ? 'returned-document-content' : 'full-document-content', phase === 'prompt' ? 'prompt_candidate' : 'tool',
        deliveryOutcome, excerptStartOffset || null, createdAt);
      const receipt = { receiptId, employeeId: finalContext.employeeId, taskId: finalContext.taskId, handoffId: finalContext.handoffId,
        sessionId: finalContext.sessionId, requestId: finalContext.requestId, authorizationRef: finalContext.authorization.authorizationRef,
        modelRouteDigest: finalContext.authorization.modelRouteDigest, grantExpiresAt: finalContext.authorization.expiresAt,
        archiveBindingId: source.bindingId, relativePath, readContentSha256: digest, excerptSha256: excerptDigest,
        sourceVersion: `read-content-sha256:${digest}`, sourceTruncated, readScope: sourceTruncated ? 'returned-document-content' : 'full-document-content',
        candidateExcerptSha256: excerptDigest, candidateExcerptByteCount: excerpt.bytes,
        byteCount, excerptByteCount: excerpt.bytes, readKind: phase === 'prompt' ? 'prompt_candidate' : 'tool', createdAt,
        ...(excerptStartOffset ? { excerptStartOffset } : {}) };
      store.db.prepare(`UPDATE ${MANIFEST_TABLE} SET state='read',receipt_id=?,failure_code=NULL
        WHERE handoff_id=? AND session_id=? AND request_id=? AND relative_path=?`)
        .run(receiptId, finalContext.handoffId, finalContext.sessionId, finalContext.requestId, relativePath);
      return { relativePath, text: excerpt.text, truncated: sourceTruncated || excerpt.truncated || excerptStartOffset > 0, returnedBytes: excerpt.bytes,
        ...(excerptStartOffset ? { excerptStartOffset } : {}), receipt };
    });
  }

  async function searchDocuments(phase, keywords) {
    const context = await assertReadContext(trustedContext(phase), phase);
    const terms = queryTerms(typeof keywords === 'string' ? keywords : `${context.handoff.goal} ${context.handoff.snapshot?.card?.title ?? ''} ${context.handoff.snapshot?.card?.description ?? ''}`);
    if (terms.length === 0) return { status: 'no-search-terms', documents: [], sourceReceipts: [], totalBytes: 0 };
    const listed = await listAllowedDocuments({ phase, limit: MAX_LISTED_DOCUMENTS });
    await assertReadContext(context, phase);
    const docs = listed.documents;
    docs.sort((a, b) => relevance(b.relativePath, terms) - relevance(a.relativePath, terms) || a.relativePath.localeCompare(b.relativePath));
    const searchTruncated = listed.truncated || docs.length > MAX_SEARCH_DOCUMENTS;
    markListedOnly(context, docs.slice(MAX_SEARCH_DOCUMENTS), 'search-scan-limit');
    const scanned = [];
    for (const doc of docs.slice(0, MAX_SEARCH_DOCUMENTS)) {
      const read = await readDocument({ relativePath: doc.relativePath, phase, searchCandidate: true });
      await assertReadContext(context, phase);
      const score = relevance(`${doc.relativePath}\n${read.text}`, terms);
      if (score > 0) scanned.push({ ...read, score });
      else setOutcome.run('search-no-match', read.receipt.receiptId);
    }
    scanned.sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath));
    const selected = [];
    let totalBytes = 0;
    for (const doc of scanned) {
      if (selected.length >= MAX_PROMPT_DOCUMENTS) break;
      const available = MAX_PROMPT_BYTES - totalBytes;
      if (available <= 0) break;
      const clipped = boundedText(doc.text, Math.min(MAX_DOCUMENT_BYTES, available));
      if (clipped.bytes === 0) continue;
      const readKind = phase === 'prompt' ? 'prompt_selected' : 'tool';
      const receipt = { ...doc.receipt, excerptSha256: sha256(clipped.text), excerptByteCount: clipped.bytes, readKind };
      selected.push({ relativePath: doc.relativePath, text: clipped.text, truncated: doc.truncated || clipped.truncated,
        score: doc.score, receipt });
      totalBytes += clipped.bytes;
    }
    await assertReadContext(context, phase);
    const selectedIds = new Set(selected.map((item) => item.receipt.receiptId));
    for (const doc of scanned) {
      if (!selectedIds.has(doc.receipt.receiptId)) setOutcome.run('search-limit', doc.receipt.receiptId);
    }
    for (const { receipt } of selected) selectReceipt.run(receipt.excerptSha256, receipt.excerptByteCount, receipt.readKind,
      phase === 'prompt' ? 'prompt-selected' : 'search-selected', receipt.receiptId);
    // prompt_selected means selected for prompt construction; it does not prove prompt delivery or model acceptance.
    return { status: selected.length ? 'ready' : 'no-matching-documents', documents: selected, truncated: searchTruncated,
      sourceReceipts: selected.map((item) => item.receipt), totalBytes };
  }

  async function loadForPrompt({ keywords } = {}) { return searchDocuments('prompt', keywords); }

  function getOwnerManifest(handoffId) {
    if (typeof handoffId !== 'string' || !handoffId) throw new Error('task-memory-manifest-task-invalid');
    const handoff = store.getHandoff(handoffId);
    const currentSessionId = handoff?.execution?.sessionId ?? null;
    const currentRequestId = handoff?.execution?.requestId ?? null;
    const currentRequestActive = typeof currentSessionId === 'string' && Boolean(currentSessionId)
      && typeof currentRequestId === 'string' && Boolean(currentRequestId);
    const rows = store.db.prepare(`SELECT m.task_id AS taskId,m.session_id AS sessionId,m.request_id AS requestId,
      m.archive_binding_id AS archiveBindingId,m.relative_path AS relativePath,m.listed_at AS listedAt,
      m.listing_truncated AS listingTruncated,m.state,m.skip_reason AS skipReason,m.receipt_id AS manifestReceiptId,
      m.failure_code AS failureCode,r.receipt_id AS receiptId,r.read_content_sha256 AS readContentSha256,r.excerpt_sha256 AS excerptSha256,
      r.source_version AS sourceVersion,r.byte_count AS byteCount,r.excerpt_byte_count AS excerptByteCount,
      r.source_truncated AS sourceTruncated,r.read_scope AS readScope,r.read_kind AS readKind,r.created_at AS readAt,
      r.excerpt_start_offset AS excerptStartOffset,r.delivery_outcome AS deliveryOutcome
      FROM ${MANIFEST_TABLE} m LEFT JOIN ${RECEIPT_TABLE} r ON r.receipt_id=m.receipt_id
      WHERE m.handoff_id=? ORDER BY CASE WHEN m.session_id=? AND m.request_id=? THEN 0 ELSE 1 END,
        m.listed_at DESC,m.relative_path LIMIT 201`).all(handoffId, currentSessionId, currentRequestId);
    const receipts = store.db.prepare(`SELECT receipt_id AS receiptId,task_id AS taskId,session_id AS sessionId,request_id AS requestId,
      archive_binding_id AS archiveBindingId,relative_path AS relativePath,created_at AS readAt,
      read_content_sha256 AS readContentSha256,excerpt_sha256 AS excerptSha256,source_version AS sourceVersion,
      byte_count AS byteCount,excerpt_byte_count AS excerptByteCount,source_truncated AS sourceTruncated,
      read_scope AS readScope,read_kind AS readKind,excerpt_start_offset AS excerptStartOffset,delivery_outcome AS deliveryOutcome FROM ${RECEIPT_TABLE}
      WHERE handoff_id=? ORDER BY CASE WHEN session_id=? AND request_id=? THEN 0 ELSE 1 END, created_at DESC,
        CASE read_kind WHEN 'prompt_selected' THEN 0 WHEN 'tool' THEN 1 WHEN 'prompt_candidate' THEN 2 ELSE 3 END,
        receipt_id DESC LIMIT 201`).all(handoffId, currentSessionId, currentRequestId);
    const byRequestAndPath = new Map(rows.map((row) => [`${row.sessionId}\n${row.requestId}\n${row.relativePath}`, row]));
    const receiptsBySource = new Map();
    for (const receipt of receipts) {
      const key = `${receipt.sessionId}\n${receipt.requestId}\n${receipt.relativePath}`;
      if (!receiptsBySource.has(key)) receiptsBySource.set(key, []);
      receiptsBySource.get(key).push(receipt);
      const candidate = byRequestAndPath.get(key);
      if (candidate) {
        const priority = (readKind) => ({ prompt_selected: 0, tool: 1, prompt_candidate: 2 }[readKind] ?? 3);
        const isNewer = !candidate.readAt || receipt.readAt > candidate.readAt
          || receipt.readAt === candidate.readAt && (candidate.manifestReceiptId
            ? receipt.receiptId === candidate.manifestReceiptId
            : priority(receipt.readKind) < priority(candidate.readKind));
        // Prefer the newest verified receipt, using read-kind priority only for
        // equal timestamps. This also repairs a stale manifest pointer after an
        // interrupted write without changing the immutable receipt rows.
        if (isNewer) Object.assign(candidate, receipt, {
          state: candidate.state === 'listed_only' ? 'read' : candidate.state,
          failureCode: candidate.failureCode ?? null,
        });
      } else byRequestAndPath.set(key, { ...receipt, listedAt: receipt.readAt, listingTruncated: 0, state: 'read', failureCode: null });
    }
    const allRows = [...byRequestAndPath.values()].sort((a, b) => b.listedAt.localeCompare(a.listedAt) || a.relativePath.localeCompare(b.relativePath));
    const truncated = rows.length > 200 || receipts.length > 200 || allRows.length > 200;
    const currentRows = currentRequestActive
      ? allRows.filter((row) => row.sessionId === currentSessionId && row.requestId === currentRequestId)
      : [];
    const historyRows = currentRequestActive
      ? allRows.filter((row) => row.sessionId !== currentSessionId || row.requestId !== currentRequestId)
      : allRows;
    const toDocument = (row) => {
      const document = { ...row };
      delete document.manifestReceiptId;
      const earlierReads = (receiptsBySource.get(`${row.sessionId}\n${row.requestId}\n${row.relativePath}`) ?? [])
        .filter((receipt) => receipt.receiptId !== row.receiptId);
      const unreadReasons = {
        'search-scan-limit': '超出本轮搜索扫描上限；正文未读取。',
        'semantic-not-selected': '语义排序未选中此来源；正文未读取。',
        'semantic-not-indexed': '此轮范围内未找到可用索引；正文未读取。',
        'semantic-outdated-index': '此轮的索引版本已过期；正文未读取。',
        'semantic-model-not-configured': '本机语义检索未配置；正文未读取。',
      };
      const readReasons = {
        'tool-direct': '按请求读取，工具结果已构建。',
        'search-candidate': 'Host 已读取以核对候选，结果是否入选无证据。',
        'search-no-match': 'Host 已读取用于关键词匹配，未命中。',
        'search-limit': '已读取，受本轮结果数量或字节上限限制，未纳入。',
        'search-selected': '已读取并纳入工具搜索结果。',
        'semantic-stale': '原文与索引版本不一致，片段未纳入本轮结果。',
        'semantic-source-incomplete': '原文读取已截断，无法核对整份原文与索引版本，片段未纳入。',
      };
      return { ...document,
        earlierReads,
        sourceTruncated: row.sourceTruncated === null ? null : Boolean(row.sourceTruncated),
        listingTruncated: Boolean(row.listingTruncated),
        reason: row.state === 'listed_only' ? unreadReasons[row.skipReason] ?? '仅列入授权候选列表；没有发起正文读取。'
          : row.state === 'read_failed' ? '最新一次正文读取失败；本次没有回执。若下方有哈希，它只代表此前成功回执。'
            : row.state === 'read_unverified' ? '正文可能已读取，但最新权限复核或回执生成失败；若下方有哈希，它只代表此前成功回执。'
              : row.readKind === 'prompt_selected' ? '正文已读取并纳入提示词构建；不代表模型已收到或接受。'
                : row.readKind === 'prompt_candidate' ? readReasons[row.deliveryOutcome] ?? '正文已读取用于候选匹配，未纳入提示词。'
                  : readReasons[row.deliveryOutcome] ?? '已记录正文读取，旧回执未区分直接读取、搜索筛选及结果返回。',
      };
    };
    const history = new Map();
    const currentDocuments = currentRows.slice(0, 200).map(toDocument);
    for (const row of historyRows.slice(0, Math.max(0, 200 - currentDocuments.length))) {
      const key = `${row.sessionId}\n${row.requestId}`;
      if (!history.has(key)) history.set(key, { sessionId: row.sessionId, requestId: row.requestId, documents: [] });
      history.get(key).documents.push(toDocument(row));
    }
    const current = { sessionId: currentSessionId, requestId: currentRequestId,
      documents: currentDocuments };
    const historyGroups = [...history.values()];
    const hasRecords = current.documents.length > 0 || historyGroups.some((group) => group.documents.length > 0);
    return { handoffId, status: hasRecords ? 'available' : 'no-records', current, history: historyGroups, truncated };
  }

  async function inspectOwnerSource({ handoffId, receiptId }) {
    if (!isOwnerInspection()) throw new Error('task-memory-source-owner-required');
    if (typeof receiptId !== 'string' || !receiptId || receiptId.length > 80) throw new Error('task-memory-source-receipt-invalid');
    const receipt = store.db.prepare(`SELECT receipt_id AS id,relative_path AS relativePath,archive_binding_id AS bindingId,
      read_content_sha256 AS contentSha256,excerpt_sha256 AS excerptSha256,excerpt_byte_count AS excerptBytes,
      byte_count AS sourceBytes,source_truncated AS sourceTruncated,excerpt_start_offset AS startOffset
      FROM ${RECEIPT_TABLE} WHERE handoff_id=? AND receipt_id=?`).get(handoffId, receiptId);
    if (!receipt || store.getHandoff(handoffId)?.id !== handoffId) throw new Error('task-memory-source-receipt-not-found');
    if (!archiveWorkspace) throw new Error('task-memory-source-archive-unavailable');
    let document;
    try {
      const location = await archiveWorkspace.getArchiveLocation();
      if (!location?.identityValid || location.bindingId !== receipt.bindingId) return { status: 'binding-changed' };
      document = await archiveWorkspace.readArchiveDocument(receipt.relativePath, null, receipt.bindingId);
    } catch (error) {
      if (['archive-binding-changed-before-read', 'archive-binding-changed-during-read', 'archive-root-identity-changed'].includes(error?.message)) {
        return { status: 'binding-changed' };
      }
      return { status: 'source-unavailable' };
    }
    if (!isOwnerInspection()) throw new Error('task-memory-source-owner-required');
    if (document.relativePath !== receipt.relativePath || typeof document.text !== 'string') return { status: 'source-unavailable' };
    const source = { relativePath: receipt.relativePath, bindingId: receipt.bindingId };
    if ((receipt.sourceTruncated && Buffer.byteLength(document.text, 'utf8') < receipt.sourceBytes)
      || (!receipt.sourceTruncated && document.truncated)) return { status: 'source-incomplete', source };
    let text = document.text;
    if (receipt.sourceTruncated) {
      text = Buffer.from(text, 'utf8').subarray(0, receipt.sourceBytes).toString('utf8');
    }
    if (sha256(text) !== receipt.contentSha256) return { status: 'source-changed', source };
    const offset = receipt.startOffset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || !Number.isSafeInteger(receipt.excerptBytes)
      || receipt.excerptBytes < 0 || receipt.excerptBytes > MAX_DOCUMENT_BYTES) return { status: 'excerpt-unverified', source };
    const excerpt = Buffer.from(text.slice(offset), 'utf8').subarray(0, receipt.excerptBytes).toString('utf8');
    if (Buffer.byteLength(excerpt, 'utf8') !== receipt.excerptBytes || sha256(excerpt) !== receipt.excerptSha256) {
      return { status: 'excerpt-unverified', source };
    }
    const startLine = text.slice(0, offset).split(/\r\n?|\n/).length;
    const endLine = text.slice(0, offset + excerpt.length).replace(/[\r\n]+$/, '').split(/\r\n?|\n/).length;
    const passage = !receipt.sourceTruncated && excerpt && validArchiveLineRange(startLine, endLine, archiveDocumentLines(text).length)
      ? { ...source, id: receipt.id, contentSha256: receipt.contentSha256, startLine, endLine } : null;
    return { status: receipt.sourceTruncated ? 'partial-match' : 'matched', source, excerpt, passage };
  }

  function getProposalBaselineReceipt({ handoffId, sessionId, requestId, employeeId, relativePath, bindingId, receiptId }) {
    if (![handoffId, sessionId, requestId, employeeId, relativePath, bindingId, receiptId].every((value) => typeof value === 'string' && value)) return null;
    return store.db.prepare(`SELECT read_content_sha256 AS contentDigest FROM ${RECEIPT_TABLE}
      WHERE receipt_id=? AND handoff_id=? AND task_id=? AND session_id=? AND request_id=? AND employee_id=?
      AND archive_binding_id=? AND relative_path=? AND source_truncated=0 AND read_scope='full-document-content'
      AND read_kind='tool' AND delivery_outcome='tool-direct'`)
      .get(receiptId, handoffId, handoffId, sessionId, requestId, employeeId, bindingId, relativePath) ?? null;
  }

  async function previewAllowedDocuments(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['handoffId', 'archiveBindingId', 'forContinuation'].includes(key))
      || typeof input.handoffId !== 'string' || !input.handoffId
      || typeof input.archiveBindingId !== 'string' || !input.archiveBindingId
      || input.forContinuation !== undefined && typeof input.forContinuation !== 'boolean') throw new Error('task-memory-preview-invalid');
    const authorization = { handoffId: input.handoffId, archiveBindingId: input.archiveBindingId,
      forContinuation: input.forContinuation === true };
    if (authorizeOwnerPreview(authorization) !== true) throw new Error('task-memory-owner-preview-not-authorized');
    const listed = await previewTaskScopedAccess.previewArchiveDocuments(authorization);
    if (authorizeOwnerPreview(authorization) !== true) throw new Error('task-memory-owner-preview-not-authorized');
    return listed;
  }

  async function loadForToolSearch({ query, mode = 'keyword' } = {}) {
    if (typeof query !== 'string' || !query.trim() || query.length > 200) throw new Error('task-memory-search-invalid');
    if (!['keyword', 'semantic'].includes(mode)) throw new Error('task-memory-search-mode-invalid');
    if (mode === 'semantic') {
      if (typeof rankSemanticDocuments !== 'function') throw new Error('task-memory-semantic-unavailable');
      const context = await assertReadContext(trustedContext('tool'), 'tool');
      const listed = await listAllowedDocuments({ phase: 'tool', limit: 16 });
      await assertReadContext(context, 'tool');
      if (!listed.documents.length) return { status: 'no-authorized-documents', documents: [], sourceReceipts: [], totalBytes: 0 };
      const bindingId = listed.documents[0].bindingId;
      const relativePaths = listed.documents.filter((item) => item.bindingId === bindingId).map((item) => item.relativePath);
      let ranked;
      try { ranked = await rankSemanticDocuments({ query, bindingId, relativePaths }); }
      catch (error) {
        await assertReadContext(context, 'tool');
        if (error?.message === 'semantic-model-not-configured') markListedOnly(context, listed.documents, 'semantic-model-not-configured');
        throw error;
      }
      await assertReadContext(context, 'tool');
      const hits = ranked.hits.slice(0, MAX_PROMPT_DOCUMENTS);
      if (hits.some((hit) => !relativePaths.includes(hit.relativePath))) throw new Error('task-memory-semantic-scope-invalid');
      const listedReason = ranked.status === 'not-indexed' ? 'semantic-not-indexed'
        : ranked.status === 'outdated-index' ? 'semantic-outdated-index' : 'semantic-not-selected';
      const hitPaths = new Set(hits.map((hit) => hit.relativePath));
      markListedOnly(context, listed.documents.filter((item) => !hitPaths.has(item.relativePath)), listedReason);
      const documents = []; const stalePaths = []; let totalBytes = 0;
      for (const [index, hit] of hits.entries()) {
        const read = await readDocument({ relativePath: hit.relativePath, phase: 'tool', excerptStartOffset: hit.start, searchCandidate: true });
        await assertReadContext(context, 'tool');
        if (read.receipt.sourceTruncated || read.receipt.readContentSha256 !== hit.contentSha256) {
          setOutcome.run(read.receipt.sourceTruncated ? 'semantic-source-incomplete' : 'semantic-stale', read.receipt.receiptId);
          stalePaths.push(hit.relativePath);
          continue;
        }
        if (totalBytes + read.returnedBytes > MAX_PROMPT_BYTES) {
          setOutcome.run('search-limit', read.receipt.receiptId);
          markListedOnly(context, hits.slice(index + 1), 'search-scan-limit');
          break;
        }
        documents.push({ ...read, score: hit.score, line: hit.line }); totalBytes += read.returnedBytes;
      }
      for (const { receipt } of documents) setOutcome.run('search-selected', receipt.receiptId);
      return { status: documents.length ? 'ready' : ranked.status, mode, documents, stalePaths, totalBytes,
        sourceReceipts: documents.map((item) => item.receipt), truncated: listed.truncated === true };
    }
    return searchDocuments('tool', query);
  }

  return Object.freeze({ listAllowedDocuments, readDocument, loadForPrompt, loadForToolSearch, previewAllowedDocuments,
    getOwnerManifest, inspectOwnerSource, getProposalBaselineReceipt });
}
