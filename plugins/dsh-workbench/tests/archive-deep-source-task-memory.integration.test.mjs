import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createTaskScopedAccess } from '../src/host/task-scoped-access.mjs';
import { createTaskMemoryService } from '../src/host/task-memory.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';

const roots = [];
const stores = [];
const ROUTES = [
  { path: '01-个人档案/合成主题/资料.md', cardTitle: '个人档案', grantPath: '01-个人档案' },
  { path: '03-通用方法/合成经验/经验.md', cardTitle: '规则与方法', grantPath: '03-通用方法' },
  { path: '03-通用方法/合成踩坑/踩坑.md', cardTitle: '规则与方法', grantPath: '03-通用方法' },
  { path: '02-项目档案/合成项目/深层/计划.md', cardTitle: '合成项目', grantPath: '02-项目档案/合成项目' },
];

const syntheticBody = (relativePath) => `# 合成档案 ${relativePath}\n仅供隔离集成验证。`;
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'd021-deep-source-'));
  roots.push(base);
  const stateDir = path.join(base, 'state');
  const servedRoot = path.join(base, 'served');
  const archiveRoot = path.join(base, 'archive');
  await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(archiveRoot)]);
  for (const dir of ['00-入口', '01-个人档案', '02-项目档案/合成项目', '03-通用方法', '04-推广', '90-历史归档', '99-杂项归档']) {
    await fs.mkdir(path.join(archiveRoot, dir), { recursive: true });
  }
  await fs.writeFile(path.join(archiveRoot, '00-入口', '00-开始这里.md'), '# 合成入口');
  await fs.writeFile(path.join(archiveRoot, '02-项目档案', '合成项目', '00-项目入口.md'), '# 合成项目入口');
  const bodies = new Map();
  for (const route of ROUTES) {
    const body = syntheticBody(route.path);
    const absolute = path.join(archiveRoot, ...route.path.split('/'));
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, body, 'utf8');
    bodies.set(route.path, body);
  }
  await fs.writeFile(path.join(archiveRoot, '04-推广', '仅元数据.md'), '# 受限推广正文');
  await fs.writeFile(path.join(archiveRoot, '90-历史归档', '仅元数据.md'), '# 受限历史正文');
  await fs.writeFile(path.join(archiveRoot, '99-杂项归档', '不得读取.md'), '# 受阻正文');

  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  ensureDefaultOrganization(store);
  const syntheticGrantExpiry = Date.now() + 2 * 60_000;
  const actualReads = [];
  let activeBindingId = null;
  const scopedReader = vi.fn(async ({ root, bindingId, relativePath }) => {
    if (bindingId !== activeBindingId) throw new Error('archive-binding-changed');
    actualReads.push(relativePath);
    const bytes = await fs.readFile(path.join(root, ...relativePath.split('/')));
    return { relativePath, text: bytes.toString('utf8'), truncated: false };
  });
  const archiveWorkspace = createArchiveWorkspace({ store, stateDir, servedRoot, scopedReader });
  await archiveWorkspace.bindArchiveLocation(archiveRoot);
  activeBindingId = (await archiveWorkspace.getArchiveLocation()).bindingId;
  await archiveWorkspace.syncArchiveCards();

  const cardFor = (title) => store.db.prepare('SELECT id,responsible_agent_id FROM workbench_cards WHERE title=? AND deleted_at IS NULL ORDER BY id LIMIT 1').get(title);
  const cards = new Map(['个人档案', '规则与方法', '项目档案', '合成项目'].map((title) => [title, cardFor(title)]));
  expect(cards.get('个人档案')).toBeTruthy();
  expect(cards.get('规则与方法')).toBeTruthy();
  expect(cards.get('合成项目')).toBeTruthy();

  const location = await archiveWorkspace.getArchiveLocation();
  const fakeRuntimeStore = {
    db: store.db,
    getHandoff: (id) => store.getHandoff(id),
    isWorkbenchSession: () => true,
  };
  const agents = new Map();
  const taskScopedAccess = createTaskScopedAccess({
    store: fakeRuntimeStore,
    archiveWorkspace,
    authorizeIssue: async () => true,
  });
  const previewTaskScopedAccess = createTaskScopedAccess({
    store: fakeRuntimeStore,
    archiveWorkspace,
    authorizeIssue: async () => true,
    ownerPreviewOnly: true,
  });
  const service = createTaskMemoryService({
    store: fakeRuntimeStore,
    taskScopedAccess,
    previewTaskScopedAccess,
    agentRegistry: { get: (id) => agents.get(id) ?? null },
    resolveTrustedContext: () => currentContext,
    authorizeArchiveExcerptRead: () => ({ authorized: true, authorizationRef: 'synthetic-owner-grant', modelRouteDigest: 'a'.repeat(64), expiresAt: syntheticGrantExpiry }),
    authorizeOwnerPreview: () => true,
  });
  let currentContext = null;

  async function startTask(card, agentId) {
    const sessionId = `synthetic-session-${randomUUID()}`;
    const requestId = randomUUID();
    const handoff = store.createHandoff({ requestId, goal: '读取一个指定合成深层文档', cardId: card.id, agentId });
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?")
      .run(sessionId, requestId, handoff.id);
    const agent = { id: sessionId, session: { id: sessionId } };
    agents.set(sessionId, agent);
    currentContext = { agent, employeeId: agentId, taskId: handoff.id, handoffId: handoff.id, sessionId, requestId };
    return handoff.id;
  }

  function saveGrant(agentId, grants) {
    store.db.prepare(`INSERT INTO workbench_agent_profiles(agent_id,config_json,instructions_relative_path,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at`)
      .run(agentId, JSON.stringify({ archiveGrants: grants }), `synthetic/${agentId}.md`, new Date().toISOString());
  }

  return { archiveRoot, archiveWorkspace, actualReads, bodies, cards, location, saveGrant, service, startTask, store };
}

describe('D021 deep archive source to task memory integration', () => {
  it.each(ROUTES)('links and reads the authorized deep source $path', async (route) => {
    const f = await fixture();
    const card = f.cards.get(route.cardTitle);
    const categoryOrProject = route.cardTitle === '个人档案' || route.cardTitle === '规则与方法'
      ? f.cards.get(route.cardTitle)
      : f.cards.get('合成项目');
    const navSources = await f.archiveWorkspace.listArchiveCardSources(categoryOrProject.id);
    const navPath = route.path.startsWith('02-项目档案/') ? '02-项目档案/合成项目' : route.path.split('/')[0];
    expect(navSources.some((source) => source.relativePath === navPath)).toBe(true);
    expect(await f.archiveWorkspace.listCardArchiveLinks(card.id)).toEqual([]);
    const existingProfile = f.store.db.prepare('SELECT config_json FROM workbench_agent_profiles WHERE agent_id=?').get(card.responsible_agent_id);
    expect(JSON.parse(existingProfile?.config_json ?? '{"archiveGrants":[]}').archiveGrants ?? []).toEqual([]);

    // Navigate through the real directory listing service, including every nested folder.
    const parts = route.path.split('/');
    let parent = '';
    for (const part of parts.slice(0, -1)) {
      const current = parent ? `${parent}/${part}` : part;
      const entries = await f.archiveWorkspace.listArchiveEntries(parent);
      expect(entries.some((entry) => entry.relativePath === current && entry.type === 'directory')).toBe(true);
      parent = current;
    }
    expect((await f.archiveWorkspace.listArchiveEntries(parent)).some((entry) => entry.relativePath === route.path && entry.type === 'markdown')).toBe(true);

    const handoffId = await f.startTask(card, card.responsible_agent_id);
    f.saveGrant(card.responsible_agent_id, [{ path: route.grantPath, archiveBindingId: f.location.bindingId, operations: ['read'] }]);
    await expect(f.service.listAllowedDocuments()).resolves.toMatchObject({ documents: [], truncated: false });
    await expect(f.service.readDocument({ relativePath: route.path })).rejects.toThrow('task-memory-source-not-linked-or-granted');
    expect(f.actualReads).not.toContain(route.path);

    await f.archiveWorkspace.saveCardArchiveLink(card.id, route.path);
    const linked = await f.archiveWorkspace.listCardArchiveLinks(card.id);
    expect(linked).toEqual([{ relativePath: route.path }]);
    const loaded = await f.service.readDocument({ relativePath: route.path });
    const expectedBytes = await fs.readFile(path.join(f.archiveRoot, ...route.path.split('/')));
    expect(Buffer.from(loaded.text, 'utf8')).toEqual(expectedBytes);
    expect(loaded.receipt).toMatchObject({ handoffId, employeeId: card.responsible_agent_id, archiveBindingId: f.location.bindingId,
      relativePath: route.path, readContentSha256: sha256(expectedBytes.toString('utf8')), readKind: 'tool' });
    expect(f.actualReads.filter((item) => item === route.path)).toHaveLength(1);

    const rows = f.store.db.prepare('SELECT * FROM workbench_task_memory_read_receipts WHERE receipt_id=?').get(loaded.receipt.receiptId);
    expect(rows).toMatchObject({ relative_path: route.path, archive_binding_id: f.location.bindingId,
      read_content_sha256: sha256(expectedBytes.toString('utf8')), read_kind: 'tool' });
    expect(JSON.stringify(rows)).not.toContain(expectedBytes.toString('utf8'));
    expect(Object.keys(rows)).not.toContain('content');
    await expect(f.service.listAllowedDocuments()).resolves.toMatchObject({ documents: [{ relativePath: route.path, bindingId: f.location.bindingId }] });
  });

  it('denies link-only, grant-only, stale-binding and revoked-grant reads without opening the body', async () => {
    const f = await fixture();
    const route = ROUTES[0];
    const card = f.cards.get(route.cardTitle);
    await f.archiveWorkspace.saveCardArchiveLink(card.id, route.path);
    await f.startTask(card, card.responsible_agent_id);
    expect(await f.service.listAllowedDocuments()).toMatchObject({ documents: [], truncated: false });
    await expect(f.service.readDocument({ relativePath: route.path })).rejects.toThrow('task-memory-source-not-linked-or-granted');
    expect(f.actualReads).not.toContain(route.path);

    await f.archiveWorkspace.removeCardArchiveLink(card.id, route.path);
    f.saveGrant(card.responsible_agent_id, [{ path: route.grantPath, archiveBindingId: f.location.bindingId, operations: ['read'] }]);
    expect(await f.service.listAllowedDocuments()).toMatchObject({ documents: [], truncated: false });
    await expect(f.service.readDocument({ relativePath: route.path })).rejects.toThrow('task-memory-source-not-linked-or-granted');
    expect(f.actualReads).not.toContain(route.path);

    await f.archiveWorkspace.saveCardArchiveLink(card.id, route.path);
    f.saveGrant(card.responsible_agent_id, [{ path: route.grantPath, archiveBindingId: 'stale-binding', operations: ['read'] }]);
    expect(await f.service.listAllowedDocuments()).toMatchObject({ documents: [], truncated: false });
    await expect(f.service.readDocument({ relativePath: route.path })).rejects.toThrow('task-memory-source-not-linked-or-granted');
    expect(f.actualReads).not.toContain(route.path);

    f.saveGrant(card.responsible_agent_id, [{ path: route.grantPath, archiveBindingId: f.location.bindingId, operations: ['read'] }]);
    expect(await f.service.readDocument({ relativePath: route.path })).toMatchObject({ relativePath: route.path });
    const beforeRevoke = f.actualReads.filter((item) => item === route.path).length;
    f.saveGrant(card.responsible_agent_id, []);
    await expect(f.service.readDocument({ relativePath: route.path })).rejects.toThrow();
    expect(f.actualReads.filter((item) => item === route.path)).toHaveLength(beforeRevoke);
  });

  it.each(['04-推广/仅元数据.md', '90-历史归档/仅元数据.md'])('does not preview or link metadata-only path %s', async (relativePath) => {
    const f = await fixture();
    const listed = await f.archiveWorkspace.listArchiveEntries(path.dirname(relativePath));
    expect(listed.find((entry) => entry.relativePath === relativePath)).toMatchObject({ restricted: true, readAllowed: false, linkAllowed: false });
    await expect(f.archiveWorkspace.previewArchiveEntry(relativePath)).rejects.toThrow();
    await expect(f.archiveWorkspace.saveCardArchiveLink(f.cards.get('个人档案').id, relativePath)).rejects.toThrow();
    expect(f.actualReads).not.toContain(relativePath);
  });

  it('blocks the 99 directory before listing or previewing its body', async () => {
    const f = await fixture();
    await expect(f.archiveWorkspace.listArchiveEntries('99-杂项归档')).rejects.toThrow();
    await expect(f.archiveWorkspace.previewArchiveEntry('99-杂项归档/不得读取.md')).rejects.toThrow();
    expect(f.actualReads).not.toContain('99-杂项归档/不得读取.md');
  });
});
