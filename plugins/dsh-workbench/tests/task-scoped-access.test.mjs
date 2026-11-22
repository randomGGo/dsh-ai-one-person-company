import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

import { createTaskScopedAccess } from '../src/host/task-scoped-access.mjs';

const opened = [];
const AGENT_ID = 'agent-synthetic';
const CARD_ID = 'card-synthetic';
const HANDOFF_ID = 'handoff-synthetic';
const METRIC_ID = 'metric-synthetic';
const BINDING_ID = 'binding-synthetic';
const ARCHIVE_PATH = '02-项目档案/合成项目/说明.md';

afterEach(() => { for (const db of opened.splice(0)) db.close(); });

function fixture({ executionStatus = 'running', sessionId = 'session-synthetic', requestId = 'request-synthetic', ownerPreviewOnly = false,
  authorize = true, authorizeDelegatedRead = null, authorizeOwnerPreview = null, agentProjectName = '合成项目', responsibleAgentId = AGENT_ID } = {}) {
  const db = new DatabaseSync(':memory:');
  opened.push(db);
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workbench_cards(id TEXT PRIMARY KEY,title TEXT,project_name TEXT,responsible_agent_id TEXT,description TEXT,deleted_at TEXT);
    CREATE TABLE agents(id TEXT PRIMARY KEY,name TEXT,description TEXT,project_name TEXT,status TEXT,role_label TEXT);
    CREATE TABLE workbench_handoffs(id TEXT PRIMARY KEY,goal TEXT,card_id TEXT,agent_id TEXT,snapshot_json TEXT,status TEXT,execution_status TEXT,execution_session_id TEXT,execution_request_id TEXT,execution_started_at TEXT,execution_completed_at TEXT,execution_result_json TEXT);
    CREATE TABLE workbench_execution_queue(handoff_id TEXT,state TEXT);
    CREATE TABLE workbench_metrics(id TEXT PRIMARY KEY,card_id TEXT,name TEXT,value REAL,unit TEXT,period TEXT,source TEXT,source_label TEXT,updated_at TEXT);
    CREATE TABLE workbench_metric_history(history_id INTEGER PRIMARY KEY,card_id TEXT,metric_id TEXT,name TEXT,value REAL,unit TEXT,period TEXT,updated_at TEXT,captured_at TEXT);
    CREATE TABLE workbench_agent_profiles(agent_id TEXT PRIMARY KEY,config_json TEXT);
    CREATE TABLE archive_workspace_card_links(card_id TEXT,rel_path TEXT,PRIMARY KEY(card_id,rel_path));`);
  const metric = { id: METRIC_ID, cardId: CARD_ID, name: '合成访问量', value: 8, unit: '次', period: '今天', source: 'manual', sourceLabel: '合成来源', updatedAt: '2026-11-08T00:00:00.000Z' };
  const snapshot = {
    version: 1,
    goal: '读取合成卡片上下文',
    card: { id: CARD_ID, title: '合成卡片', projectName: '合成项目', responsibleAgentId, description: '仅用于隔离测试', metrics: [metric] },
    agent: { id: AGENT_ID, name: '合成 Agent', description: '合成职责', projectName: agentProjectName },
  };
  db.prepare('INSERT INTO agents VALUES(?,?,?,?,?,?)').run(AGENT_ID, '合成 Agent', '合成职责', agentProjectName, 'enabled', '执行者');
  db.prepare('INSERT INTO workbench_cards VALUES(?,?,?,?,?,NULL)').run(CARD_ID, '合成卡片', '合成项目', responsibleAgentId, '仅用于隔离测试');
  db.prepare('INSERT INTO workbench_handoffs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(HANDOFF_ID, snapshot.goal, CARD_ID, AGENT_ID, JSON.stringify(snapshot), 'pending_execution_adapter', executionStatus, sessionId, requestId, '2026-11-08T00:00:00.000Z', null, JSON.stringify({ summary: '合成执行摘要' }));
  db.prepare('INSERT INTO workbench_metrics VALUES(?,?,?,?,?,?,?,?,?)').run(METRIC_ID, CARD_ID, metric.name, metric.value, metric.unit, metric.period, metric.source, metric.sourceLabel, metric.updatedAt);
  db.prepare('INSERT INTO workbench_metric_history VALUES(?,?,?,?,?,?,?,?,?)').run(1, CARD_ID, METRIC_ID, metric.name, 6, metric.unit, metric.period, metric.updatedAt, '2026-11-07T00:00:00.000Z');
  db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, ARCHIVE_PATH);
  db.prepare('INSERT INTO workbench_agent_profiles VALUES(?,?)').run(AGENT_ID, JSON.stringify({ archiveGrants: [{ path: '02-项目档案/合成项目', archiveBindingId: BINDING_ID, operations: ['read'] }] }));
  const location = { bindingId: BINDING_ID, identityValid: true };
  const archiveWorkspace = {
    getArchiveLocation: async () => ({ ...location }),
    readArchiveDocument: vi.fn(async (relativePath) => ({ relativePath, text: '# 合成正文', truncated: false })),
    location,
  };
  const store = {
    db,
    isWorkbenchSession: (session) => session === db.prepare('SELECT execution_session_id FROM workbench_handoffs WHERE id=?').get(HANDOFF_ID)?.execution_session_id,
  };
  const access = createTaskScopedAccess({ store, archiveWorkspace, authorizeIssue: async () => authorize, authorizeDelegatedRead,
    authorizeOwnerPreview, ownerPreviewOnly });
  return { db, access, archiveWorkspace, snapshot, location };
}

describe('task-scoped access', () => {
  it('returns only assigned synthetic card, metric, history, and scoped search data', async () => {
    const { access } = fixture();
    const token = await access.issue(HANDOFF_ID);
    expect((await access.read(token, { operation: 'card' })).card).toMatchObject({ title: '合成卡片', projectName: '合成项目' });
    expect((await access.read(token, { operation: 'metrics' })).metrics).toHaveLength(1);
    expect((await access.read(token, { operation: 'metricHistory', metricId: METRIC_ID })).metricHistory).toHaveLength(1);
    expect((await access.read(token, { operation: 'history' })).history.summary).toBe('合成执行摘要');
    expect((await access.read(token, { operation: 'search', query: '访问量' })).hits).toHaveLength(1);
    await expect(access.read(token, { operation: 'card', cardId: 'forged-card' })).rejects.toThrow('operation-not-allowed');
    expect(access.revoke(token)).toBe(true);
    await expect(access.read(token, { operation: 'card' })).rejects.toThrow('token-invalid');
  });

  it('denies unauthorized issuance, reassignment, snapshot drift, and revoked tokens', async () => {
    const unauthorized = fixture({ authorize: false });
    await expect(unauthorized.access.issue(HANDOFF_ID)).rejects.toThrow('issuer-not-authorized');

    const reassigned = fixture();
    const token = await reassigned.access.issue(HANDOFF_ID);
    reassigned.db.prepare('UPDATE workbench_cards SET responsible_agent_id=? WHERE id=?').run('other-agent', CARD_ID);
    await expect(reassigned.access.read(token, { operation: 'card' })).rejects.toThrow('assignment-changed');
    reassigned.access.revoke(token);

    const changed = fixture();
    const staleToken = await changed.access.issue(HANDOFF_ID);
    changed.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify({ version: 1 }), HANDOFF_ID);
    await expect(changed.access.read(staleToken, { operation: 'card' })).rejects.toThrow('snapshot-changed');
  });

  it('requires an active running session outside immutable owner-preview mode', async () => {
    const pending = fixture({ executionStatus: 'pending', sessionId: null });
    await expect(pending.access.issue(HANDOFF_ID)).rejects.toThrow('handoff-not-live');
    const preview = fixture({ executionStatus: 'pending', sessionId: null, ownerPreviewOnly: true });
    const token = await preview.access.issue(HANDOFF_ID);
    expect((await preview.access.read(token, { operation: 'card' })).card.title).toBe('合成卡片');
    const appearedRuntime = 'runtime-session';
    preview.db.prepare('UPDATE workbench_handoffs SET execution_status=?,execution_session_id=? WHERE id=?').run('running', appearedRuntime, HANDOFF_ID);
    await expect(preview.access.read(token, { operation: 'card' })).rejects.toThrow('session-changed');
    const cancelled = fixture({ executionStatus: 'pending', sessionId: null, ownerPreviewOnly: true });
    cancelled.db.prepare('INSERT INTO workbench_execution_queue VALUES(?,?)').run(HANDOFF_ID, 'cancelled');
    await expect(cancelled.access.issue(HANDOFF_ID)).rejects.toThrow('handoff-not-live');
  });

  it('previews only linked and granted Markdown metadata for an unstarted task without reading bodies', async () => {
    const preview = fixture({ executionStatus: 'pending', sessionId: null, requestId: null, ownerPreviewOnly: true });
    expect(await preview.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID }))
      .toEqual({ documents: [{ relativePath: ARCHIVE_PATH, bindingId: BINDING_ID }], truncated: false });
    expect(preview.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
    await expect(preview.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: 'stale-binding' }))
      .rejects.toThrow('binding-changed');
    preview.db.prepare('UPDATE workbench_handoffs SET execution_status=?,execution_session_id=?,execution_request_id=? WHERE id=?')
      .run('running', 'runtime-session', 'runtime-request', HANDOFF_ID);
    await expect(preview.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID }))
      .rejects.toThrow('task-started');
    const ordinary = fixture({ executionStatus: 'pending', sessionId: null, requestId: null });
    await expect(ordinary.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID }))
      .rejects.toThrow('not-authorized');
  });

  it('allows explicit Owner metadata preview for a same-project delegated task without opening a body', async () => {
    const preview = fixture({ executionStatus: 'pending', sessionId: null, requestId: null, ownerPreviewOnly: true,
      responsibleAgentId: null,
      authorizeOwnerPreview: ({ projectName, agentId }) => projectName === '合成项目' && agentId === AGENT_ID });
    expect(await preview.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID }))
      .toEqual({ documents: [{ relativePath: ARCHIVE_PATH, bindingId: BINDING_ID }], truncated: false });
    expect(preview.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
    const denied = fixture({ executionStatus: 'pending', sessionId: null, requestId: null, ownerPreviewOnly: true,
      responsibleAgentId: null, authorizeOwnerPreview: () => false });
    await expect(denied.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID }))
      .rejects.toThrow('assignment-changed');
  });

  it('rejects Owner metadata preview when the live card owner differs from the frozen snapshot', async () => {
    const preview = fixture({ executionStatus: 'pending', sessionId: null, requestId: null, ownerPreviewOnly: true,
      authorizeOwnerPreview: () => true });
    preview.db.prepare('UPDATE workbench_cards SET responsible_agent_id=NULL WHERE id=?').run(CARD_ID);
    await expect(preview.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID }))
      .rejects.toThrow('assignment-changed');
    expect(preview.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
  });

  it('allows Owner metadata-only preview for a claimed interrupted continuation only with its explicit mode', async () => {
    const continuation = fixture({ executionStatus: 'interrupted', ownerPreviewOnly: true,
      authorizeOwnerPreview: ({ forContinuation, handoffId }) => forContinuation === true && handoffId === HANDOFF_ID });
    continuation.db.prepare('INSERT INTO workbench_execution_queue VALUES(?,?)').run(HANDOFF_ID, 'claimed');
    expect(await continuation.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID, forContinuation: true }))
      .toEqual({ documents: [{ relativePath: ARCHIVE_PATH, bindingId: BINDING_ID }], truncated: false });
    expect(continuation.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
    await expect(continuation.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID }))
      .rejects.toThrow('handoff-not-live');
  });

  it('checks exact links, grant prefix and binding before and after archive reads', async () => {
    const { access, db, archiveWorkspace } = fixture();
    const token = await access.issue(HANDOFF_ID);
    expect((await access.read(token, { operation: 'archive', relativePath: ARCHIVE_PATH })).document.text).toContain('合成正文');
    expect(archiveWorkspace.readArchiveDocument).toHaveBeenCalledWith(ARCHIVE_PATH, null, BINDING_ID);
    await expect(access.read(token, { operation: 'archive', relativePath: '02-项目档案/合成项目/other.md' })).rejects.toThrow('link-required');
    const otherProjectPath = '02-项目档案/其他项目/说明.md';
    db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, otherProjectPath);
    await expect(access.read(token, { operation: 'archive', relativePath: otherProjectPath })).rejects.toThrow('grant-required');
    await expect(access.read(token, { operation: 'archive', relativePath: '04-推广/demo.md' })).rejects.toThrow('path-denied');

    archiveWorkspace.readArchiveDocument.mockImplementationOnce(async (relativePath) => {
      db.prepare('DELETE FROM archive_workspace_card_links WHERE card_id=? AND rel_path=?').run(CARD_ID, relativePath);
      return { relativePath, text: 'synthetic', truncated: false };
    });
    await expect(access.read(token, { operation: 'archive', relativePath: ARCHIVE_PATH })).rejects.toThrow('link-required');
    db.prepare('INSERT INTO archive_workspace_card_links VALUES(?,?)').run(CARD_ID, ARCHIVE_PATH);

    archiveWorkspace.readArchiveDocument.mockImplementationOnce(async (relativePath) => {
      archiveWorkspace.location.bindingId = 'binding-replaced';
      return { relativePath, text: 'synthetic', truncated: false };
    });
    await expect(access.read(token, { operation: 'archive', relativePath: ARCHIVE_PATH })).rejects.toThrow('grant-required');
  });

  it('rechecks token revocation after archive binding lookup and before physical read', async () => {
    const { access, archiveWorkspace } = fixture();
    const token = await access.issue(HANDOFF_ID);
    let release;
    archiveWorkspace.getArchiveLocation = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const reading = access.read(token, { operation: 'archive', relativePath: ARCHIVE_PATH });
    await Promise.resolve();
    expect(access.revoke(token)).toBe(true);
    release({ bindingId: BINDING_ID, identityValid: true });
    await expect(reading).rejects.toThrow('token-invalid');
    expect(archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
  });

  it('rejects write operations and inherited request fields', async () => {
    const { access } = fixture();
    const token = await access.issue(HANDOFF_ID);
    await expect(access.read(token, { operation: 'write', relativePath: ARCHIVE_PATH })).rejects.toThrow('operation-not-allowed');
    await expect(access.read(token, { operation: 'archive', relativePath: ARCHIVE_PATH, text: 'unauthorized write' })).rejects.toThrow('operation-not-allowed');
    const inherited = Object.create({ operation: 'card' });
    await expect(access.read(token, inherited)).rejects.toThrow('operation-not-allowed');
  });

  it('allows only an explicitly authorized same-project delegated child with its own archive grant', async () => {
    let dispatched = true;
    const { access, db } = fixture({ authorizeDelegatedRead: (binding) => dispatched && binding.handoffId === HANDOFF_ID });
    const delegatedId = 'agent-delegated';
    db.prepare('INSERT INTO agents VALUES(?,?,?,?,?,?)').run(delegatedId, 'Delegated Agent', 'Current workflow child', '合成项目', 'enabled', '执行者');
    const snapshot = JSON.parse(db.prepare('SELECT snapshot_json FROM workbench_handoffs WHERE id=?').get(HANDOFF_ID).snapshot_json);
    snapshot.agent = { id: delegatedId, name: 'Delegated Agent', description: 'Current workflow child', projectName: '合成项目' };
    db.prepare('UPDATE workbench_handoffs SET agent_id=?,snapshot_json=? WHERE id=?').run(delegatedId, JSON.stringify(snapshot), HANDOFF_ID);
    db.prepare('INSERT INTO workbench_agent_profiles VALUES(?,?)').run(delegatedId, JSON.stringify({ archiveGrants: [{ path: ARCHIVE_PATH, archiveBindingId: BINDING_ID, operations: ['read'] }] }));

    const token = await access.issue(HANDOFF_ID);
    const read = await access.read(token, { operation: 'archive', relativePath: ARCHIVE_PATH });
    expect(read.document.text).toContain('合成正文');
    dispatched = false;
    await expect(access.read(token, { operation: 'card' })).rejects.toThrow('assignment-changed');
  });

  it('allows a global Archive collaborator only with exact project task and live read grant', async () => {
    const preview = fixture({ executionStatus: 'pending', sessionId: null, requestId: null, ownerPreviewOnly: true,
      agentProjectName: null, responsibleAgentId: null, authorizeOwnerPreview: ({ projectName }) => projectName === '合成项目' });
    expect(await preview.access.previewArchiveDocuments({ handoffId: HANDOFF_ID, archiveBindingId: BINDING_ID }))
      .toEqual({ documents: [{ relativePath: ARCHIVE_PATH, bindingId: BINDING_ID }], truncated: false });
    expect(preview.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();

    let grantActive = true;
    const { access, db, archiveWorkspace } = fixture({
      agentProjectName: null,
      authorizeDelegatedRead: ({ handoffId, cardId, agentId, projectName, snapshot }) => grantActive
        && handoffId === HANDOFF_ID && cardId === CARD_ID && agentId === AGENT_ID
        && projectName === '合成项目' && snapshot.card.projectName === projectName,
    });
    db.prepare('UPDATE workbench_cards SET responsible_agent_id=NULL WHERE id=?').run(CARD_ID);
    const snapshot = JSON.parse(db.prepare('SELECT snapshot_json FROM workbench_handoffs WHERE id=?').get(HANDOFF_ID).snapshot_json);
    snapshot.card.responsibleAgentId = null;
    db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify(snapshot), HANDOFF_ID);
    const token = await access.issue(HANDOFF_ID);
    expect((await access.read(token, { operation: 'archive', relativePath: ARCHIVE_PATH })).document.text).toContain('合成正文');
    grantActive = false;
    await expect(access.read(token, { operation: 'archive', relativePath: ARCHIVE_PATH })).rejects.toThrow('assignment-changed');
    expect(archiveWorkspace.readArchiveDocument).toHaveBeenCalledTimes(1);
  });
});
