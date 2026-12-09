import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createArchiveRecoveryWorkspace } from '../src/host/archive-recovery-workspace.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_PROJECT_MANAGER_AGENT_ID } from '../src/shared/default-organization.mjs';
import { buildExecutionPrompt } from '../src/host/execution.mjs';
import { createUnassignedTargetHandoffService } from '../src/host/unassigned-target-handoff.mjs';
import { createVideoTaskWorkspace } from '../src/host/video-task-workspace.mjs';

it.each([false, true])('restores the original task only after local checkpoint verification (video: %s)', async operatingVideo => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-transfer-checkpoint-'));
  const sourceDir = path.join(root, 'source');
  const targetDir = path.join(root, 'target');
  const nextDir = path.join(root, 'next');
  const archive = path.join(root, 'archive');
  fs.mkdirSync(path.join(archive, '00-入口'), { recursive: true });
  const source = new WorkbenchStore(sourceDir);
  const target = new WorkbenchStore(targetDir);
  const next = new WorkbenchStore(nextDir);
  const resultFile = '00-入口/首段.md';
  const resultText = '已完成的隔离文字';
  const resultDigest = createHash('sha256').update(resultText).digest('hex');
  const blocker = '还需确认第二段的口径';
  fs.writeFileSync(path.join(archive, resultFile), resultText, 'utf8');
  let src, dst, nextRecovery;
  try {
    ensureDefaultOrganization(source);
    ensureDefaultOrganization(target);
    ensureDefaultOrganization(next);
    const sourceArchive = createArchiveWorkspace({ store: source, stateDir: sourceDir, discoveryRoots: [] });
    const targetArchive = createArchiveWorkspace({ store: target, stateDir: targetDir, discoveryRoots: [] });
    const a = await sourceArchive.bindArchiveLocation(archive);
    const b = await targetArchive.bindArchiveLocation(archive);
    const nextArchive = createArchiveWorkspace({ store: next, stateDir: nextDir, discoveryRoots: [] });
    const c = await nextArchive.bindArchiveLocation(archive);
    nextRecovery = createArchiveRecoveryWorkspace({ store: next, archiveWorkspace: nextArchive, requireOwner() {}, autoUpdate: false });
    src = createArchiveRecoveryWorkspace({ store: source, archiveWorkspace: sourceArchive, requireOwner() {}, autoUpdate: false });
    dst = createArchiveRecoveryWorkspace({ store: target, archiveWorkspace: targetArchive, requireOwner() {}, autoUpdate: false });
    const card = source.saveCard({ title: '合成迁移项目', projectName: '合成迁移项目', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
    const goal = operatingVideo ? '按已确认的 A 版交付' : '从合成资料第二段继续整理';
    const old = source.createHandoff({ requestId: randomUUID(), cardId: card.id, agentId: DEFAULT_PROJECT_MANAGER_AGENT_ID, goal });
    const videoWorkspace = (store, stateDir) => createVideoTaskWorkspace({ store, stateDir, isOwnerAction: () => true });
    if (operatingVideo) {
      createUnassignedTargetHandoffService(source);
      const target = source.saveUnassignedTarget({ requestId: randomUUID(), goal });
      const planner = source.createHandoff({ requestId: randomUUID(), cardId: card.id, agentId: DEFAULT_PROJECT_MANAGER_AGENT_ID, goal: '核对交付方案' });
      source.db.prepare('UPDATE workbench_unassigned_targets SET card_id=? WHERE id=?').run(card.id, target.id);
      source.db.prepare('INSERT INTO workbench_unassigned_target_handoffs VALUES(?,?,?)').run(target.id, old.id, old.createdAt);
      source.db.prepare(`INSERT INTO workbench_ceo_goal_plans(target_id,target_revision,handoff_id,clarification,scope_json,receipt_json)
        VALUES(?,0,?,'',?,?)`).run(target.id, planner.id, JSON.stringify({ operating: { capability: 'video', cardId: card.id } }),
          JSON.stringify({ cardId: card.id, handoffId: old.id }));
      const sourcePath = path.join(sourceDir, 'old-input.mp4');
      fs.writeFileSync(sourcePath, 'synthetic source', 'utf8');
      const video = videoWorkspace(source, sourceDir).actions;
      await video.prepareVideoTaskPaths({ handoffId: old.id, sourcePath, outputDirectory: sourceDir, confirmed: true });
      expect(await video.getVideoTaskState({ handoffId: old.id }))
        .toMatchObject({ authorization: { handoffId: old.id, readPaths: [sourcePath] } });
    }
    source.db.prepare('INSERT INTO workbench_agent_model_selections(agent_id,provider_id,model_id,updated_at) VALUES(?,?,?,?)')
      .run(DEFAULT_PROJECT_MANAGER_AGENT_ID, 'synthetic-provider-A', 'synthetic-model-A', new Date().toISOString());
    const sourceRoute = { handoffId: old.id, provider: 'synthetic-provider-A', model: 'synthetic-model-A' };
    const sourcePreview = source.previewNativeTextAuthorization(sourceRoute);
    const sourceGrant = source.issueNativeTextAuthorization({ ...sourceRoute, authorizationId: randomUUID(), modelSelection: sourcePreview.modelSelection,
      expectedPreviewDigest: sourcePreview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: sourcePreview.snapshotDigest,
      instructionsDigest: sourcePreview.instructionsDigest, expiresAt: Date.now() + 60000, maxModelRequests: 1, allowArchiveExcerpts: false });
    expect(source.getNativeTextAuthorization(old.id)).toMatchObject({ authorizationId: sourceGrant.authorizationId,
      provider: 'synthetic-provider-A', model: 'synthetic-model-A' });
    source.db.prepare(`UPDATE workbench_handoffs SET execution_status='interrupted',
      execution_session_id='source-session',execution_request_id='source-execution-request' WHERE id=?`).run(old.id);
    source.db.exec('CREATE TABLE IF NOT EXISTS workbench_context_governance(handoff_id TEXT PRIMARY KEY,version INTEGER,checkpoint_json TEXT,updated_at TEXT)');
    source.db.prepare('INSERT INTO workbench_context_governance(handoff_id,version,checkpoint_json,updated_at) VALUES(?,1,?,?)')
      .run(old.id, JSON.stringify({ stage: ' 已完成第一段 ', progress: '已保存第一段文字',
        nextStep: ' 从第二段继续 ', blockers: [blocker], evidenceRefs: [resultFile] }), old.createdAt);
    source.db.exec('CREATE TABLE IF NOT EXISTS workbench_workflow_delivery_snapshots(id TEXT PRIMARY KEY,source_handoff_id TEXT NOT NULL,binding_json TEXT NOT NULL,files_json TEXT NOT NULL) STRICT');
    source.db.prepare('INSERT INTO workbench_workflow_delivery_snapshots VALUES(?,?,?,?)').run(randomUUID(), old.id, '{}',
      JSON.stringify([{ path: resultFile, status: 'verified', digest: resultDigest }]));
    const unknown = source.createHandoff({ requestId: randomUUID(), cardId: card.id,
      agentId: DEFAULT_PROJECT_MANAGER_AGENT_ID, goal: '核实合成任务的未知结果' });
    source.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id='source-session-unknown' WHERE id=?")
      .run(unknown.id);
    const scopes = ['projects', 'tasks', 'agents'];
    const backed = await src.actions.backupArchiveRecovery({ bindingId: a.bindingId, scopes });
    await dst.actions.restoreArchiveRecovery({ bindingId: b.bindingId, scopes, mode: 'incremental', confirmed: true,
      fingerprint: backed.manifest.fingerprint });
    expect(target.getHandoff(old.id)).toBeNull();
    expect(target.getNativeTextAuthorization(old.id)).toBeNull();
    const unknownEvidence = await dst.actions.readArchiveRecoveryEvidenceTask({ bindingId: b.bindingId, taskId: unknown.id });
    expect(unknownEvidence).toMatchObject({ sourceStatus: 'running', continuationReady: false });
    await expect(dst.actions.prepareArchiveRecoveryTaskContinuation({ bindingId: b.bindingId, taskId: unknown.id,
      sourceBindingId: unknownEvidence.sourceBindingId, sourceManifestDigest: unknownEvidence.sourceManifestDigest,
      expectedEvidenceDigest: unknownEvidence.evidenceDigest, sourceStoppedConfirmed: true })).rejects.toThrow('recovery-task-continuation-evidence-incomplete');
    expect(target.getHandoff(unknown.id)).toBeNull();
    expect(target.getNativeTextAuthorization(unknown.id)).toBeNull();
    const pending = await dst.actions.readArchiveRecoveryEvidenceTask({ bindingId: b.bindingId, taskId: old.id });
    expect(pending.sourceEvidence.operatingVideo).toBe(operatingVideo ? true : undefined);
    expect(JSON.stringify(pending)).not.toContain('old-input.mp4');
    const input = { bindingId: b.bindingId, taskId: old.id, sourceBindingId: pending.sourceBindingId,
      sourceManifestDigest: pending.sourceManifestDigest, expectedEvidenceDigest: pending.evidenceDigest };
    await expect(dst.actions.prepareArchiveRecoveryTaskContinuation(input)).rejects.toThrow();
    fs.writeFileSync(path.join(archive, resultFile), '核对后被替换的合成文字', 'utf8');
    await expect(dst.actions.prepareArchiveRecoveryTaskContinuation({ ...input, sourceStoppedConfirmed: true }))
      .rejects.toThrow('recovery-task-continuation-evidence-incomplete');
    expect(target.getHandoff(old.id)).toBeNull();
    fs.writeFileSync(path.join(archive, resultFile), resultText, 'utf8');
    const fresh = await dst.actions.prepareArchiveRecoveryTaskContinuation({ ...input, sourceStoppedConfirmed: true });
    expect(fresh).toMatchObject({ id: old.id, cardId: card.id, createdAt: old.createdAt,
      execution: { queue: null, status: 'pending', requestId: null, sessionId: null } });
    expect(fresh.requestId).not.toBe(old.requestId);
    expect(target.getNativeTextAuthorization(old.id)).toBeNull();
    const checkpoint = { stage: '已完成第一段', progress: '已保存第一段文字', nextStep: '从第二段继续',
      blockers: [blocker], verifiedReferences: [{ path: resultFile, digest: resultDigest }] };
    expect(fresh.snapshot.archiveRecovery.checkpoint).toEqual(checkpoint);
    expect(fresh.snapshot.archiveRecovery.operatingVideo).toBe(operatingVideo ? true : undefined);
    if (operatingVideo) {
      const video = videoWorkspace(target, targetDir).actions;
      expect(await video.getVideoTaskState({ handoffId: old.id }))
        .toMatchObject({ handoffId: old.id, authorization: null, artifacts: [] });
      const sourcePath = path.join(targetDir, 'current-input.mp4');
      fs.writeFileSync(sourcePath, 'synthetic target input', 'utf8');
      const scope = { handoffId: old.id, sourcePath, outputDirectory: targetDir };
      await expect(video.prepareVideoTaskPaths(scope)).rejects.toThrow('video-task-scope-confirmation-required');
      expect(await video.prepareVideoTaskPaths({ ...scope, confirmed: true }))
        .toMatchObject({ handoffId: old.id, cardId: card.id, status: 'approved' });
      expect(target.getHandoff(old.id).execution.queue).toBeNull();
    }
    const prompt = buildExecutionPrompt(fresh.snapshot);
    expect(prompt).toContain(JSON.stringify(checkpoint));
    expect(prompt).not.toContain(resultText);
    expect((await dst.actions.prepareArchiveRecoveryTaskContinuation({ ...input, sourceStoppedConfirmed: true })).requestId).toBe(fresh.requestId);
    expect(target.db.prepare('SELECT count(*) AS count FROM workbench_handoffs WHERE id=?').get(old.id).count).toBe(1);

    target.db.prepare("UPDATE workbench_handoffs SET execution_status='interrupted' WHERE id=?").run(old.id);
    const reExported = await dst.actions.backupArchiveRecovery({ bindingId: b.bindingId, scopes, fingerprint: backed.manifest.fingerprint });
    await nextRecovery.actions.restoreArchiveRecovery({ bindingId: c.bindingId, scopes, mode: 'incremental', confirmed: true,
      fingerprint: reExported.manifest.fingerprint });
    const reImported = await nextRecovery.actions.listArchiveRecoveryEvidence({ bindingId: c.bindingId });
    const newest = reImported.tasks.find(task => task.id === old.id && task.sourceManifestDigest === reExported.manifest.fingerprint);
    const reimportInput = { bindingId: c.bindingId, taskId: old.id, sourceBindingId: newest.sourceBindingId,
      sourceManifestDigest: newest.sourceManifestDigest, expectedEvidenceDigest: newest.evidenceDigest, sourceStoppedConfirmed: true };
    const continuedEvidence = await nextRecovery.actions.readArchiveRecoveryEvidenceTask(reimportInput);
    expect(continuedEvidence).toMatchObject({ continuationReady: true, referenceChecks: [{ path: resultFile, verified: true }],
      sourceEvidence: { checkpoint: { stage: '已完成第一段', nextStep: '从第二段继续' } } });
    expect(await nextRecovery.actions.prepareArchiveRecoveryTaskContinuation(reimportInput))
      .toMatchObject({ id: old.id, snapshot: { archiveRecovery: { checkpoint } } });
    expect(next.getNativeTextAuthorization(old.id)).toBeNull();
    expect(next.getHandoff(old.id).snapshot.archiveRecovery.operatingVideo).toBe(operatingVideo ? true : undefined);
    if (operatingVideo) {
      expect(await videoWorkspace(next, nextDir).actions.getVideoTaskState({ handoffId: old.id }))
        .toMatchObject({ handoffId: old.id, authorization: null, artifacts: [] });
      return;
    }

    // A restored model preference conveys no runtime authorization. Start the recovered task with a fresh local selection and grant.
    const recoveredAgentId = next.getCard(card.id).responsibleAgentId;
    expect(next.db.prepare('SELECT provider_id,model_id FROM workbench_agent_model_selections WHERE agent_id=?').get(recoveredAgentId))
      .toMatchObject({ provider_id: 'synthetic-provider-A', model_id: 'synthetic-model-A' });
    next.db.prepare('UPDATE workbench_agent_model_selections SET provider_id=?,model_id=?,updated_at=? WHERE agent_id=?')
      .run('synthetic-provider-B', 'synthetic-model-B', new Date().toISOString(), recoveredAgentId);
    const nextRoute = { handoffId: old.id, provider: 'synthetic-provider-B', model: 'synthetic-model-B' };
    const nextPreview = next.previewNativeTextAuthorization(nextRoute);
    expect(nextPreview.modelSelection).toMatchObject({ selection: { provider: 'synthetic-provider-B', model: 'synthetic-model-B' } });
    const freshGrant = { ...nextRoute, authorizationId: randomUUID(), modelSelection: nextPreview.modelSelection,
      expectedPreviewDigest: nextPreview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: nextPreview.snapshotDigest,
      instructionsDigest: nextPreview.instructionsDigest, expiresAt: Date.now() + 60000, maxModelRequests: 1, allowArchiveExcerpts: false };
    expect(next.issueNativeTextAuthorization(freshGrant)).toMatchObject({ provider: 'synthetic-provider-B', model: 'synthetic-model-B' });
    next.queueHandoffExecution(old.id);
    const started = next.claimNextQueuedExecution('fresh-request-B', 'fresh-session-B', old.id);
    expect(started).toMatchObject({ id: old.id, execution: { requestId: 'fresh-request-B', sessionId: 'fresh-session-B' } });
    expect(started.execution.sessionId).not.toBe('source-session');
    expect(started.requestId).not.toBe(old.requestId);
  } finally {
    await src?.close(); await dst?.close(); await nextRecovery?.close();
    source.close(); target.close(); next.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('recovers a provably unstarted assignment while leaving queued and unknown tasks as evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-unstarted-archive-'));
  const source = new WorkbenchStore(path.join(root, 'source'));
  const target = new WorkbenchStore(path.join(root, 'target'));
  const nextStore = new WorkbenchStore(path.join(root, 'next'));
  const archive = path.join(root, 'archive');
  fs.mkdirSync(path.join(archive, '00-入口'), { recursive: true });
  const recoveryFor = async (store, name) => {
    ensureDefaultOrganization(store);
    const archiveWorkspace = createArchiveWorkspace({ store, stateDir: path.join(root, name), discoveryRoots: [] });
    const { bindingId } = await archiveWorkspace.bindArchiveLocation(archive);
    const workspace = createArchiveRecoveryWorkspace({ store, archiveWorkspace, requireOwner() {}, autoUpdate: false });
    return { bindingId, ...workspace };
  };
  let a, b;
  try {
    a = await recoveryFor(source, 'source');
    b = await recoveryFor(target, 'target');
    const card = source.saveCard({ title: '合成项目', projectName: '合成项目', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
    const add = goal => source.createHandoff({ requestId: randomUUID(), cardId: card.id, agentId: DEFAULT_PROJECT_MANAGER_AGENT_ID, goal });
    const draft = add('整理合成资料的第一部分');
    const queued = add('整理合成资料的第二部分');
    const unclear = add('核对已有合成结果');
    source.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES(?,'queued',?)").run(queued.id, queued.createdAt);
    source.db.prepare('UPDATE workbench_handoffs SET execution_prompt_intent_at=? WHERE id=?').run(unclear.createdAt, unclear.id);
    const scopes = ['projects', 'tasks', 'agents'];
    const { manifest } = await a.actions.backupArchiveRecovery({ bindingId: a.bindingId, scopes });
    const restore = { bindingId: b.bindingId, scopes, mode: 'incremental', confirmed: true, fingerprint: manifest.fingerprint };
    await b.actions.restoreArchiveRecovery(restore);
    expect((await b.actions.restoreArchiveRecovery(restore)).imported).toBe(0);
    const read = task => b.actions.readArchiveRecoveryEvidenceTask({ bindingId: b.bindingId, taskId: task.id });
    const unstarted = await read(draft);
    expect(unstarted).toMatchObject({ sourceStatus: 'pending', continuationReady: true,
      sourceEvidence: { sourceState: { kind: 'unstarted', status: 'pending', agentId: draft.agentId } } });
    for (const task of [queued, unclear]) {
      expect(await read(task)).toMatchObject({ sourceStatus: 'unknown', continuationReady: false });
      expect(target.getHandoff(task.id)).toBeNull();
    }
    const input = { bindingId: b.bindingId, taskId: draft.id, sourceBindingId: unstarted.sourceBindingId,
      sourceManifestDigest: unstarted.sourceManifestDigest, expectedEvidenceDigest: unstarted.evidenceDigest };
    await expect(b.actions.prepareArchiveRecoveryTaskContinuation(input)).rejects.toThrow('recovery-task-continuation-confirmation-required');
    expect(target.getHandoff(draft.id)).toBeNull();
    const other = await target.createAgent({ name: '合成替换负责人' });
    const recoveredCard = target.getCard(card.id);
    target.saveCard({ ...recoveredCard, responsibleAgentId: other.id });
    expect((await read(draft)).continuationBlockers).toContain('本机项目的当前负责人与来源交办不一致');
    await expect(b.actions.prepareArchiveRecoveryTaskContinuation({ ...input, sourceStoppedConfirmed: true }))
      .rejects.toThrow('recovery-task-continuation-evidence-incomplete');
    target.saveCard(recoveredCard);
    const restored = await b.actions.prepareArchiveRecoveryTaskContinuation({ ...input, sourceStoppedConfirmed: true });
    expect(restored).toMatchObject({ id: draft.id, cardId: card.id, agentId: draft.agentId, createdAt: draft.createdAt,
      snapshot: { archiveRecovery: { unstarted: true, checkpoint: { stage: '待启动' } } },
      execution: { status: 'pending', queue: null, requestId: null, sessionId: null } });
    expect(target.getNativeTextAuthorization(draft.id)).toBeNull();
    expect(() => target.queueHandoffExecution(draft.id)).toThrow('archive-recovery-text-scope-required');
    expect(await b.actions.prepareArchiveRecoveryTaskContinuation({ ...input, sourceStoppedConfirmed: true })).toEqual(restored);
    expect(target.db.prepare('SELECT count(*) AS count FROM workbench_handoffs WHERE id=?').get(draft.id).count).toBe(1);
    const reExport = await b.actions.backupArchiveRecovery({ bindingId: b.bindingId, scopes, fingerprint: manifest.fingerprint });
    const next = await recoveryFor(nextStore, 'next');
    try {
      await next.actions.restoreArchiveRecovery({ ...restore, bindingId: next.bindingId, fingerprint: reExport.manifest.fingerprint });
      const all = await next.actions.listArchiveRecoveryEvidence({ bindingId: next.bindingId });
      const current = all.tasks.find(task => task.id === draft.id && task.sourceManifestDigest === reExport.manifest.fingerprint);
      expect(current).toMatchObject({ sourceStatus: 'pending', sourceEvidence: { sourceState: { kind: 'unstarted' } } });
    } finally {
      await next.close();
    }
  } finally {
    await a?.close(); await b?.close();
    source.close(); target.close(); nextStore.close();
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
