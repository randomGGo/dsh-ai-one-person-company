import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createArchiveRecoveryWorkspace } from '../src/host/archive-recovery-workspace.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_PROJECT_MANAGER_AGENT_ID } from '../src/shared/default-organization.mjs';
import { buildExecutionPrompt } from '../src/host/execution.mjs';

it('opens the original task from a migrated archive only after the local Owner verifies the source checkpoint', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-transfer-checkpoint-'));
  const sourceDir = path.join(root, 'source');
  const targetDir = path.join(root, 'target');
  const archive = path.join(root, 'archive');
  fs.mkdirSync(path.join(archive, '00-入口'), { recursive: true });
  const source = new WorkbenchStore(sourceDir);
  const target = new WorkbenchStore(targetDir);
  let src, dst;
  try {
    ensureDefaultOrganization(source);
    ensureDefaultOrganization(target);
    const sourceArchive = createArchiveWorkspace({ store: source, stateDir: sourceDir, discoveryRoots: [] });
    const targetArchive = createArchiveWorkspace({ store: target, stateDir: targetDir, discoveryRoots: [] });
    const a = await sourceArchive.bindArchiveLocation(archive);
    const b = await targetArchive.bindArchiveLocation(archive);
    src = createArchiveRecoveryWorkspace({ store: source, archiveWorkspace: sourceArchive, requireOwner() {}, autoUpdate: false });
    dst = createArchiveRecoveryWorkspace({ store: target, archiveWorkspace: targetArchive, requireOwner() {}, autoUpdate: false });
    const card = source.saveCard({ title: '合成迁移项目', projectName: '合成迁移项目', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
    const old = source.createHandoff({ requestId: randomUUID(), cardId: card.id, agentId: DEFAULT_PROJECT_MANAGER_AGENT_ID, goal: '从合成资料第二段继续整理' });
    source.db.prepare(`UPDATE workbench_handoffs SET execution_status='interrupted',
      execution_session_id='source-session',execution_request_id='source-execution-request' WHERE id=?`).run(old.id);
    source.db.exec('CREATE TABLE IF NOT EXISTS workbench_context_governance(handoff_id TEXT PRIMARY KEY,version INTEGER,checkpoint_json TEXT,updated_at TEXT)');
    source.db.prepare('INSERT INTO workbench_context_governance(handoff_id,version,checkpoint_json,updated_at) VALUES(?,1,?,?)')
      .run(old.id, JSON.stringify({ stage: ' 已完成第一段 ', progress: '已保存第一段文字', nextStep: ' 从第二段继续 ' }), old.createdAt);
    const scopes = ['projects', 'tasks'];
    const backed = await src.actions.backupArchiveRecovery({ bindingId: a.bindingId, scopes });
    await dst.actions.restoreArchiveRecovery({ bindingId: b.bindingId, scopes, mode: 'incremental', confirmed: true,
      fingerprint: backed.manifest.fingerprint });
    expect(target.getHandoff(old.id)).toBeNull();
    const pending = await dst.actions.readArchiveRecoveryEvidenceTask({ bindingId: b.bindingId, taskId: old.id });
    const input = { bindingId: b.bindingId, taskId: old.id, sourceBindingId: pending.sourceBindingId,
      sourceManifestDigest: pending.sourceManifestDigest, expectedEvidenceDigest: pending.evidenceDigest };
    await expect(dst.actions.prepareArchiveRecoveryTaskContinuation(input)).rejects.toThrow();
    const fresh = await dst.actions.prepareArchiveRecoveryTaskContinuation({ ...input, sourceStoppedConfirmed: true });
    expect(fresh).toMatchObject({ id: old.id, cardId: card.id, createdAt: old.createdAt,
      execution: { queue: null, status: 'pending', requestId: null, sessionId: null } });
    expect(fresh.requestId).not.toBe(old.requestId);
    expect(target.getNativeTextAuthorization(old.id)).toBeNull();
    expect(fresh.snapshot.archiveRecovery.checkpoint).toMatchObject({ stage: '已完成第一段', nextStep: '从第二段继续' });
    expect(buildExecutionPrompt(fresh.snapshot)).toContain('从第二段继续');
    expect((await dst.actions.prepareArchiveRecoveryTaskContinuation({ ...input, sourceStoppedConfirmed: true })).requestId).toBe(fresh.requestId);
    expect(target.db.prepare('SELECT count(*) AS count FROM workbench_handoffs WHERE id=?').get(old.id).count).toBe(1);
  } finally {
    await src?.close(); await dst?.close();
    source.close(); target.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('pins an archive recovery handoff to one original ID while new local authorization and start remain explicit', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-archive-continued-task-'));
  const store = new WorkbenchStore(root);
  try {
    createArchiveWorkspace({ store, stateDir: root, discoveryRoots: [] });
    const agent = await store.createAgent({ name: '合成恢复负责人' });
    const card = store.saveCard({ title: '恢复项目', projectName: '恢复项目', responsibleAgentId: agent.id });
    const input = { originalTaskId: randomUUID(), cardId: card.id, agentId: agent.id, goal: '整理合成资料',
      sourceBindingId: 'synthetic-source', sourceManifestDigest: 'a'.repeat(64), evidenceDigest: 'b'.repeat(64),
      createdAt: '2026-12-08T12:00:00.000Z',
      checkpoint: { stage: '已核对输入', progress: '已整理第一批材料', nextStep: '从第二批材料开始' } };
    const restored = store.restoreArchiveHandoff(input);
    expect(restored).toMatchObject({ id: input.originalTaskId, createdAt: input.createdAt,
      execution: { status: 'pending', requestId: null, sessionId: null, queue: null },
      snapshot: { archiveRecovery: { sourceBindingId: input.sourceBindingId, evidenceDigest: input.evidenceDigest } } });
    expect(store.restoreArchiveHandoff(input).requestId).toBe(restored.requestId);
    expect(() => store.restoreArchiveHandoff({ ...input, evidenceDigest: 'c'.repeat(64) })).toThrow('archive-recovery-local-task-conflict');
    expect(() => store.queueHandoffExecution(restored.id)).toThrow('archive-recovery-text-scope-required');
    expect(store.getNativeTextAuthorization(restored.id)).toBeNull();
    expect(buildExecutionPrompt(restored.snapshot)).toContain(input.checkpoint.nextStep);
    const local = store.createHandoff({ requestId: randomUUID(), cardId: card.id, agentId: agent.id, goal: input.goal });
    expect(() => store.restoreArchiveHandoff({ ...input, originalTaskId: local.id })).toThrow('archive-recovery-local-task-conflict');

    store.db.prepare('INSERT INTO workbench_agent_model_selections(agent_id,provider_id,model_id,updated_at) VALUES(?,?,?,?)')
      .run(agent.id, 'synthetic-new-provider', 'synthetic-new-model', new Date().toISOString());
    const route = { handoffId: restored.id, provider: 'synthetic-new-provider', model: 'synthetic-new-model' };
    const preview = store.previewNativeTextAuthorization(route);
    expect(preview.dshFileToolsAvailable).toBe(false);
    const grant = { ...route, authorizationId: randomUUID(), modelSelection: preview.modelSelection,
      expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: preview.snapshotDigest,
      instructionsDigest: preview.instructionsDigest, expiresAt: Date.now() + 60000, maxModelRequests: 1, allowArchiveExcerpts: false };
    expect(() => store.issueNativeTextAuthorization({ ...grant, allowArchiveExcerpts: true })).toThrow('archive-recovery-text-scope-required');
    expect(store.issueNativeTextAuthorization(grant)).toMatchObject({ model: route.model });
    expect(store.getHandoff(restored.id).execution.queue).toBeNull();

    store.queueHandoffExecution(restored.id);
    expect(store.claimNextQueuedExecution('fresh-local-request', 'fresh-local-session')).toMatchObject({ id: input.originalTaskId });
    expect(store.restoreArchiveHandoff(input).id).toBe(restored.id);
    expect(store.claimNextQueuedExecution('duplicate-request', 'duplicate-session')).toBeNull();
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});