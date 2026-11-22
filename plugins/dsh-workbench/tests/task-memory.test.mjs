import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { createTaskScopedAccess } from '../src/host/task-scoped-access.mjs';
import { createTaskMemoryService } from '../src/host/task-memory.mjs';
import { createTaskMemoryTools } from '../src/host/task-memory-tools.mjs';
import { createAgentDiscoveryProposals } from '../src/host/agent-discovery-proposals.mjs';

const databases = [];
const directories = [];
const AGENT_ID = 'employee-synthetic';
const CARD_ID = 'card-synthetic';
const TASK_ID = 'handoff-synthetic';
const SESSION_ID = 'session-synthetic';
const REQUEST_ID = 'request-synthetic';
const BINDING_ID = 'archive-binding-synthetic';
const LINKED_PATH = '02-项目档案/合成项目/运行规则.md';
const OTHER_PATH = '02-项目档案/合成项目/其他说明.md';
const THIRD_PATH = '02-项目档案/合成项目/第三说明.md';
const UNGRANTED_PATH = '02-项目档案/其他项目/运行规则.md';
const RESTRICTED_PATH = '99-杂项归档/secret.md';
const METADATA_ONLY_PATH = '04-推广/仅元数据.md';

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture({ executionStatus = 'running', granted = true, authorized = true, ownerPreviewAuthorized = true,
  ownerInspection = true, onRead = null, rankSemanticDocuments = null } = {}) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`CREATE TABLE workbench_cards(id TEXT PRIMARY KEY,title TEXT,project_name TEXT,responsible_agent_id TEXT,description TEXT,deleted_at TEXT);
    CREATE TABLE agents(id TEXT PRIMARY KEY,name TEXT,description TEXT,project_name TEXT,status TEXT,role_label TEXT);
    CREATE TABLE workbench_handoffs(id TEXT PRIMARY KEY,goal TEXT,card_id TEXT,agent_id TEXT,snapshot_json TEXT,status TEXT,execution_status TEXT,execution_session_id TEXT,execution_request_id TEXT,execution_prompt_intent_at TEXT,execution_started_at TEXT,execution_completed_at TEXT,execution_result_json TEXT);
    CREATE TABLE workbench_execution_queue(handoff_id TEXT,state TEXT);
    CREATE TABLE workbench_metrics(id TEXT PRIMARY KEY,card_id TEXT,name TEXT,value REAL,unit TEXT,period TEXT,source TEXT,source_label TEXT,updated_at TEXT);
    CREATE TABLE workbench_metric_history(history_id INTEGER PRIMARY KEY,card_id TEXT,metric_id TEXT,name TEXT,value REAL,unit TEXT,period TEXT,updated_at TEXT,captured_at TEXT);
    CREATE TABLE workbench_agent_profiles(agent_id TEXT PRIMARY KEY,config_json TEXT);
    CREATE TABLE archive_workspace_card_links(card_id TEXT,rel_path TEXT,PRIMARY KEY(card_id,rel_path));`);
  const snapshot = { version: 1, goal: '按项目规范完成合成任务', card: { id: CARD_ID, title: '合成项目', projectName: '合成项目', responsibleAgentId: AGENT_ID, description: '合成说明', metrics: [] }, agent: { id: AGENT_ID, name: '合成员工', description: '合成职责', projectName: '合成项目' } };
  db.prepare('INSERT INTO agents VALUES(?,?,?,?,?,?)').run(AGENT_ID, '合成员工', '合成职责', '合成项目', 'enabled', '普通员工');
  db.prepare('INSERT INTO workbench_cards VALUES(?,?,?,?,?,NULL)').run(CARD_ID, '合成项目', '合成项目', AGENT_ID, '合成说明');
  db.prepare('INSERT INTO workbench_handoffs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(TASK_ID, snapshot.goal, CARD_ID, AGENT_ID, JSON.stringify(snapshot), 'pending_execution_adapter', executionStatus, SESSION_ID, REQUEST_ID, null, '2026-11-11T00:00:00.000Z', null, null);
  db.prepare('INSERT INTO workbench_agent_profiles VALUES(?,?)').run(AGENT_ID, JSON.stringify({ archiveGrants: granted ? [{ path: '02-项目档案/合成项目', archiveBindingId: BINDING_ID, operations: ['read'] }] : [] }));
  db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, LINKED_PATH);
  db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, OTHER_PATH);
  db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, UNGRANTED_PATH);
  db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, RESTRICTED_PATH);
  db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, METADATA_ONLY_PATH);
  db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run('other-card', '02-项目档案/合成项目/foreign.md');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-memory-'));
  directories.push(root);
  for (const [relativePath, text] of [[LINKED_PATH, '# 合成规则\n必须先验证数据。项目进展：列出下一步。'], [OTHER_PATH, '# 合成补充\n这一段介绍其他背景。'], [UNGRANTED_PATH, '# 其他项目\n不能跨项目读取。'], [RESTRICTED_PATH, '假凭据内容\n不应读取。'], [METADATA_ONLY_PATH, '仅元数据，不应读取。']]) {
    const absolute = path.join(root, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text, 'utf8');
  }
  const location = { identityValid: true, bindingId: BINDING_ID };
  const archiveWorkspace = {
    getArchiveLocation: vi.fn(async () => ({ ...location })),
    readArchiveDocument: vi.fn(async (relativePath, _reader, expectedBinding) => {
      if (expectedBinding !== location.bindingId) throw new Error('archive-binding-changed');
      const text = fs.readFileSync(path.join(root, ...relativePath.split('/')), 'utf8');
      const readState = await onRead?.({ relativePath, text, location });
      return { relativePath, text, truncated: readState?.truncated === true };
    }),
    location,
  };
  const handoff = () => {
    const row = db.prepare('SELECT * FROM workbench_handoffs WHERE id=?').get(TASK_ID);
    return { id: row.id, goal: row.goal, cardId: row.card_id, agentId: row.agent_id, snapshot: JSON.parse(row.snapshot_json),
      execution: { status: row.execution_status, sessionId: row.execution_session_id, requestId: row.execution_request_id, promptIntentAt: row.execution_prompt_intent_at } };
  };
  const store = { db, getHandoff: () => handoff(), isWorkbenchSession: (id) => id === SESSION_ID };
  const agent = { id: SESSION_ID, session: { id: SESSION_ID }, ctx: null };
  const agentRegistry = { get: (id) => id === SESSION_ID ? agent : null, currentInitiator: () => agent };
  let ownerAllowed = authorized;
  let routeDigest = 'a'.repeat(64);
  let grantExpiresAt = 9999999999999;
  const authorizeArchiveExcerptRead = vi.fn(() => ownerAllowed ? { authorized: true, authorizationRef: 'owner-grant-synthetic', modelRouteDigest: routeDigest, expiresAt: grantExpiresAt } : { authorized: false });
  const authorizePrePromptRead = ({ handoffId, sessionId, requestId, employeeId, purpose }) => ownerAllowed
    && handoffId === TASK_ID && sessionId === SESSION_ID && requestId === REQUEST_ID && employeeId === AGENT_ID
    && (purpose !== 'model-tool' || Boolean(handoff().execution.promptIntentAt));
  const taskScopedAccess = createTaskScopedAccess({ store, archiveWorkspace, authorizeIssue: async () => true, authorizePrePromptRead });
  const previewTaskScopedAccess = createTaskScopedAccess({ store, archiveWorkspace, authorizeIssue: async () => true, ownerPreviewOnly: true });
  const resolveTrustedContext = () => ({ agent, employeeId: AGENT_ID, taskId: TASK_ID, handoffId: TASK_ID, sessionId: SESSION_ID, requestId: REQUEST_ID });
  const authorizeOwnerPreview = vi.fn(() => ownerPreviewAuthorized);
  const service = createTaskMemoryService({ store, taskScopedAccess, previewTaskScopedAccess, agentRegistry, resolveTrustedContext,
    authorizeArchiveExcerptRead, authorizeOwnerPreview, archiveWorkspace, isOwnerInspection: () => ownerInspection, rankSemanticDocuments });
  return { db, root, store, archiveWorkspace, taskScopedAccess, service, agent, agentRegistry, resolveTrustedContext, authorizeArchiveExcerptRead,
    authorizeOwnerPreview,
    setAuthorized(value) { ownerAllowed = value; }, setRouteDigest(value) { routeDigest = value; }, setGrantExpiresAt(value) { grantExpiresAt = value; } };
}

describe('task memory read boundary', () => {
  it('ranks only already-authorized paths and keeps semantic excerpt offsets in persisted read receipts', async () => {
    let f;
    const rank = vi.fn(async ({ relativePaths, bindingId }) => {
      expect(bindingId).toBe(BINDING_ID);
      expect([...relativePaths].sort()).toEqual([LINKED_PATH, OTHER_PATH].sort());
      const text = fs.readFileSync(path.join(f.root, LINKED_PATH), 'utf8');
      return { status: 'ranked', hits: [{ relativePath: LINKED_PATH, contentSha256: createHash('sha256').update(text).digest('hex'), start: 2, line: 1, score: 0.8 }] };
    });
    f = fixture({ rankSemanticDocuments: rank });
    const result = await f.service.loadForToolSearch({ query: '先核实再推进', mode: 'semantic' });
    expect(result.documents).toHaveLength(1); expect(result.documents[0].text).toMatch(/^合成规则/);
    expect(result.documents[0].excerptStartOffset).toBe(2);
    expect(f.db.prepare('SELECT excerpt_start_offset AS offset FROM workbench_task_memory_read_receipts').get().offset).toBe(2);
    expect(result.sourceReceipts[0].readContentSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('stops semantic search after grant revocation and never reads a ranked unauthorized path', async () => {
    let f;
    f = fixture({ rankSemanticDocuments: async () => { f.setAuthorized(false); return { status: 'ranked', hits: [] }; } });
    await expect(f.service.loadForToolSearch({ query: '合成', mode: 'semantic' })).rejects.toThrow();
    expect(f.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
    const other = fixture({ rankSemanticDocuments: async () => ({ status: 'ranked', hits: [{ relativePath: UNGRANTED_PATH, start: 0 }] }) });
    await expect(other.service.loadForToolSearch({ query: '合成', mode: 'semantic' })).rejects.toThrow('semantic-scope-invalid');
    expect(other.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
  });

  it('returns no stale semantic excerpt while still recording the authoritative source read', async () => {
    const f = fixture({ rankSemanticDocuments: async () => ({ status: 'ranked', hits: [{ relativePath: LINKED_PATH, contentSha256: '0'.repeat(64), start: 9999, line: 1, score: 0.9 }] }) });
    const result = await f.service.loadForToolSearch({ query: '合成', mode: 'semantic' });
    expect(result.documents).toEqual([]); expect(result.stalePaths).toEqual([LINKED_PATH]);
    expect(f.db.prepare('SELECT count(*) AS n FROM workbench_task_memory_read_receipts').get().n).toBe(1);
    expect(f.service.getOwnerManifest(TASK_ID).current.documents).toEqual(expect.arrayContaining([
      expect.objectContaining({ relativePath: LINKED_PATH, state: 'read', deliveryOutcome: 'semantic-stale' }),
      expect.objectContaining({ relativePath: OTHER_PATH, state: 'listed_only', skipReason: 'semantic-not-selected' }),
    ]));
  });

  it('distinguishes keyword hit delivery, keyword scans without a match and sources without an index', async () => {
    const f = fixture({ rankSemanticDocuments: async () => ({ status: 'outdated-index', hits: [] }) });
    await f.service.loadForToolSearch({ query: '验证', mode: 'semantic' });
    expect(f.service.getOwnerManifest(TASK_ID).current.documents).toEqual(expect.arrayContaining([
      expect.objectContaining({ relativePath: OTHER_PATH, state: 'listed_only', skipReason: 'semantic-outdated-index' }),
      expect.objectContaining({ relativePath: LINKED_PATH, state: 'listed_only', skipReason: 'semantic-outdated-index' }),
    ]));
    const result = await f.service.loadForToolSearch({ query: '验证' });
    expect(result.documents.map((item) => item.relativePath)).toEqual([LINKED_PATH]);
    const byPath = new Map(f.service.getOwnerManifest(TASK_ID).current.documents.map((item) => [item.relativePath, item]));
    expect(byPath.get(LINKED_PATH)).toMatchObject({ deliveryOutcome: 'search-selected', receiptId: result.sourceReceipts[0].receiptId });
    expect(byPath.get(OTHER_PATH)).toMatchObject({ deliveryOutcome: 'search-no-match', state: 'read' });
  });

  it('rechecks only an Owner-selected task receipt and locates its exact source and excerpt', async () => {
    const f = fixture();
    const read = await f.service.readDocument({ relativePath: LINKED_PATH, excerptStartOffset: 7 });
    const input = { handoffId: TASK_ID, receiptId: read.receipt.receiptId };
    const baselineBinding = { ...input, sessionId: SESSION_ID, requestId: REQUEST_ID, employeeId: AGENT_ID,
      relativePath: LINKED_PATH, bindingId: BINDING_ID };
    expect(f.service.getProposalBaselineReceipt(baselineBinding)).toEqual({ contentDigest: read.receipt.readContentSha256 });
    expect(f.service.getProposalBaselineReceipt({ ...baselineBinding, requestId: 'other-request' })).toBeNull();
    await expect(f.service.inspectOwnerSource(input)).resolves.toMatchObject({ status: 'matched', excerpt: read.text,
      source: { relativePath: LINKED_PATH, bindingId: BINDING_ID }, passage: { contentSha256: read.receipt.readContentSha256, startLine: 2, endLine: 2 } });
    const calls = f.archiveWorkspace.readArchiveDocument.mock.calls.length;
    await expect(f.service.inspectOwnerSource({ ...input, handoffId: 'unrelated-task' })).rejects.toThrow('task-memory-source-receipt-not-found');
    expect(f.archiveWorkspace.readArchiveDocument).toHaveBeenCalledTimes(calls);
    fs.writeFileSync(path.join(f.root, LINKED_PATH), '# 已更新\n当前原文属于另一个版本。');
    await expect(f.service.inspectOwnerSource(input)).resolves.toEqual({ status: 'source-changed', source: { relativePath: LINKED_PATH, bindingId: BINDING_ID } });
    f.archiveWorkspace.readArchiveDocument.mockRejectedValueOnce(new Error('archive-binding-changed-during-read'));
    await expect(f.service.inspectOwnerSource(input)).resolves.toEqual({ status: 'binding-changed' });
    f.archiveWorkspace.location.bindingId = 'new-archive-binding';
    await expect(f.service.inspectOwnerSource(input)).resolves.toEqual({ status: 'binding-changed' });
    const denied = fixture({ ownerInspection: false });
    await expect(denied.service.inspectOwnerSource(input)).rejects.toThrow('task-memory-source-owner-required');
    expect(denied.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
  });

  it('uses the separate discovery scope to expose only linked, directory-granted Markdown paths and reads text through task memory', async () => {
    const f = fixture();
    f.db.exec('CREATE TABLE archive_workspace_location(id INTEGER PRIMARY KEY,binding_id TEXT NOT NULL)');
    f.db.prepare('INSERT INTO archive_workspace_location(id,binding_id) VALUES(1,?)').run(BINDING_ID);
    const liveHandoff = f.store.getHandoff();
    const archiveScopeDigest = 'f'.repeat(64);
    f.store.getCard = () => ({ id: CARD_ID, title: '合成项目', projectName: '合成项目', responsibleAgentId: AGENT_ID });
    f.store.getNativeTextAuthorization = () => ({ authorizationId: 'native-synthetic', handoffId: TASK_ID, grantHandoffId: TASK_ID,
      employeeId: AGENT_ID, snapshotDigest: createHash('sha256').update(JSON.stringify(liveHandoff.snapshot), 'utf8').digest('hex'),
      status: 'active', revokedAt: null, expiresAt: Date.now() + 60_000, allowArchiveExcerpts: true,
      archiveBindingId: BINDING_ID, archiveScopeDigest });
    f.store.getNativeTextArchiveScopeForCard = ({ cardId, agentId, archiveBindingId: requestedBindingId }) => {
      if (cardId !== CARD_ID || agentId !== AGENT_ID || requestedBindingId !== BINDING_ID) throw new Error('synthetic-archive-scope-binding-invalid');
      return { archiveScopeDigest,
      linkedPaths: f.db.prepare('SELECT rel_path FROM archive_workspace_card_links WHERE card_id=? ORDER BY rel_path').all(CARD_ID).map((row) => row.rel_path),
      readGrants: [{ archiveBindingId: BINDING_ID, path: '02-项目档案/合成项目' }] };
    };
    f.store.getEnabledAgentProfile = () => ({ managerId: null });
    f.store.transaction = (operation) => operation();
    const discovery = createAgentDiscoveryProposals({ store: f.store, readApprovedScope: () => null, isOwnerAction: () => true });
    expect(discovery.readContext(liveHandoff)).toMatchObject({ dataAccessStatus: 'pending_owner_approval', archivePathReferences: [] });
    const preview = discovery.previewContext(TASK_ID);
    expect(preview.archivePathReferences.sort()).toEqual([LINKED_PATH, OTHER_PATH].sort());
    discovery.approveContext({ handoffId: TASK_ID, expectedContextDigest: preview.contextDigest, acknowledgeScope: true, ttlMinutes: 20 });
    const context = discovery.readContext(liveHandoff);
    expect(context.archivePathReferences.sort()).toEqual([LINKED_PATH, OTHER_PATH].sort());
    expect(context.archivePathReferences).not.toContain(UNGRANTED_PATH);
    expect(context.archivePathReferences).not.toContain(RESTRICTED_PATH);
    expect(context.archivePathReferences).not.toContain(METADATA_ONLY_PATH);
    expect(context.archivePathReferences).not.toContain('02-项目档案/合成项目/foreign.md');
    const listed = await f.service.listAllowedDocuments({ phase: 'tool' });
    expect(listed.documents.map((document) => document.relativePath).sort()).toEqual([LINKED_PATH, OTHER_PATH].sort());
    const read = await f.service.readDocument({ relativePath: LINKED_PATH, phase: 'tool' });
    expect(read.text).toContain('必须先验证数据');
    const proposal = discovery.submit({ handoff: liveHandoff, kind: 'topic', publicTopic: '合成选题词', rationale: '仅用合成主题', limitations: '未搜索', adoptionAdvice: '手动复核' });
    expect(proposal).toMatchObject({ status: 'submitted_for_review', dataAccessStatus: 'approved' });
    const saved = f.db.prepare('SELECT public_topic,goal FROM workbench_agent_discovery_proposals JOIN workbench_handoffs ON workbench_handoffs.id=handoff_id WHERE proposal_id=?').get(proposal.proposalId);
    expect(saved.public_topic).toBe('合成选题词');
    expect(saved.public_topic).not.toContain('必须先验证数据');
  });

  it('exposes Owner-only pending preview metadata without reading archive text', async () => {
    const f = fixture({ executionStatus: 'pending' });
    f.db.prepare('UPDATE workbench_handoffs SET execution_session_id=NULL,execution_request_id=NULL WHERE id=?').run(TASK_ID);
    expect(await f.service.previewAllowedDocuments({ handoffId: TASK_ID, archiveBindingId: BINDING_ID }))
      .toEqual({ documents: [{ relativePath: OTHER_PATH, bindingId: BINDING_ID }, { relativePath: LINKED_PATH, bindingId: BINDING_ID }], truncated: false });
    expect(f.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
    expect(f.authorizeOwnerPreview).toHaveBeenCalledTimes(2);
    const denied = fixture({ executionStatus: 'pending', ownerPreviewAuthorized: false });
    denied.db.prepare('UPDATE workbench_handoffs SET execution_session_id=NULL,execution_request_id=NULL WHERE id=?').run(TASK_ID);
    await expect(denied.service.previewAllowedDocuments({ handoffId: TASK_ID, archiveBindingId: BINDING_ID })).rejects.toThrow('owner-preview-not-authorized');
    expect(denied.archiveWorkspace.getArchiveLocation).not.toHaveBeenCalled();
  });

  it('preserves original receipt columns and adds nullable offset and delivery evidence', () => {
    const f = fixture();
    const manifestColumns = f.db.prepare('PRAGMA table_info(workbench_task_memory_manifest)').all().map((row) => row.name);
    const receiptColumns = f.db.prepare('PRAGMA table_info(workbench_task_memory_read_receipts)').all().map((row) => row.name);
    expect(manifestColumns).toEqual(['handoff_id', 'task_id', 'session_id', 'request_id', 'archive_binding_id', 'relative_path',
      'listed_at', 'listing_truncated', 'state', 'skip_reason', 'receipt_id', 'failure_code']);
    expect(receiptColumns.slice(0, -2)).toEqual(['receipt_id', 'employee_id', 'task_id', 'handoff_id', 'session_id', 'request_id',
      'authorization_ref', 'model_route_digest', 'grant_expires_at', 'archive_binding_id', 'relative_path',
      'read_content_sha256', 'candidate_excerpt_sha256', 'candidate_excerpt_byte_count', 'excerpt_sha256', 'source_version',
      'byte_count', 'excerpt_byte_count', 'source_truncated', 'read_scope', 'read_kind', 'created_at']);
    const extras = f.db.prepare('PRAGMA table_info(workbench_task_memory_read_receipts)').all().slice(-2);
    expect(extras).toMatchObject([
      { name: 'excerpt_start_offset', type: 'INTEGER', notnull: 0, dflt_value: null },
      { name: 'delivery_outcome', type: 'TEXT', notnull: 0, dflt_value: null },
    ]);
  });

  it('lists only currently linked Markdown with current profile read grant and binding, without reading bodies', async () => {
    const f = fixture();
    const docs = await f.service.listAllowedDocuments();
    expect(docs).toEqual({ documents: [{ relativePath: OTHER_PATH, bindingId: BINDING_ID }, { relativePath: LINKED_PATH, bindingId: BINDING_ID }], truncated: false });
    expect(f.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
    expect(f.service.getOwnerManifest(TASK_ID).current.documents.map(({ relativePath, state }) => [relativePath, state]).sort())
      .toEqual([[LINKED_PATH, 'listed_only'], [OTHER_PATH, 'listed_only']].sort());

    const denied = fixture({ granted: false });
    expect(await denied.service.listAllowedDocuments()).toEqual({ documents: [], truncated: false });
    expect(denied.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
  });

  it('reads through task-scoped access and persists an exact source receipt without persisting content', async () => {
    const f = fixture();
    const result = await f.service.readDocument({ relativePath: LINKED_PATH });
    const source = fs.readFileSync(path.join(directories[0], ...LINKED_PATH.split('/')), 'utf8');
    const row = f.db.prepare('SELECT * FROM workbench_task_memory_read_receipts WHERE receipt_id=?').get(result.receipt.receiptId);
    expect(result.text).toContain('必须先验证数据');
    expect(result.receipt).toMatchObject({ employeeId: AGENT_ID, taskId: TASK_ID, sessionId: SESSION_ID, requestId: REQUEST_ID,
      authorizationRef: 'owner-grant-synthetic', modelRouteDigest: 'a'.repeat(64),
      archiveBindingId: BINDING_ID, relativePath: LINKED_PATH, readContentSha256: createHash('sha256').update(source).digest('hex'),
      sourceVersion: `read-content-sha256:${createHash('sha256').update(source).digest('hex')}`, readScope: 'full-document-content', sourceTruncated: false });
    expect(row.byte_count).toBe(Buffer.byteLength(source));
    expect(row.read_kind).toBe('tool');
    expect(row.authorization_ref).toBe('owner-grant-synthetic');
    expect(row.model_route_digest).toBe('a'.repeat(64));
    expect(Object.keys(row)).not.toContain('content');
    const manifest = f.service.getOwnerManifest(TASK_ID);
    expect(manifest.handoffId).toBe(TASK_ID);
    expect(manifest.current.documents.find((item) => item.relativePath === LINKED_PATH)).toMatchObject({ state: 'read',
      sourceVersion: result.receipt.sourceVersion, readContentSha256: result.receipt.readContentSha256,
      reason: '按请求读取，工具结果已构建。' });
    expect(manifest.current.documents.find((item) => item.relativePath === OTHER_PATH)).toMatchObject({ state: 'listed_only',
      reason: '仅列入授权候选列表；没有发起正文读取。' });
    await expect(f.service.readDocument({ relativePath: UNGRANTED_PATH })).rejects.toThrow('source-not-linked-or-granted');
  });

  it('shows the newest verified receipt for repeated reads of the same path', async () => {
    const f = fixture();
    const first = await f.service.readDocument({ relativePath: LINKED_PATH });
    const changedText = '# 合成规则更新\n第二版内容。';
    fs.writeFileSync(path.join(directories.at(-1), ...LINKED_PATH.split('/')), changedText, 'utf8');
    const second = await f.service.readDocument({ relativePath: LINKED_PATH });
    const manifest = f.service.getOwnerManifest(TASK_ID);
    const item = manifest.current.documents.find((document) => document.relativePath === LINKED_PATH);
    expect(item).toMatchObject({ state: 'read', readContentSha256: second.receipt.readContentSha256,
      sourceVersion: second.receipt.sourceVersion, readKind: 'tool' });
    expect(item.readContentSha256).not.toBe(first.receipt.readContentSha256);
    expect(item.earlierReads).toContainEqual(expect.objectContaining({ receiptId: first.receipt.receiptId,
      sourceVersion: first.receipt.sourceVersion }));
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts WHERE handoff_id=? AND relative_path=?')
      .get(TASK_ID, LINKED_PATH).count).toBe(2);
  });

  it('prefers the manifest receipt pointer when same-timestamp reads have different kinds', async () => {
    const f = fixture({ executionStatus: 'starting' });
    const prompt = await f.service.loadForPrompt({ keywords: '项目进展 下一步 必须验证' });
    const selected = prompt.documents.find((item) => item.relativePath === LINKED_PATH);
    expect(selected?.receipt.readKind).toBe('prompt_selected');
    f.db.prepare('UPDATE workbench_handoffs SET execution_status=? WHERE id=?').run('running', TASK_ID);
    const changedText = '# 合成规则新版本\n后续版本内容。';
    fs.writeFileSync(path.join(directories.at(-1), ...LINKED_PATH.split('/')), changedText, 'utf8');
    const latest = await f.service.readDocument({ relativePath: LINKED_PATH });
    const sameTimestamp = '2026-11-15T18:00:00.000Z';
    f.db.prepare(`UPDATE workbench_task_memory_read_receipts SET created_at=?
      WHERE handoff_id=? AND session_id=? AND request_id=? AND relative_path=?`)
      .run(sameTimestamp, TASK_ID, SESSION_ID, REQUEST_ID, LINKED_PATH);
    const pointedReceipt = f.db.prepare(`SELECT receipt_id FROM workbench_task_memory_manifest
      WHERE handoff_id=? AND session_id=? AND request_id=? AND relative_path=?`)
      .get(TASK_ID, SESSION_ID, REQUEST_ID, LINKED_PATH).receipt_id;
    expect(pointedReceipt).toBe(latest.receipt.receiptId);
    const item = f.service.getOwnerManifest(TASK_ID).current.documents.find((document) => document.relativePath === LINKED_PATH);
    expect(item).toMatchObject({ state: 'read', readKind: 'tool', readContentSha256: latest.receipt.readContentSha256,
      sourceVersion: latest.receipt.sourceVersion });
    expect(item.readContentSha256).not.toBe(selected.receipt.readContentSha256);
  });

  it('keeps a prior successful receipt as history after a later read failure', async () => {
    const f = fixture();
    const prior = await f.service.readDocument({ relativePath: LINKED_PATH });
    f.archiveWorkspace.readArchiveDocument = vi.fn(async () => { throw new Error('synthetic-read-failure-after-success'); });
    await expect(f.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow('synthetic-read-failure-after-success');
    const manifest = f.service.getOwnerManifest(TASK_ID);
    const failed = manifest.current.documents.find((item) => item.relativePath === LINKED_PATH);
    expect(failed).toMatchObject({ state: 'read_failed', readContentSha256: prior.receipt.readContentSha256,
      sourceVersion: prior.receipt.sourceVersion, readKind: 'tool',
      reason: '最新一次正文读取失败；本次没有回执。若下方有哈希，它只代表此前成功回执。' });
    expect(manifest.current.documents.filter((item) => item.relativePath === LINKED_PATH && item.state === 'read')).toHaveLength(0);
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts WHERE handoff_id=? AND relative_path=?')
      .get(TASK_ID, LINKED_PATH).count).toBe(1);
  });

  it('separates the current request from prior task requests', async () => {
    const f = fixture();
    await f.service.readDocument({ relativePath: LINKED_PATH });
    f.db.prepare('UPDATE workbench_handoffs SET execution_session_id=?,execution_request_id=? WHERE id=?')
      .run('session-current-synthetic', 'request-current-synthetic', TASK_ID);
    f.db.prepare(`INSERT INTO workbench_task_memory_manifest
      (handoff_id,task_id,session_id,request_id,archive_binding_id,relative_path,listed_at,listing_truncated,state,skip_reason)
      VALUES (?,?,?,?,?,?,?,0,'listed_only','listed-only')`)
      .run(TASK_ID, TASK_ID, 'session-current-synthetic', 'request-current-synthetic', BINDING_ID, OTHER_PATH, '2026-11-15T18:00:01.000Z');
    const manifest = f.service.getOwnerManifest(TASK_ID);
    expect(manifest.current).toMatchObject({ sessionId: 'session-current-synthetic', requestId: 'request-current-synthetic' });
    expect(manifest.current.documents.map((item) => [item.relativePath, item.state]))
      .toEqual([[OTHER_PATH, 'listed_only']]);
    expect(manifest.history).toHaveLength(1);
    expect(manifest.history[0]).toMatchObject({ sessionId: SESSION_ID, requestId: REQUEST_ID });
    expect(manifest.history[0].documents.map((item) => [item.relativePath, item.state]))
      .toEqual([[OTHER_PATH, 'listed_only'], [LINKED_PATH, 'read']]);
  });

  it('reports failed and unverified reads distinctly without recording document text', async () => {
    const failed = fixture({ onRead: async () => { throw new Error('synthetic-read-failure'); } });
    await expect(failed.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow('synthetic-read-failure');
    expect(failed.service.getOwnerManifest(TASK_ID).current.documents.find((item) => item.relativePath === LINKED_PATH))
      .toMatchObject({ state: 'read_failed', reason: '最新一次正文读取失败；本次没有回执。若下方有哈希，它只代表此前成功回执。' });

    const unverified = fixture();
    const originalRead = unverified.archiveWorkspace.readArchiveDocument;
    unverified.archiveWorkspace.readArchiveDocument = vi.fn(async (...args) => {
      const result = await originalRead(...args);
      unverified.setRouteDigest('b'.repeat(64));
      return result;
    });
    await expect(unverified.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow('authorization-changed');
    expect(unverified.service.getOwnerManifest(TASK_ID).current.documents.find((item) => item.relativePath === LINKED_PATH))
      .toMatchObject({ state: 'read_unverified', reason: '正文可能已读取，但最新权限复核或回执生成失败；若下方有哈希，它只代表此前成功回执。' });
  });

  it('bounds returned text while distinguishing read-content and excerpt digests', async () => {
    const f = fixture();
    const source = 'x'.repeat(20 * 1024);
    fs.writeFileSync(path.join(directories[0], ...LINKED_PATH.split('/')), source, 'utf8');
    const result = await f.service.readDocument({ relativePath: LINKED_PATH });
    expect(result.returnedBytes).toBeLessThanOrEqual(12 * 1024);
    expect(result.truncated).toBe(true);
    expect(result.receipt.byteCount).toBe(Buffer.byteLength(source));
    expect(result.receipt.readContentSha256).toBe(createHash('sha256').update(source).digest('hex'));
    expect(result.receipt.excerptSha256).toBe(createHash('sha256').update(result.text).digest('hex'));
    expect(result.receipt.excerptSha256).not.toBe(result.receipt.readContentSha256);
  });

  it('keeps ordinary issue restricted to running and binds prompt token to exact starting request', async () => {
    const f = fixture({ executionStatus: 'starting' });
    await expect(f.taskScopedAccess.issue(TASK_ID)).rejects.toThrow('handoff-not-live');
    const token = await f.taskScopedAccess.issueForPrePrompt({ handoffId: TASK_ID, sessionId: SESSION_ID, requestId: REQUEST_ID });
    expect((await f.taskScopedAccess.read(token, { operation: 'archive', relativePath: LINKED_PATH })).document.text).toContain('合成规则');
    await expect(f.taskScopedAccess.issueForPrePrompt({ handoffId: TASK_ID, sessionId: SESSION_ID, requestId: REQUEST_ID, purpose: 'model-tool' })).rejects.toThrow('handoff-not-live');
    f.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run('new-request', TASK_ID);
    await expect(f.taskScopedAccess.read(token, { operation: 'archive', relativePath: LINKED_PATH })).rejects.toThrow('request-changed');
  });

  it('binds a running archive token to the exact request, not only the reused session', async () => {
    const f = fixture();
    const token = await f.taskScopedAccess.issue(TASK_ID);
    f.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run('next-request-same-session', TASK_ID);
    await expect(f.taskScopedAccess.read(token, { operation: 'archive', relativePath: LINKED_PATH })).rejects.toThrow('request-changed');
    expect(f.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
  });

  it('does not return late text or write a receipt after Owner permission is revoked during read', async () => {
    const f = fixture({ onRead: async () => { f.setAuthorized(false); } });
    await expect(f.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow('excerpt-not-authorized');
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count).toBe(0);
  });

  it('requires a structured Owner grant before any archive body read', async () => {
    const f = fixture({ authorized: false });
    await expect(f.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow('excerpt-not-authorized');
    expect(f.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count).toBe(0);
  });

  it('does not return or record content after the card grant is revoked during read', async () => {
    const f = fixture({ onRead: async () => {
      f.db.prepare('UPDATE workbench_agent_profiles SET config_json=? WHERE agent_id=?')
        .run(JSON.stringify({ archiveGrants: [] }), AGENT_ID);
    } });
    await expect(f.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow('grant-required');
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count).toBe(0);
  });

  it('does not return or record content after the archive binding changes during read', async () => {
    const f = fixture({ onRead: async ({ location }) => { location.bindingId = 'replaced-binding'; } });
    await expect(f.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow();
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count).toBe(0);
  });

  it('labels a reader-provided partial source as returned-content scope, not full-file version', async () => {
    const f = fixture({ onRead: async () => ({ truncated: true }) });
    const result = await f.service.readDocument({ relativePath: LINKED_PATH });
    expect(result.truncated).toBe(true);
    expect(result.receipt).toMatchObject({ sourceTruncated: true, readScope: 'returned-document-content' });
    expect(result.receipt.sourceVersion).toBe(`read-content-sha256:${result.receipt.readContentSha256}`);
    await expect(f.service.inspectOwnerSource({ handoffId: TASK_ID, receiptId: result.receipt.receiptId }))
      .resolves.toMatchObject({ status: 'partial-match', excerpt: result.text, passage: null });
  });

  it('does not return or record content if the active model route grant changes during read', async () => {
    const f = fixture({ onRead: async () => { f.setRouteDigest('b'.repeat(64)); } });
    await expect(f.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow('authorization-changed');
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count).toBe(0);
  });

  it('does not return or record content after the archive excerpt grant expires during read', async () => {
    const f = fixture({ onRead: async () => { f.setGrantExpiresAt(Date.now() - 1); } });
    await expect(f.service.readDocument({ relativePath: LINKED_PATH })).rejects.toThrow('excerpt-not-authorized');
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count).toBe(0);
  });

  it('matches Chinese task phrases and receipts the exact excerpts included in the prompt', async () => {
    const f = fixture({ executionStatus: 'starting' });
    f.db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, THIRD_PATH);
    const body = `项目进展需要列出下一步。${'内容'.repeat(1700)}`;
    for (const relativePath of [LINKED_PATH, OTHER_PATH, THIRD_PATH]) {
      const absolute = path.join(directories.at(-1), ...relativePath.split('/'));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, body, 'utf8');
    }
    const loaded = await f.service.loadForPrompt({ keywords: '整理项目进展并列出下一步' });
    expect(loaded.status).toBe('ready');
    expect(loaded.documents).toHaveLength(3);
    expect(loaded.totalBytes).toBeLessThanOrEqual(24 * 1024);
    const last = loaded.documents.at(-1);
    expect(last.text.length).toBeLessThan(12 * 1024);
    expect(last.receipt).toMatchObject({ readKind: 'prompt_selected', excerptByteCount: Buffer.byteLength(last.text),
      excerptSha256: createHash('sha256').update(last.text).digest('hex'), candidateExcerptByteCount: Buffer.byteLength(body) });
    const row = f.db.prepare('SELECT read_kind,read_content_sha256,candidate_excerpt_sha256,candidate_excerpt_byte_count,excerpt_sha256,excerpt_byte_count,source_version,authorization_ref,model_route_digest,grant_expires_at FROM workbench_task_memory_read_receipts WHERE receipt_id=?').get(last.receipt.receiptId);
    expect(row).toMatchObject({ read_kind: 'prompt_selected', read_content_sha256: last.receipt.readContentSha256,
      candidate_excerpt_sha256: last.receipt.candidateExcerptSha256, candidate_excerpt_byte_count: Buffer.byteLength(body),
      excerpt_sha256: last.receipt.excerptSha256, excerpt_byte_count: Buffer.byteLength(last.text), source_version: last.receipt.sourceVersion,
      authorization_ref: 'owner-grant-synthetic', model_route_digest: 'a'.repeat(64), grant_expires_at: 9999999999999 });
    expect(f.service.getOwnerManifest(TASK_ID).current.documents.find((item) => item.relativePath === last.relativePath))
      .toMatchObject({ state: 'read', readKind: 'prompt_selected' });
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts WHERE handoff_id=? AND relative_path=?')
      .get(TASK_ID, last.relativePath).count).toBe(1);

    f.db.prepare('UPDATE workbench_handoffs SET execution_status=? WHERE id=?').run('running', TASK_ID);
    const toolSearch = await f.service.loadForToolSearch({ query: '整理项目进展并列出下一步' });
    const toolLast = toolSearch.documents.at(-1);
    expect(toolLast.receipt).toMatchObject({ readKind: 'tool', excerptByteCount: Buffer.byteLength(toolLast.text),
      excerptSha256: createHash('sha256').update(toolLast.text).digest('hex') });
    const toolRow = f.db.prepare('SELECT read_kind,candidate_excerpt_sha256,candidate_excerpt_byte_count,excerpt_sha256,excerpt_byte_count FROM workbench_task_memory_read_receipts WHERE receipt_id=?').get(toolLast.receipt.receiptId);
    expect(toolRow).toMatchObject({ read_kind: 'tool', candidate_excerpt_sha256: toolLast.receipt.candidateExcerptSha256,
      candidate_excerpt_byte_count: toolLast.receipt.candidateExcerptByteCount, excerpt_sha256: toolLast.receipt.excerptSha256,
      excerpt_byte_count: Buffer.byteLength(toolLast.text) });
  });

  it('installs a native trusted-handle tool and rejects caller-supplied identity fields', async () => {
    const f = fixture({ executionStatus: 'starting' });
    const definitions = new Map();
    f.agent.ctx = { tools: {
      register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, agent) { return agent === f.agent ? definitions.get(name) : undefined; },
      modeFor: () => 'native',
    } };
    const tools = createTaskMemoryTools({ store: f.store, service: f.service, agentRegistry: f.agentRegistry,
      defineTool: (definition) => definition, resolveCurrentAgentContext: () => ({ actorId: AGENT_ID, taskId: TASK_ID, handoffId: TASK_ID, sessionId: SESSION_ID, requestId: REQUEST_ID }),
      runWithIdentity: (_identity, operation) => operation() });
    const dispose = tools.install(f.agent, TASK_ID, REQUEST_ID);
    const definition = definitions.get('workbench_task_memory');
    const exec = { agent: f.agent, name: definition.name };
    expect(tools.allows(exec)).toBe(false);
    f.db.prepare('UPDATE workbench_handoffs SET execution_prompt_intent_at=? WHERE id=?').run('2026-11-12T00:00:00.000Z', TASK_ID);
    expect(tools.allows(exec)).toBe(true);
    const output = await definition.execute({ operation: 'read', relativePath: LINKED_PATH }, exec);
    expect(JSON.parse(output.result).text).toContain('合成规则');
    f.db.prepare('UPDATE workbench_handoffs SET execution_status=? WHERE id=?').run('running', TASK_ID);
    expect(tools.allows(exec)).toBe(true);
    await expect(definition.execute({ operation: 'read', relativePath: LINKED_PATH, actorId: AGENT_ID }, exec)).rejects.toThrow('arguments-invalid');
    dispose();
    expect(tools.allows(exec)).toBe(false);
  });
});
