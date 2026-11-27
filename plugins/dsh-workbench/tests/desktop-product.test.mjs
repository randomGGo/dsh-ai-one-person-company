import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { ensureCompanyRoles, PREVIEW_HR_AGENT_ID, PREVIEW_TASK_WORKFLOW_AGENT_ID } from '../src/host/preview-company-roles.mjs';
import { createDesktopProduct, invokeDesktopProductAction } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createTaskContinuationService } from '../src/host/task-continuation.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { applyAgentProfileVersionToDraft } from '../src/client/agent-management.mjs';

const stores = [];
const directories = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-product-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('DSH desktop product actions', () => {
  it('keeps the legacy strong capability and gates cooperative grant preparation to POSIX', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const product = await createDesktopProduct({ store, stateDir });
    try {
      expect(product.capabilities.archiveWriteCapability.available).toBe(process.platform === 'win32');
      expect(product.capabilities.archiveWriteCapability.strong.available).toBe(process.platform === 'win32');
      expect(product.capabilities.archiveWriteCapability.cooperative.canPreflight).toBe(['linux', 'darwin'].includes(process.platform));
      if (process.platform === 'win32') {
        await expect(product.invokeOwnerAction('prepareArchiveMaintenanceWriteGrant', [{ id: randomUUID(),
          assurance: 'cooperative', confirmed: true }])).rejects.toThrow('archive-routine-owner-authorization-required');
      }
    } finally {
      await product.close();
    }
  });

  it('routes the optional native archive picker through the desktop product without binding its selection', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-native-picker-'));
    directories.push(archiveRoot);
    const product = await createDesktopProduct({ store, stateDir });
    const picker = { capability: () => ({ kind: 'native', pick: async () => archiveRoot }) };
    try {
      expect(await invokeDesktopProductAction(product.actions, { method: 'getArchiveOverview', args: [] }))
        .toMatchObject({ directoryPickerAvailable: false });
      product.setArchiveDirectoryPicker(picker);
      expect(await invokeDesktopProductAction(product.actions, { method: 'getArchiveOverview', args: [] }))
        .toMatchObject({ directoryPickerAvailable: true });
      await expect(invokeDesktopProductAction(product.actions, { method: 'chooseArchiveDirectory', args: [] })).resolves.toBe(archiveRoot);
      await expect(product.archiveWorkspace.getArchiveLocation()).resolves.toMatchObject({ root: null });
      product.setArchiveDirectoryPicker(null);
      expect(await invokeDesktopProductAction(product.actions, { method: 'getArchiveOverview', args: [] }))
        .toMatchObject({ directoryPickerAvailable: false });
      await expect(invokeDesktopProductAction(product.actions, { method: 'chooseArchiveDirectory', args: [] }))
        .rejects.toThrow('archive-folder-picker-unavailable');
    } finally {
      await product.close();
    }
  });

  it('exposes the local document library only through the Owner product-action bridge', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const product = await createDesktopProduct({ store, stateDir });
    const Base = class { constructor(ctx) { this.ctx = ctx; } };
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);
    try {
      const input = { name: 'selected.txt', lastModified: 1, base64: Buffer.from('Synthetic owner bridge document').toString('base64'), operationId: '12345678-1234-1234-1234-123456789abc' };
      const preview = await owner.invokeProductAction({ method: 'previewImportedDocument', args: [input] });
      expect(preview.value.text).toContain('Synthetic owner bridge document');
      expect((await owner.invokeProductAction({ method: 'cancelImportedDocumentPreview', args: ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'] })).value).toBe(false);
      await expect(owner.invokeProductAction({ method: 'previewImportedDocument', args: [{ ...input, unexpected: true }] })).rejects.toThrow('import-preview');
      await expect(owner.invokeProductAction({ method: 'previewImportedDocument', args: [{ name: 'bad.pdf', lastModified: 1, base64: Buffer.from('%PDF-').toString('base64'), pdfOcrMode: 'automatic' }] })).rejects.toThrow('import-preview');
      await expect(guest.invokeProductAction({ method: 'cancelImportedDocumentPreview', args: ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'] })).rejects.toThrow('owner-required');
      await expect(guest.invokeProductAction({ method: 'listImportedDocuments', args: [] })).rejects.toThrow('owner-required');
      await expect(guest.invokeProductAction({ method: 'configureImportedDocumentOcr', args: [{ language: 'eng', tessdataDir: null }] })).rejects.toThrow('owner-required');
      await expect(owner.invokeProductAction({ method: 'configureImportedDocumentOcr', args: [{ language: 'eng', tessdataDir: null, extra: true }] })).rejects.toThrow('import-ocr-settings');
      await expect(owner.invokeProductAction({ method: 'configureImportedDocumentOcr', args: [{ language: 'chi_sim', tessdataDir: 'not-absolute' }] })).rejects.toThrow('import-ocr-settings');
      await expect(owner.invokeProductAction({ method: 'configureImportedDocumentOcr', args: [{ language: 'eng', tessdataDir: null }] }))
        .resolves.toMatchObject({ value: { ocrLanguage: 'eng', ocrLanguageSource: 'owner' } });
      await expect(owner.invokeProductAction({ method: 'confirmImportedDocument', args: [preview.value.token] })).rejects.toThrow('import-preview-not-found');
      await expect(owner.invokeProductAction({ method: 'getImportedDocumentLibrary', args: [] })).resolves.toMatchObject({ value: { ocrLanguage: 'eng', ocrLanguageSource: 'owner' } });
      expect(fs.existsSync(path.join(stateDir, 'imported-documents'))).toBe(false);
      const freshPreview = await owner.invokeProductAction({ method: 'previewImportedDocument', args: [input] });
      const saved = await owner.invokeProductAction({ method: 'confirmImportedDocument', args: [freshPreview.value.token] });
      const read = await owner.invokeProductAction({ method: 'readImportedDocument', args: [saved.value.id] });
      expect(read.value.text).toContain('Synthetic owner bridge document');
      expect(read.value.sha256).toBe(freshPreview.value.sha256);
      expect((await owner.invokeProductAction({ method: 'searchImportedDocuments', args: ['owner bridge'] })).value).toHaveLength(1);
      expect(fs.readdirSync(stateDir)).toContain('imported-documents');
    } finally {
      await product.close();
    }
  });

  it('exposes only the Owner local snapshot and rejects the retired legacy actions', async () => {
    const store = openStore();
    const product = await createDesktopProduct({ store, stateDir: path.dirname(store.databasePath) });
    const Base = class { constructor(ctx) { this.ctx = ctx; } };
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);
    try {
      expect((await owner.invokeProductAction({ method: 'getMobileSharingPreview', args: [] })).value)
        .toMatchObject({ mode: 'local-preview-only', snapshot: { tasks: [] }, coverage: { limit: 100, hasMore: false } });
      await expect(guest.invokeProductAction({ method: 'getMobileSharingPreview', args: [] })).rejects.toThrow('owner-required');
      await expect(owner.invokeProductAction({ method: 'getMobileSharingPreview', args: [{}] })).rejects.toThrow('invalid-mobile-sharing-preview-request');
      expect(() => product.actions.getMobileSharingPreview()).toThrow('mobile-sharing-preview-owner-required');
      expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'workbench_mobile_%'").all()).toEqual([]);
      for (const method of ['getMobileDeviceManagement', 'revokeMobileDevice', 'configureMobileSharing',
        'startMobileSharing', 'stopMobileSharing', 'issueMobilePairingCode']) {
        await expect(owner.invokeProductAction({ method, args: [] })).rejects.toThrow('unknown-product-action');
      }
    } finally { await product.close(); }
  });

  it('saves a new target through Remote into one pending CEO attribution task without starting it', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const product = await createDesktopProduct({ store, stateDir });
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } },
      sessionController: { promptCount: 0 } }, store, {}, product);
    try {
      const input = { requestId: randomUUID(), goal: '归档一个全新的产品反馈入口，不按卡片标题推断归属。' };
      const first = await owner.saveUnassignedTarget(input);
      expect(first).toMatchObject({ status: 'pending_attribution', cardId: null, attributionQuestion: null,
        attributionHandoffStatus: 'pending', attributionHandoffId: expect.any(String) });
      expect(first).not.toHaveProperty('teamFormation');
      expect(await owner.saveUnassignedTarget(input)).toMatchObject({ id: first.id, attributionHandoffId: first.attributionHandoffId });
      expect(store.getHandoff(first.attributionHandoffId)).toMatchObject({ agentId: DEFAULT_CEO_AGENT_ID,
        execution: { status: 'pending', queue: null } });
      expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_unassigned_target_attribution_handoffs').get().count)).toBe(1);
      expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count)).toBe(0);
      expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_native_text_authorizations').get().count)).toBe(0);

      const question = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '保留原有待澄清目标' });
      store.db.prepare('UPDATE workbench_unassigned_targets SET attribution_question=? WHERE id=?').run('旧问题保留', question.id);
      const preservedQuestion = await owner.saveUnassignedTarget({ requestId: question.requestId, goal: question.goal });
      expect(preservedQuestion.attributionHandoffId).toBeNull();
      expect(store.getUnassignedTarget(question.id).attributionQuestion).toBe('旧问题保留');

      const associated = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '保留手动已关联目标' });
      const card = store.saveCard({ title: '已显式选择的目标卡', projectName: '合成项目' });
      store.updateUnassignedTargetCard({ targetId: associated.id, cardId: card.id, expectedCardId: null });
      const preservedAssociation = await owner.saveUnassignedTarget({ requestId: associated.requestId, goal: associated.goal });
      expect(preservedAssociation).toMatchObject({ cardId: card.id });
      expect(preservedAssociation.attributionHandoffId).toBeNull();
      expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_unassigned_target_attribution_handoffs').get().count)).toBe(1);
    } finally {
      await product.close();
    }
  });

  it('exposes profile history only through authenticated Owner product actions', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const agent = await store.createAgent({ name: '历史权限 Agent', instructions: '合成版本指令' });
    const product = await createDesktopProduct({ store, stateDir });
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);
    try {
      const listed = await owner.invokeProductAction({ method: 'listAgentProfileVersions', args: [agent.id] });
      expect(listed.value).toHaveLength(1);
      expect(listed.value[0]).toMatchObject({ versionNumber: 1, name: '历史权限 Agent' });
      const read = await owner.invokeProductAction({ method: 'getAgentProfileVersion', args: [{ agentId: agent.id, versionId: listed.value[0].versionId }] });
      expect(read.value).toMatchObject({ agentId: agent.id, instructions: '合成版本指令' });
      await expect(guest.invokeProductAction({ method: 'listAgentProfileVersions', args: [agent.id] })).rejects.toThrow('owner-required');
      await expect(guest.invokeProductAction({ method: 'getAgentProfileVersion', args: [{ agentId: agent.id, versionId: listed.value[0].versionId }] })).rejects.toThrow('owner-required');
    } finally { await product.close(); }
  });

  it('routes semantic cancellation through Owner context on the renderer and browser bridge', async () => {
    const store = openStore();
    const product = await createDesktopProduct({ store, stateDir: path.dirname(store.databasePath) });
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);
    try {
      expect(() => product.actions.cancelSemanticOperation()).toThrow('semantic-owner-required');
      await expect(owner.invokeProductAction({ method: 'cancelSemanticOperation', args: [] })).resolves.toMatchObject({ value: { cancelled: false } });
      await expect(owner.invokeBrowserBridge('cancelSemanticOperation', [])).resolves.toMatchObject({ cancelled: false });
      await expect(guest.invokeProductAction({ method: 'cancelSemanticOperation', args: [] })).rejects.toThrow('owner-required');
    } finally { await product.close(); }
  });

  it('routes continuation through authenticated Owner actions and keeps it outside the browser bridge', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const card = store.saveCard({ title: '合成续作卡片', projectName: '合成项目', description: '' });
    const agent = await store.createAgent({ name: '续作员工' });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '核验 Owner action wiring', cardId: card.id, agentId: agent.id });
    const sessionController = { async *follow() {}, async page() { return { records: [], hasMore: false }; } };
    const agentRegistry = { get: () => null };
    const product = await createDesktopProduct({ store, stateDir, sessionController, agentRegistry,
      getModelCatalog: async () => ({ default: { provider: 'synthetic-provider', model: 'synthetic-model' },
        groups: [{ id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic' }] }] }) });
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const remote = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    try {
      expect(product.capabilities.taskContinuationCapability).toBe(true);
      await expect(remote.invokeBrowserBridge('inspectTaskContinuation', [{ handoffId: handoff.id }]))
        .rejects.toThrow('unknown-browser-bridge-method');
      await expect(remote.invokeBrowserBridge('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]))
        .resolves.toMatchObject({ mode: 'native-text-only' });
      await expect(remote.invokeBrowserBridge('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id, forContinuation: true }]))
        .rejects.toThrow('continuation-native-authorization-owner-only');
      await expect(remote.invokeBrowserBridge('issueNativeTextAuthorization', [{ handoffId: handoff.id,
        forContinuation: true, expectedPreviewDigest: 'digest', expiresAt: Date.now() + 60_000, maxModelRequests: 1,
        allowArchiveExcerpts: false }])).rejects.toThrow('continuation-native-authorization-owner-only');
      await expect(remote.invokeProductAction({ method: 'inspectTaskContinuation', args: [{ handoffId: handoff.id }] }))
        .resolves.toMatchObject({ value: { status: 'blocked', blockedReason: 'task-continuation-task-not-interrupted' } });
    } finally { await product.close(); }
  });

  it('restricts dispatch to exact allowlisted names and plain arguments', () => {
    const actions = Object.freeze({ list: (...args) => args, nullable: () => null });

    expect(invokeDesktopProductAction(actions, { method: 'list', args: ['one', 'two'] })).toEqual(['one', 'two']);
    expect(invokeDesktopProductAction(actions, { method: 'nullable', args: [] })).toBeNull();
    expect(() => invokeDesktopProductAction(actions, { method: 'constructor', args: [] })).toThrow('unknown-product-action');
    expect(() => invokeDesktopProductAction(actions, { method: 'list', args: [], extra: true })).toThrow('invalid-product-action-request');
    expect(() => invokeDesktopProductAction(actions, { method: 'list', args: ['one', 'two', 'three'] })).toThrow('invalid-product-action-request');
    expect(() => invokeDesktopProductAction(actions, { method: 'list', args: Object.assign(['one'], { extra: true }) })).toThrow('invalid-product-action-request');
  });

  it('keeps retirement behind an explicit preview and does not revive a disabled shared role', () => {
    const store = openStore();
    expect(ensureCompanyRoles(store)).toEqual({ hr: PREVIEW_HR_AGENT_ID, taskWorkflow: PREVIEW_TASK_WORKFLOW_AGENT_ID });
    expect(store.listAgents().map((agent) => agent.roleLabel)).toEqual(expect.arrayContaining([
      '默认组织负责人', '协作档案', '项目管理', '人力资源', '任务拆分与验收',
    ]));

    expect(() => store.deleteAgent(PREVIEW_HR_AGENT_ID)).toThrow('agent-retirement-preview-required');
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(PREVIEW_HR_AGENT_ID);
    expect(ensureCompanyRoles(store).hr).toBe(PREVIEW_HR_AGENT_ID);
    expect(store.org.getAgent(PREVIEW_HR_AGENT_ID).status).toBe('disabled');
    expect(store.listAgents().some((agent) => agent.id === PREVIEW_HR_AGENT_ID)).toBe(false);
  });

  it('blocks pending work, then transfers cards and disabled direct reports under an explicit retirement preview', async () => {
    const store = openStore();
    const card = store.saveCard({ title: '合成项目卡', projectName: '合成项目', description: '' });
    const manager = await store.createAgent({ name: '项目负责人', projectName: '合成项目' });
    const subordinate = await store.createAgent({ name: '实现 Agent', projectName: '合成项目', managerId: manager.id });
    const descendant = await store.createAgent({ name: '更下级 Agent', projectName: '合成项目', managerId: subordinate.id });
    store.saveCard({ title: '其他项目卡', projectName: '其他项目' });
    const outsider = await store.createAgent({ name: '外项目 Agent', projectName: '其他项目' });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(subordinate.id);
    store.saveCard({ ...card, responsibleAgentId: manager.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成任务', cardId: card.id, agentId: manager.id });

    expect(store.previewAgentRetirement(manager.id)).toMatchObject({ retirementAllowed: false, blockers: [{ kind: 'handoff', id: handoff.id, status: 'pending' }] });
    const cancelled = store.cancelQueuedHandoff(handoff.id);
    expect(cancelled.execution.status).toBe('cancelled');
    const preview = store.previewAgentRetirement(manager.id);
    expect(preview).toMatchObject({ retirementAllowed: true, requiresSuccessor: true, reports: [{ id: subordinate.id, status: 'disabled' }] });
    expect(() => store.retireAgent({ agentId: manager.id, successorAgentId: descendant.id, expectedPreviewDigest: preview.previewDigest }))
      .toThrow('agent-retirement-successor-invalid');
    expect(() => store.retireAgent({ agentId: manager.id, successorAgentId: outsider.id, expectedPreviewDigest: preview.previewDigest }))
      .toThrow('agent-retirement-successor-project-mismatch');
    const retired = store.retireAgent({ agentId: manager.id, successorAgentId: DEFAULT_CEO_AGENT_ID, expectedPreviewDigest: preview.previewDigest });
    expect(retired).toMatchObject({ retired: true, agentId: manager.id, successorAgentId: DEFAULT_CEO_AGENT_ID });
    expect(store.org.getAgent(manager.id).status).toBe('disabled');
    expect(store.org.getAgent(subordinate.id)).toMatchObject({ managerId: DEFAULT_CEO_AGENT_ID, status: 'disabled' });
    expect(store.getCard(card.id).responsibleAgentId).toBe(DEFAULT_CEO_AGENT_ID);
    expect(store.getHandoff(handoff.id)).toMatchObject({ agentId: manager.id, snapshot: { agent: { id: manager.id } } });
    expect(store.retireAgent({ agentId: manager.id, successorAgentId: DEFAULT_CEO_AGENT_ID, expectedPreviewDigest: preview.previewDigest }))
      .toMatchObject({ retired: true, idempotent: true, receiptId: retired.receiptId });
    expect(() => store.retireAgent({ agentId: DEFAULT_CEO_AGENT_ID, expectedPreviewDigest: 'a'.repeat(64) })).toThrow('default-ceo-cannot-be-deleted');
  });

  it('rejects retirement when assignment metadata changes after preview', async () => {
    const store = openStore();
    const card = store.saveCard({ title: 'CAS 卡', projectName: '合成项目' });
    const manager = await store.createAgent({ name: 'CAS 负责人', projectName: '合成项目' });
    const preview = store.previewAgentRetirement(manager.id);
    store.saveCard({ ...card, responsibleAgentId: manager.id });

    expect(() => store.retireAgent({ agentId: manager.id, expectedPreviewDigest: preview.previewDigest }))
      .toThrow('agent-retirement-preview-stale');
    expect(store.org.getAgent(manager.id).status).toBe('enabled');
    expect(store.getCard(card.id).responsibleAgentId).toBe(manager.id);
  });

  it('requires a fresh preview when an Agent is restored between retirement rounds', async () => {
    const store = openStore();
    const agent = await store.createAgent({ name: '可恢复 Agent', managerId: null });
    const firstPreview = store.previewAgentRetirement(agent.id);
    const firstReceipt = store.retireAgent({ agentId: agent.id, expectedPreviewDigest: firstPreview.previewDigest });
    store.db.prepare("UPDATE agents SET status='enabled' WHERE id=?").run(agent.id);

    expect(() => store.retireAgent({ agentId: agent.id, expectedPreviewDigest: firstPreview.previewDigest }))
      .toThrow('agent-retirement-preview-stale');
    expect(store.org.getAgent(agent.id).status).toBe('enabled');
    const secondPreview = store.previewAgentRetirement(agent.id);
    expect(secondPreview.priorRetirementReceiptId).toBe(firstReceipt.receiptId);
    expect(secondPreview.previewDigest).not.toBe(firstPreview.previewDigest);
    const secondReceipt = store.retireAgent({ agentId: agent.id, expectedPreviewDigest: secondPreview.previewDigest });
    expect(secondReceipt).toMatchObject({ retired: true, agentId: agent.id });
    expect(secondReceipt.receiptId).not.toBe(firstReceipt.receiptId);
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_agent_retirement_receipts WHERE agent_id=?').get(agent.id).count).toBe(2);
  });

  it('reactivates only the disabled Agent status and preserves the post-retirement handoff state', async () => {
    const store = openStore();
    const card = store.saveCard({ title: '生命周期卡片', projectName: '生命周期项目' });
    const agent = await store.createAgent({ name: '待重新启用', projectName: '生命周期项目', instructions: '仍保留原配置' });
    const report = await store.createAgent({ name: '已交接下级', projectName: '生命周期项目', managerId: agent.id });
    store.saveCard({ ...card, responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '保留终态任务', cardId: card.id, agentId: agent.id });
    store.cancelQueuedHandoff(handoff.id);
    const handoffBefore = store.getHandoff(handoff.id);
    const retirementPreview = store.previewAgentRetirement(agent.id);
    const retirement = store.retireAgent({ agentId: agent.id, successorAgentId: DEFAULT_CEO_AGENT_ID,
      expectedPreviewDigest: retirementPreview.previewDigest });
    const before = store.org.getAgent(agent.id);
    const profileBefore = store.db.prepare('SELECT config_json,instructions_relative_path FROM workbench_agent_profiles WHERE agent_id=?').get(agent.id);
    const cardOwner = store.getCard(card.id).responsibleAgentId;
    const reportManager = store.org.getAgent(report.id).managerId;
    const reactivation = store.previewAgentReactivation(agent.id);

    expect(reactivation).toMatchObject({ reactivationAllowed: true, agent: { status: 'disabled', id: agent.id },
      priorRetirementReceiptId: retirement.receiptId });
    expect(store.reactivateAgent({ agentId: agent.id, expectedPreviewDigest: reactivation.previewDigest }))
      .toMatchObject({ reactivated: true, agentId: agent.id });
    expect(store.reactivateAgent({ agentId: agent.id, expectedPreviewDigest: reactivation.previewDigest }))
      .toMatchObject({ reactivated: true, idempotent: true });
    expect(store.org.getAgent(agent.id)).toMatchObject({ status: 'enabled', name: before.name, projectName: before.projectName,
      managerId: before.managerId, positionId: before.positionId, skillIds: before.skillIds });
    expect(store.db.prepare('SELECT config_json,instructions_relative_path FROM workbench_agent_profiles WHERE agent_id=?').get(agent.id)).toEqual(profileBefore);
    expect(store.getCard(card.id).responsibleAgentId).toBe(cardOwner);
    expect(store.org.getAgent(report.id).managerId).toBe(reportManager);
    expect(store.getHandoff(handoff.id)).toMatchObject({ id: handoffBefore.id, agentId: handoffBefore.agentId, goal: handoffBefore.goal,
      execution: { status: 'cancelled' } });
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_agent_retirement_receipts WHERE receipt_id=?').get(retirement.receiptId).count).toBe(1);

    const versions = store.listAgentProfileVersions(agent.id);
    const oldProfile = store.getAgentProfileVersion(agent.id, versions.at(-1).versionId);
    const currentProfile = store.agentProfile(store.org.getAgent(agent.id));
    const restoredDraft = applyAgentProfileVersionToDraft(currentProfile, oldProfile, store.getOrganizationCatalog());
    await store.updateAgent({ ...Object.fromEntries(['id','name','description','managerId','projectName','positionId','skillIds',
      'deliverables','color','cardIds','archiveGrants','instructions'].map((key) => [key, restoredDraft[key]])) });
    expect(store.listAgentProfileVersions(agent.id)).toHaveLength(versions.length + 1);
    expect(store.getCard(card.id).responsibleAgentId).toBe(cardOwner);
    expect(store.org.getAgent(report.id).managerId).toBe(reportManager);
    const profileAfterDraftSave = store.db.prepare('SELECT config_json,instructions_relative_path FROM workbench_agent_profiles WHERE agent_id=?').get(agent.id);
    expect(JSON.parse(profileAfterDraftSave.config_json).archiveGrants).toEqual(JSON.parse(profileBefore.config_json).archiveGrants);
    expect(store.agentProfile(store.org.getAgent(agent.id)).instructions).toBe('仍保留原配置');

    const nextRetirement = store.previewAgentRetirement(agent.id);
    const nextReceipt = store.retireAgent({ agentId: agent.id, successorAgentId: DEFAULT_CEO_AGENT_ID,
      expectedPreviewDigest: nextRetirement.previewDigest });
    expect(nextReceipt.receiptId).not.toBe(retirement.receiptId);
    expect(() => store.reactivateAgent({ agentId: agent.id, expectedPreviewDigest: reactivation.previewDigest }))
      .toThrow('agent-reactivation-preview-stale');
    const nextReactivation = store.previewAgentReactivation(agent.id);
    expect(nextReactivation.priorReactivationReceiptId).toBeDefined();
    expect(store.reactivateAgent({ agentId: agent.id, expectedPreviewDigest: nextReactivation.previewDigest }))
      .toMatchObject({ reactivated: true, agentId: agent.id });
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_agent_reactivation_receipts WHERE agent_id=?').get(agent.id).count).toBe(2);
  });

  it('blocks reactivation for unfinished work, stale metadata, invalid hierarchy, and the default CEO', async () => {
    const store = openStore();
    const card = store.saveCard({ title: '复核卡片', projectName: '复核项目' });
    const agent = await store.createAgent({ name: '复核成员', projectName: '复核项目' });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '阻止重新启用', cardId: card.id, agentId: agent.id });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(agent.id);
    const blocked = store.previewAgentReactivation(agent.id);
    expect(blocked).toMatchObject({ reactivationAllowed: false, blockers: [{ kind: 'handoff', id: handoff.id, status: 'pending' }] });
    expect(() => store.reactivateAgent({ agentId: agent.id, expectedPreviewDigest: blocked.previewDigest })).toThrow('agent-reactivation-blocked');
    store.cancelQueuedHandoff(handoff.id);
    const fresh = store.previewAgentReactivation(agent.id);
    store.db.prepare('UPDATE agents SET manager_id=? WHERE id=?').run(agent.id, agent.id);
    expect(() => store.reactivateAgent({ agentId: agent.id, expectedPreviewDigest: fresh.previewDigest })).toThrow('agent-reactivation-preview-stale');
    const cyclic = store.previewAgentReactivation(agent.id);
    expect(cyclic.blockers).toContainEqual({ kind: 'relationship-cycle', id: agent.id });
    expect(() => store.reactivateAgent({ agentId: DEFAULT_CEO_AGENT_ID, expectedPreviewDigest: 'a'.repeat(64) }))
      .toThrow('default-ceo-cannot-be-reactivated');
  });

  it('keeps reactivation Owner-only through the existing product action boundary', async () => {
    const store = openStore();
    const agent = await store.createAgent({ name: 'Owner 重新启用成员' });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(agent.id);
    const product = await createDesktopProduct({ store, stateDir: path.dirname(store.databasePath) });
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);
    try {
      const preview = await owner.invokeProductAction({ method: 'previewAgentReactivation', args: [agent.id] });
      expect(preview.value.reactivationAllowed).toBe(true);
      const activationInput = { agentId: agent.id, expectedPreviewDigest: preview.value.previewDigest };
      const lookup = (peer, kind, input) => peer.invokeProductAction({ method: 'getAgentLifecycleReceipt', args: [kind, input] });
      await expect(lookup(guest, 'reactivation', activationInput)).rejects.toThrow('owner-required');
      expect((await lookup(owner, 'reactivation', activationInput)).value).toEqual({ status: 'not-recorded' });
      await expect(guest.invokeProductAction({ method: 'previewAgentReactivation', args: [agent.id] })).rejects.toThrow('owner-required');
      await expect(guest.invokeProductAction({ method: 'reactivateAgent', args: [{ agentId: agent.id,
        expectedPreviewDigest: preview.value.previewDigest }] })).rejects.toThrow('owner-required');
      const confirmed = await owner.invokeProductAction({ method: 'reactivateAgent', args: [{ agentId: agent.id,
        expectedPreviewDigest: preview.value.previewDigest }] });
      expect(confirmed.value).toMatchObject({ reactivated: true, agentId: agent.id });
      expect((await lookup(owner, 'reactivation', activationInput)).value).toEqual({ status: 'confirmed', receiptId: confirmed.value.receiptId });

      const retirementPreview = (await owner.invokeProductAction({ method: 'previewAgentRetirement', args: [agent.id] })).value;
      const retirementInput = { agentId: agent.id, successorAgentId: DEFAULT_CEO_AGENT_ID, expectedPreviewDigest: retirementPreview.previewDigest };
      const retirement = (await owner.invokeProductAction({ method: 'retireAgent', args: [retirementInput] })).value;
      expect((await lookup(owner, 'retirement', retirementInput)).value).toEqual({ status: 'confirmed', receiptId: retirement.receiptId });
      expect((await lookup(owner, 'retirement', { ...retirementInput, successorAgentId: null })).value).toEqual({ status: 'changed' });
      expect((await lookup(owner, 'reactivation', activationInput)).value).toEqual({ status: 'changed' });
      expect(store.db.prepare('SELECT count(*) count FROM workbench_agent_retirement_receipts WHERE agent_id=?').get(agent.id).count).toBe(1);
      expect(store.db.prepare('SELECT count(*) count FROM workbench_agent_reactivation_receipts WHERE agent_id=?').get(agent.id).count).toBe(1);
    } finally { await product.close(); }
  });

  it('blocks an outcome-unknown continuation receipt without parsing handoff snapshots', async () => {
    const store = openStore();
    const agent = await store.createAgent({ name: '未知续作 Agent' });
    const card = store.saveCard({ title: '未知续作卡', projectName: null });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成 continuation metadata', cardId: card.id, agentId: agent.id });
    const sessionController = { async follow() {}, async page() { return { records: [], hasMore: false }; } };
    const contextGovernance = { get() {}, prepareRotation() {}, readResumePacket() {} };
    createTaskContinuationService({ store, sessionController, agentRegistry: { get: () => null }, contextGovernance,
      isOwnerAction: () => ({ authorized: true, actorId: 'synthetic-owner' }),
      authorizeOwnerContinuation: async () => ({ authorized: false }),
      startOwnerApprovedContinuation: async () => ({ status: 'blocked' }) });
    store.db.prepare(`INSERT INTO workbench_owner_task_continuation_receipts (
      receipt_id,handoff_id,employee_id,from_session_id,from_request_id,binding_version,terminal_seq,terminal_reason,
      terminal_turn_json,snapshot_cursor,source_evidence_digest,checkpoint_version,packet_version,summary_digest,packet_json,
      owner_actor_id,original_result_reviewed,authorization_id,authorization_json,status,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('receipt-unknown', handoff.id, agent.id, 'session-x', 'request-x', 1,
      1, 'interrupted', '{}', 1, 'a'.repeat(64), 1, 1, 'b'.repeat(64), '{}', 'synthetic-owner', 1, 'grant-x', '{}', 'outcome_unknown',
      new Date().toISOString(), new Date().toISOString());
    store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run('{malformed metadata-only proof}', handoff.id);

    expect(store.previewAgentRetirement(agent.id)).toMatchObject({ retirementAllowed: false,
      blockers: [{ kind: 'handoff', id: handoff.id, status: 'pending' }, { kind: 'continuation', id: 'receipt-unknown', status: 'outcome_unknown' }] });
  });

  it('suggests a project team after a qualifying goal is saved without creating its members', async () => {
    const store = openStore();
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    const existingIds = store.listAgents().map((agent) => agent.id);
    const target = await owner.saveUnassignedTarget({ requestId: randomUUID(), goal: '做一个钓鱼预约小程序，支持登录和订单' });

    expect(target.teamFormation).toMatchObject({ agents: [], missingRoles: ['技术负责人', '后端开发', '前端开发', '技术复核'] });
    expect(store.getCard(target.cardId).projectName).toBe('钓鱼预约小程序');
    expect(store.listAgents().map((agent) => agent.id)).toEqual(existingIds);
  });

  it('registers DSH product actions and runs a workflow plan and dispatch without starting a session', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const card = store.saveCard({ title: '合成项目卡', projectName: '合成项目', description: '' });
    const agent = await store.createAgent({ name: '项目负责人', projectName: '合成项目' });
    const inactive = await store.createAgent({ name: '停用目录核验员', description: '不得出现在建议目录', projectName: '合成项目', instructions: 'private instructions' });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(inactive.id);
    store.saveCard({ ...card, responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '完成一项有阶段的合成任务', cardId: card.id, agentId: agent.id });
    const product = await createDesktopProduct({ store, stateDir });
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const guest = new RemoteService({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);

    try {
      const workspace = await owner.getWorkspace();
      expect(workspace).toMatchObject({ companyRolesCapability: true, goalWorkflowCapability: true, unassignedTargetHandoffCapability: true, archiveWorkspaceCapability: true });
      expect(workspace.agents.some((item) => item.id === PREVIEW_TASK_WORKFLOW_AGENT_ID)).toBe(true);
      const inactiveEntry = workspace.organizationCatalog.inactiveAgents.find((item) => item.id === inactive.id);
      expect(inactiveEntry).toMatchObject({ id: inactive.id, name: inactive.name, projectName: '合成项目', status: 'disabled', archivedAt: null });
      expect(Object.keys(inactiveEntry).sort()).toEqual(['archivedAt', 'id', 'managerId', 'name', 'positionId', 'projectName', 'skillIds', 'status']);
      expect(JSON.stringify(inactiveEntry)).not.toContain('private instructions');
      await expect(guest.getWorkspace()).rejects.toThrow('owner-required');
      expect((await owner.invokeProductAction({ method: 'getArchiveLocation', args: [] })).value).toMatchObject({ root: null, bindingId: null });
      await expect(guest.invokeProductAction({ method: 'getArchiveLocation', args: [] })).rejects.toThrow('owner-required');

      const planned = await owner.invokeProductAction({ method: 'updateGoalWorkflow', args: [{ handoffId: handoff.id, action: 'plan' }] });
      expect(planned.value.status).toBe('active');
      expect(planned.value.steps).toHaveLength(3);
      expect(planned.value.steps[0].status).toBe('planned');
      const dispatched = await owner.invokeProductAction({ method: 'updateGoalWorkflow', args: [{ handoffId: handoff.id, action: 'dispatch', stepId: planned.value.steps[0].id }] });
      expect(dispatched.value.steps[0]).toMatchObject({ status: 'dispatched', attempt: 1 });
      expect(store.listHandoffs()).toHaveLength(2);
      expect(store.listHandoffs().every((item) => item.execution.status === 'pending')).toBe(true);
      await expect(guest.invokeProductAction({ method: 'getGoalWorkflow', args: [handoff.id] })).rejects.toThrow('owner-required');
      await expect(owner.invokeProductAction({ method: 'executeHandoff', args: [handoff.id] })).rejects.toThrow('unknown-product-action');
    } finally {
      await product.close();
    }
  });

  it('routes context checkpoint, rotation preparation and resume verification through Owner actions', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const card = store.saveCard({ title: '合成治理卡', projectName: '合成项目', description: '' });
    const agent = await store.createAgent({ name: '治理任务负责人', projectName: '合成项目' });
    store.saveCard({ ...card, responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成上下文接续任务', cardId: card.id, agentId: agent.id });
    const product = await createDesktopProduct({ store, stateDir });
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const RemoteService = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new RemoteService({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    try {
      const saved = await owner.invokeProductAction({ method: 'saveContextCheckpoint', args: [{ handoffId: handoff.id, expectedVersion: 0,
        stage: '合成阶段', progress: '已保存进展', blockers: [], nextStep: '新会话读取接续包', archiveDisposition: 'no-content-change' }] });
      expect(saved.value).toMatchObject({ version: 1, archiveStatus: 'manual_no_content_change' });
      const prepared = await owner.invokeProductAction({ method: 'prepareContextRotation', args: [{ handoffId: handoff.id, expectedVersion: 1 }] });
      expect(prepared.value.status).toBe('ready');
      const resumed = await owner.invokeProductAction({ method: 'readContextResumePacket', args: [{ handoffId: handoff.id, packetVersion: prepared.value.packetVersion, expectedStateVersion: 1 }] });
      expect(resumed.value).toMatchObject({ status: 'ready', checkpoint: { progress: '已保存进展', nextStep: '新会话读取接续包' } });
      await expect(owner.invokeProductAction({ method: 'readContextResumePacket', args: [handoff.id, prepared.value.packetVersion, 1] })).rejects.toThrow('invalid-context-governance-packet');
    } finally {
      await product.close();
    }
  });

  it('resolves read-ceo-patrol through the live executor identity and product workflow mapper', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const definitions = new Map();
    let agent;
    const agentRegistry = { get: (id) => id === agent?.id ? agent : null, currentInitiator: () => agent };
    agent = { id: 'ceo-session-live', session: { id: 'ceo-session-live' }, ctx: { tools: {
      modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get: (name, owner) => owner === agent ? definitions.get(name) : undefined,
    } } };
    let executor;
    const product = await createDesktopProduct({ store, stateDir, agentRegistry, defineTool: (definition) => definition,
      resolveAgentContext: (request) => executor.resolveAgentContext(request) });
    executor = new HandoffExecutor({ store, sessionController: {}, cwd: 'synthetic', agentRegistry,
      additionalAgentTools: product.additionalAgentTools, resolveAdditionalAgentContext: product.resolveAdditionalAgentContext });
    product.attachExecutor(executor);
    try {
      const snapshot = product.ceoManualOperations.runManualPatrol();
      const handoffId = snapshot.analysisHandoffId;
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
        .run(agent.id, 'ceo-request-live', handoffId);
      expect(store.getHandoff(handoffId).agentId).toBe(DEFAULT_CEO_AGENT_ID);
      const workflowTools = product.additionalAgentTools.find((tools) => tools?.install && tools?.allows);
      const remove = workflowTools.install(agent, handoffId, 'ceo-request-live');
      try {
        const definition = definitions.get('workbench_manage_goal_workflow');
        const page = JSON.parse((await definition.execute({ operation: 'read-ceo-patrol' }, { agent, name: definition.name })).result);
        expect(page.snapshotId).toBe(snapshot.id);
        expect(page.fingerprint).toBe(snapshot.fingerprint);
      } finally { remove(); }
    } finally {
      await executor.dispose();
      await product.close();
    }
  });

  it('keeps concurrent Native prompt memory reads bound to their own task and paths', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    const projectName = '合成并发记忆项目';
    const archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-native-memory-archive-'));
    directories.push(archiveRoot);
    const files = [
      ['02-项目档案/合成并发记忆项目/任务甲规则.md', '# 任务甲规则\nAlpha-memory-only.'],
      ['02-项目档案/合成并发记忆项目/任务乙规则.md', '# 任务乙规则\nBeta-memory-only.'],
    ];
    for (const [relativePath, contents] of files) {
      const absolute = path.join(archiveRoot, ...relativePath.split('/'));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, contents, 'utf8');
    }
    const agents = new Map();
    const agentRegistry = { get: (id) => agents.get(id) ?? null, currentInitiator: () => null };
    const product = await createDesktopProduct({ store, stateDir, agentRegistry,
      getModelCatalog: async () => ({ default: { provider: 'synthetic-provider', model: 'synthetic-model' },
        groups: [{ id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic' }] }] }) });
    try {
      store.setExecutionConcurrency(2);
      await product.archiveWorkspace.bindArchiveLocation(archiveRoot);
      const bindingId = (await product.archiveWorkspace.getArchiveLocation()).bindingId;
      const runs = [];
      for (const [index, [relativePath]] of files.entries()) {
        const card = store.saveCard({ title: `任务${index ? '乙' : '甲'}`, projectName, description: `只查 ${index ? 'Beta' : 'Alpha'} 规则` });
        const employee = await store.createAgent({ name: `合成员工${index}`, projectName, instructions: `遵守 ${index ? 'Beta' : 'Alpha'} 规则。` });
        store.saveCard({ ...card, responsibleAgentId: employee.id });
        await product.archiveWorkspace.saveCardArchiveLink(card.id, relativePath);
        await store.updateAgent({ id: employee.id, archiveGrants: [{ archiveBindingId: bindingId,
          path: '02-项目档案/合成并发记忆项目', operations: ['read'] }] });
        const handoff = store.createHandoff({ requestId: randomUUID(), goal: `按 ${index ? 'Beta' : 'Alpha'} 规则执行`, cardId: card.id, agentId: employee.id });
        const preview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]);
        const authorization = await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: handoff.id,
          expectedPreviewDigest: preview.previewDigestWithArchive, expiresAt: Date.now() + 60_000, maxModelRequests: 2, allowArchiveExcerpts: true }]);
        store.queueHandoffExecution(handoff.id);
        const sessionId = `memory-session-${index}`;
        const requestId = `memory-request-${index}`;
        const claimed = store.claimNextQueuedExecution(requestId, sessionId, handoff.id);
        store.setHandoffExecutionModelSelection(handoff.id, requestId, sessionId, authorization.modelSelection);
        store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, handoffId: handoff.id,
          sessionId, stage: 'active', scopeDigest: createHash('sha256').update(`${handoff.id}:${requestId}`).digest('hex'), modelSelection: authorization.modelSelection });
        store.markHandoffPromptIntent(handoff.id, requestId, sessionId, authorization.authorizationId);
        const agent = { id: sessionId, session: { id: sessionId } };
        agents.set(sessionId, agent);
        runs.push({ handoff: claimed, sessionId, requestId });
      }
      const results = await Promise.all(runs.map((run) => product.loadTaskMemoryForPrompt(run)));
      expect(results[0].documents.map((item) => item.relativePath)).toEqual([files[0][0]]);
      expect(results[0].documents.map((item) => item.text).join('\n')).toContain('Alpha-memory-only');
      expect(results[0].documents.map((item) => item.text).join('\n')).not.toContain('Beta-memory-only');
      expect(results[1].documents.map((item) => item.relativePath)).toEqual([files[1][0]]);
      expect(results[1].documents.map((item) => item.text).join('\n')).toContain('Beta-memory-only');
      expect(results[1].documents.map((item) => item.text).join('\n')).not.toContain('Alpha-memory-only');
    } finally { await product.close(); }
  });

  it('blocks Native route validation when the current DSH default changes after Owner approval', async () => {
    const store = openStore();
    const stateDir = path.dirname(store.databasePath);
    let defaultModel = 'synthetic-model-a';
    const catalog = async () => ({ default: { provider: 'synthetic-provider', model: defaultModel },
      groups: [{ id: 'synthetic-provider', name: 'Synthetic', models: ['synthetic-model-a', 'synthetic-model-b'].map((id) => ({ id, name: id })) }] });
    const product = await createDesktopProduct({ store, stateDir, getModelCatalog: catalog });
    try {
      const card = store.saveCard({ title: '默认路由冻结卡', projectName: '合成项目', description: '' });
      const agent = await store.createAgent({ name: '路由校验员工', projectName: '合成项目' });
      store.saveCard({ ...card, responsibleAgentId: agent.id });
      const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成路由校验', cardId: card.id, agentId: agent.id });
      const preview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]);
      const grant = await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: handoff.id,
        expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 2, allowArchiveExcerpts: false }]);
      store.queueHandoffExecution(handoff.id);
      const requestId = randomUUID(); const sessionId = randomUUID();
      store.claimNextQueuedExecution(requestId, sessionId, handoff.id);
      store.setHandoffExecutionModelSelection(handoff.id, requestId, sessionId, grant.modelSelection);
      store.recordAgentSession({ employeeId: agent.id, taskId: handoff.id, handoffId: handoff.id, sessionId,
        stage: 'active', scopeDigest: createHash('sha256').update(`${handoff.id}:${requestId}`).digest('hex'), modelSelection: grant.modelSelection });
      store.markHandoffPromptIntent(handoff.id, requestId, sessionId, grant.authorizationId);
      expect(await product.authorizeNativeModelRoute({ handoffId: handoff.id, sessionId, requestId,
        provider: 'synthetic-provider', model: 'synthetic-model-a' })).toMatchObject({ authorized: true, covered: true });
      defaultModel = 'synthetic-model-b';
      expect(await product.authorizeNativeModelRoute({ handoffId: handoff.id, sessionId, requestId,
        provider: 'synthetic-provider', model: 'synthetic-model-a' })).toMatchObject({ authorized: false, covered: true });
      expect(await product.authorizeNativeModelRequest({ sessionId, requestId,
        provider: 'synthetic-provider', model: 'synthetic-model-a' })).toMatchObject({ authorized: false, covered: true });
    } finally { await product.close(); }
  });
});
