import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createNativeDshFileToolAccess } from '../src/host/native-dsh-file-tools.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';

const temporary = [];
async function fixture({ allowTool = () => true, authorizeTool = allowTool, role = null, sandbox = 'workspace-write' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-dsh-file-tools-'));
  temporary.push(root);
  await fs.writeFile(path.join(root, 'sample.txt'), 'synthetic');
  const sessionId = 'session-synthetic';
  const agent = { session: { id: sessionId } };
  const settings = { workspaceId: 'workspace-a', workspacePath: root, workspaceCanonicalPath: root,
    permissionPreset: sandbox, presetSpec: { sandbox, approval: 'ask' }, nativeAuthorizationId: 'grant-a' };
  const grant = { authorizationId: 'grant-a', employeeId: 'agent-a', allowDshFileTools: true, status: 'active', expiresAt: Date.now() + 60_000,
    ...(role ? { goalWorkflowStage: { role, fileTools: { version: 1, selection: {} } } } : {}) };
  const choice = { employeeId: 'agent-a', nativeAuthorizationId: 'grant-a', nativeSessionSettings: settings };
  const handoff = { id: 'task-a', agentId: 'agent-a', snapshot: { purpose: 'assigned' }, execution: { status: 'running', sessionId, requestId: 'request-a' } };
  const binding = { handoffId: handoff.id, requestId: 'request-a' };
  const store = {
    isWorkbenchSession: (id) => id === sessionId,
    getNativeModelRequestBinding: () => binding,
    getHandoff: () => handoff,
    getNativeTextAuthorization: () => grant,
    getManagedSessionExecutionChoice: () => choice,
  };
  const access = createNativeDshFileToolAccess({ store, agentRegistry: { get: () => agent },
    authorizeNativeTaskRequest: () => true, nativeSessionSettings: { verify: () => true },
    isNativeFileToolSummaryCurrent: ({ toolName }) => allowTool(toolName),
    authorizeNativeFileTool: async ({ toolName }) => authorizeTool(toolName),
    getWorkingDirectory: () => ({ ensure: async () => root, get: () => root }) });
  const exec = { name: 'read', agent, arguments: { file_path: 'sample.txt' } };
  return { access, exec, grant, settings, root };
}

afterEach(async () => {
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

describe('native DSH local text file tool access', () => {
  it('keeps a current result and consumes its preflight binding', async () => {
    const { access, exec } = await fixture();
    expect(await access.postExecute(exec)).toBeNull();
    expect(await access.preExecute(exec)).toBeNull();
    expect(access.allows(exec)).toBe(true);
    expect(await access.postExecute(exec)).toBeNull();
    expect(access.allows(exec)).toBe(false);
  });

  it.each(['revoked', 'expired', 'cancelled', 'closing'])('blocks a completed file result when %s after dispatch', async (change) => {
    const { access, exec, grant } = await fixture();
    const controller = new AbortController();
    exec.signal = controller.signal;
    expect(await access.preExecute(exec)).toBeNull();
    expect(access.allows(exec)).toBe(true);
    if (change === 'revoked') grant.revokedAt = Date.now();
    if (change === 'expired') grant.expiresAt = Date.now();
    if (change === 'cancelled') controller.abort();
    expect(await access.postExecute(exec, () => change === 'closing')).toMatchObject({
      kind: 'block', feedback: [{ type: 'text', text: expect.stringContaining('结果已拦截') }],
    });
    expect(access.allows(exec)).toBe(false);
  });

  it('blocks when the asynchronous route check no longer approves the same bound access', async () => {
    let routeValid = true;
    const { access, exec } = await fixture({ authorizeTool: () => routeValid });
    expect(await access.preExecute(exec)).toBeNull();
    expect(access.allows(exec)).toBe(true);
    routeValid = false;
    expect(await access.postExecute(exec)).toMatchObject({ kind: 'block' });
  });

  it('rechecks the current grant after the completion authorization read resolves', async () => {
    let complete;
    let hold = false;
    const { access, exec, grant } = await fixture({
      authorizeTool: () => hold ? new Promise((resolve) => { complete = resolve; }) : true,
    });
    expect(await access.preExecute(exec)).toBeNull();
    expect(access.allows(exec)).toBe(true);
    hold = true;
    const pending = access.postExecute(exec);
    grant.revokedAt = Date.now();
    complete(true);
    expect(await pending).toMatchObject({ kind: 'block' });
  });

  it('requires successful preflight and binds the guard to the exact current path and arguments', async () => {
    const { access, exec } = await fixture();
    expect(access.allows(exec)).toBe(false);
    expect(await access.preExecute(exec)).toBeNull();
    expect(access.allows(exec)).toBe(true);
    exec.arguments.file_path = '../outside.txt';
    expect(access.allows(exec)).toBe(false);
  });

  it('passes the actual file operation to the host role gate so reviewer write is denied', async () => {
    const { access, exec } = await fixture({ allowTool: (toolName) => toolName === 'read' });
    expect(await access.preExecute(exec)).toBeNull();
    expect(access.allows(exec)).toBe(true);
    const write = { ...exec, name: 'write', arguments: { file_path: 'sample.txt', content: 'synthetic edit' } };
    expect(await access.preExecute(write)).toEqual({ kind: 'deny', reason: 'native-dsh-file-tool-scope-denied' });
    expect(access.allows(write)).toBe(false);
  });

  it('enforces reviewer read-only and the selected read-only preset in the native file tool layer', async () => {
    const reviewer = await fixture({ role: 'reviewer' });
    expect(await reviewer.access.preExecute(reviewer.exec)).toBeNull();
    expect(reviewer.access.allows(reviewer.exec)).toBe(true);
    const reviewerWrite = { ...reviewer.exec, name: 'write', arguments: { file_path: 'sample.txt', content: 'synthetic' } };
    expect(await reviewer.access.preExecute(reviewerWrite)).toMatchObject({ kind: 'deny' });

    const executor = await fixture({ role: 'executor', sandbox: 'read-only' });
    expect(await executor.access.preExecute(executor.exec)).toBeNull();
    const executorWrite = { ...executor.exec, name: 'write', arguments: { file_path: 'sample.txt', content: 'synthetic' } };
    expect(await executor.access.preExecute(executorWrite)).toMatchObject({ kind: 'deny' });

    const manual = await fixture({ sandbox: 'read-only' });
    expect(await manual.access.preExecute(manual.exec)).toBeNull();
    expect(manual.access.allows(manual.exec)).toBe(true);
    for (const name of ['write', 'edit']) {
      const request = { ...manual.exec, name };
      expect(await manual.access.preExecute(request)).toMatchObject({ kind: 'deny' });
      expect(manual.access.allows(request)).toBe(false);
    }
  });

  it('limits a planned single-file executor to the named physical write target', async () => {
    const { access, exec, grant } = await fixture({ role: 'executor' });
    grant.goalWorkflowStage.onlyWriteFile = 'sample.txt';
    const write = { ...exec, name: 'write', arguments: { file_path: 'sample.txt', content: 'changed' } };
    const outside = { ...write, arguments: { ...write.arguments, file_path: 'other.txt' } };
    expect(await access.preExecute(write)).toBeNull();
    expect(access.allows(write)).toBe(true);
    expect(await access.preExecute(outside)).toMatchObject({ kind: 'deny' });
    expect(access.allows(outside)).toBe(false);
    grant.goalWorkflowStage.onlyWriteFile = 'another.txt';
    expect(access.allows(write)).toBe(false);
  });

  it('signs only the explicit preview digest into a real Native authorization row', async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-dsh-capability-grant-'));
    temporary.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    try {
      ensureDefaultOrganization(store);
      store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id, rel_path))');
      const card = store.saveCard({ title: 'Synthetic file capability card', projectName: 'Synthetic project' });
      const agent = await store.createAgent({ name: 'Synthetic file capability agent', projectName: 'Synthetic project' });
      store.saveCard({ ...card, responsibleAgentId: agent.id });
      const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic capability signature check', cardId: card.id, agentId: agent.id });
      const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: 'synthetic-provider', model: 'synthetic-model' });
      expect(preview.dshFileToolsAvailable).toBe(true);
      const issueInput = { handoffId: handoff.id, authorizationId: randomUUID(), provider: 'synthetic-provider', model: 'synthetic-model',
        modelSelection: preview.modelSelection, snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest,
        expiresAt: Date.now() + 60_000, maxModelRequests: 1, allowArchiveExcerpts: false, allowDshFileTools: true };
      expect(() => store.issueNativeTextAuthorization({ ...issueInput,
        expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: false }) }))
        .toThrow('native-text-authorization-binding-invalid');
      const grant = store.issueNativeTextAuthorization({ ...issueInput,
        expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: true }) });
      expect(grant.allowDshFileTools).toBe(true);
      expect(store.getNativeTextAuthorization(handoff.id).allowDshFileTools).toBe(true);
      store.queueHandoffExecution(handoff.id);
      expect(store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'queue' })).toMatchObject({
        authorizationId: grant.authorizationId, allowDshFileTools: true, authorizationVerified: true,
      });
      const legacyHandoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic legacy-default capability check', cardId: card.id, agentId: agent.id });
      const legacyPreview = store.previewNativeTextAuthorization({ handoffId: legacyHandoff.id,
        provider: 'synthetic-provider', model: 'synthetic-model' });
      const legacyGrant = store.issueNativeTextAuthorization({ handoffId: legacyHandoff.id, authorizationId: randomUUID(),
        provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: legacyPreview.modelSelection,
        snapshotDigest: legacyPreview.snapshotDigest, instructionsDigest: legacyPreview.instructionsDigest,
        expectedPreviewDigest: legacyPreview.previewDigest({ allowArchiveExcerpts: false }), expiresAt: Date.now() + 60_000,
        maxModelRequests: 1, allowArchiveExcerpts: false });
      expect(legacyGrant.allowDshFileTools).toBe(false);
    } finally { store.close(); }
  });

  it.each(['revocation', 'workspace change'])('denies if %s occurs while asynchronous path resolution is pending', async (change) => {
    const state = await fixture();
    let release;
    let entered;
    const waiting = new Promise((resolve) => { entered = resolve; });
    const candidate = path.join(state.root, 'sample.txt');
    const access = createNativeDshFileToolAccess({ store: {
      isWorkbenchSession: (id) => state.access && id === state.exec.agent.session.id,
      getNativeModelRequestBinding: () => ({ handoffId: 'task-a', requestId: 'request-a' }),
      getHandoff: () => ({ id: 'task-a', agentId: 'agent-a', snapshot: { purpose: 'assigned' }, execution: {
        status: 'running', sessionId: state.exec.agent.session.id, requestId: 'request-a' } }),
      getNativeTextAuthorization: () => state.grant,
      getManagedSessionExecutionChoice: () => ({ employeeId: 'agent-a', nativeAuthorizationId: 'grant-a', nativeSessionSettings: state.settings }),
    }, agentRegistry: { get: () => state.exec.agent }, authorizeNativeTaskRequest: () => true,
    nativeSessionSettings: { verify: () => true }, isNativeFileToolSummaryCurrent: ({ authorizationId }) => authorizationId === state.grant.authorizationId && !state.grant.revokedAt,
    authorizeNativeFileTool: async ({ authorizationId }) => authorizationId === state.grant.authorizationId && !state.grant.revokedAt,
    getWorkingDirectory: () => ({ ensure: async () => state.root, get: () => state.root }),
    resolvePhysicalPath: async (target) => {
      if (path.resolve(target) === candidate) {
        await new Promise((resolve) => { release = resolve; entered(); });
      }
      return path.resolve(target);
    } });
    const pending = access.preExecute(state.exec);
    await waiting;
    if (change === 'revocation') state.grant.revokedAt = Date.now();
    else state.settings.workspaceCanonicalPath = path.join(state.root, 'changed');
    release();
    await expect(pending).resolves.toEqual({ kind: 'deny', reason: 'native-dsh-file-tool-scope-denied' });
    expect(access.allows(state.exec)).toBe(false);
  });
});
