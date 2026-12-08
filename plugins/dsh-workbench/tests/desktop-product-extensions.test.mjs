import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { ensureCompanyRoles } from '../src/host/preview-company-roles.mjs';
import { createDesktopProductExtensions } from '../src/host/desktop-product-extensions.mjs';

const temporaryDirectories = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

it('reports the filesystem denial without returning file contents or the raw error', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-host-archive-access-'));
  temporaryDirectories.push(base);
  const root = fs.realpathSync(base);
  const stateDir = path.join(root, 'state');
  const archive = path.join(root, 'archive');
  const file = path.join(archive, '00-入口', 'README.md');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '# synthetic-content');
  const store = new WorkbenchStore(stateDir);
  let product;
  try {
    product = await createDesktopProductExtensions({ store, stateDir, isOwnerAction: () => true, localTextExecutionEnv: {} });
    const receipt = await product.actions.bindArchiveLocation(archive, { movedArchive: false, switchArchive: false });
    const bound = await product.actions.getArchiveLocation();
    expect(receipt).toEqual({ root: bound.root, bindingId: bound.bindingId });
    const connectionPlan = await product.actions.previewArchiveConnection(bound.bindingId);
    await expect(product.actions.syncArchiveCards('previous-binding', connectionPlan.digest)).rejects.toThrow('archive-sync-binding-changed');
    const open = fsp.open;
    const denied = Object.assign(new Error('synthetic filesystem error with file path'), { code: 'EPERM' });
    const read = vi.spyOn(fsp, 'open').mockImplementation((target, ...args) =>
      target === file ? Promise.reject(denied) : open(target, ...args));
    try {
      await expect(product.actions.previewArchiveEntry('00-入口/README.md', bound.bindingId)).rejects.toMatchObject({
        message: 'archive-filesystem-access-denied' });
      await expect(product.actions.searchArchiveEntries('synthetic', { searchContent: true, relativePath: '00-入口' })).rejects.toMatchObject({
        message: 'archive-filesystem-access-denied' });
    } finally { read.mockRestore(); }
    await expect(product.actions.getArchiveLocation()).resolves.toEqual(bound);
    await expect(product.actions.previewArchiveEntry('00-入口/README.md', bound.bindingId)).resolves.toMatchObject({ text: '# synthetic-content' });
  } finally {
    await product?.close();
    store.close();
  }
});

it('exposes guarded archive and draft assistant actions on a private workbench store', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-host-extensions-'));
  temporaryDirectories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  let product;
  try {
    ensureDefaultOrganization(store);
    ensureCompanyRoles(store);
    product = await createDesktopProductExtensions({ store, stateDir, isOwnerAction: () => true, localTextExecutionEnv: {} });

    expect(product.capabilities.archiveWorkspaceCapability).toBe(true);
    expect(product.capabilities.agentAssistantCapability).toBe(true);
    expect(product.capabilities.archiveWriteCapability).toBe(false);
    expect(product.capabilities.localTextExecutionCapability).toBe(true);
    expect(product.capabilities.taskArchiveScopeCapability).toBe(false);
    expect(Object.hasOwn(product.actions, 'readArchiveDocument')).toBe(false);
    expect(await product.actions.getArchiveLocation()).toMatchObject({ root: null, bindingId: null });

    const task = product.actions.createAssistantTask({ scope: { kind: 'none' } });
    const draft = await product.actions.generateAssistantProfile({
      taskId: task.taskId,
      prompt: '创建项目助理',
      requestId: 'test-request-1',
      mode: 'synthetic',
    });
    expect(draft).toMatchObject({ createMode: 'draft-only', profile: { managerId: null, archiveGrants: [] } });
    expect(product.actions.getAssistantModelInfo()).toMatchObject({ localModelAvailable: false });
    expect(product.actions.listLocalTextModels()).toEqual({ providerId: null, defaultModelId: null, modelIds: [] });
    expect(() => product.actions.createAssistantTask({ scope: { kind: 'none' }, unexpected: true })).toThrow('invalid-assistant-task-request');
  } finally {
    await product?.close();
    store.close();
  }
});

it('registers only the explicitly configured local text runner without probing its endpoint', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-host-local-model-'));
  temporaryDirectories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  const scopedRunners = Object.create(null);
  let transportCalls = 0;
  let product;
  try {
    ensureDefaultOrganization(store);
    ensureCompanyRoles(store);
    product = await createDesktopProductExtensions({
      store,
      stateDir,
      isOwnerAction: () => true,
      scopedRunners,
      localTextExecutionEnv: {
        DSH_WORKBENCH_EXECUTION_PROVIDER: 'openai-compatible-local',
        DSH_WORKBENCH_EXECUTION_ENDPOINT: 'http://127.0.0.1:43199/v1',
        DSH_WORKBENCH_EXECUTION_MODEL_ID: 'synthetic-model',
        DSH_WORKBENCH_EXECUTION_ALLOWED_MODEL_IDS: '["synthetic-model"]',
      },
      localTextRequestJson: async () => { transportCalls += 1; throw new Error('unexpected-transport-call'); },
    });

    expect(product.capabilities.localTextExecutionCapability).toBe(true);
    expect(scopedRunners['preview-local-text-v1']).toBeDefined();
    expect(product.actions.listLocalTextModels()).toEqual({ providerId: 'openai-compatible-local', defaultModelId: 'synthetic-model', modelIds: ['synthetic-model'] });
    expect(product.actions.getAssistantModelInfo()).toMatchObject({ localModelAvailable: false });
    expect(transportCalls).toBe(0);
  } finally {
    await product?.close();
    store.close();
  }
});

it('does not turn a persisted Agent model override into DSH default when the catalog API is unavailable', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-host-model-catalog-missing-'));
  temporaryDirectories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  let product;
  try {
    const agent = await store.createAgent({ name: 'synthetic model employee' });
    product = await createDesktopProductExtensions({ store, stateDir, isOwnerAction: () => true, localTextExecutionEnv: {} });
    await expect(product.resolveExecutionModel(agent.id)).resolves.toEqual({ source: 'dsh-default', selection: null });
    store.db.prepare('INSERT INTO workbench_agent_model_selections VALUES(?,?,?,?)')
      .run(agent.id, 'provider-a', 'model-a', '2026-11-11T00:00:00.000Z');
    await expect(product.resolveExecutionModel(agent.id)).rejects.toThrow('dsh-model-catalog-unavailable');
    await expect(product.resolveExecutionModel(agent.id, { source: 'agent', selection: { provider: 'provider-a', model: 'model-a' } }))
      .rejects.toThrow('dsh-model-catalog-unavailable');
  } finally {
    await product?.close();
    store.close();
  }
});

it('guards and precisely validates the persisted local OCR language action', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-host-ocr-settings-'));
  temporaryDirectories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  let owner = true;
  let product;
  try {
    product = await createDesktopProductExtensions({ store, stateDir, isOwnerAction: () => owner, ocrTessdataDir: 'F:\\legacy\\tessdata', localTextExecutionEnv: {} });
    expect(product.actions.getImportedDocumentLibrary()).toMatchObject({ ocrLanguage: 'chi_sim', ocrLanguageSource: 'environment' });
    expect(() => product.actions.configureImportedDocumentOcr({ language: 'eng', tessdataDir: null, extra: true })).toThrow('invalid-import-ocr-settings-request');
    owner = false;
    await expect(product.actions.configureImportedDocumentOcr({ language: 'eng', tessdataDir: null })).rejects.toThrow('import-owner-required');
    owner = true;
    await expect(product.actions.configureImportedDocumentOcr({ language: 'eng', tessdataDir: null })).resolves.toMatchObject({ ocrLanguage: 'eng', ocrLanguageSource: 'owner' });
  } finally {
    await product?.close();
    store.close();
  }
  const restartedStore = new WorkbenchStore(stateDir);
  let restarted;
  try {
    restarted = await createDesktopProductExtensions({ store: restartedStore, stateDir, isOwnerAction: () => true, ocrTessdataDir: 'F:\\legacy\\tessdata', localTextExecutionEnv: {} });
    expect(restarted.actions.getImportedDocumentLibrary()).toMatchObject({ ocrLanguage: 'eng', ocrLanguageSource: 'owner' });
  } finally {
    await restarted?.close();
    restartedStore.close();
  }
});

it('supports explicit bounded archive-body search while retaining the one-argument search action', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-host-archive-search-'));
  temporaryDirectories.push(base);
  const stateDir = path.join(base, 'state');
  const archiveRoot = path.join(base, 'archive');
  fs.mkdirSync(path.join(archiveRoot, '00-入口'), { recursive: true });
  fs.writeFileSync(path.join(archiveRoot, '00-入口', '合成.md'), '第一行\n正文命中词');
  const store = new WorkbenchStore(stateDir);
  let product;
  try {
    product = await createDesktopProductExtensions({ store, stateDir, isOwnerAction: () => true, localTextExecutionEnv: {} });
    await product.actions.bindArchiveLocation(archiveRoot, { movedArchive: false, switchArchive: false });
    await expect(product.actions.searchArchiveEntries('正文命中词')).resolves.toMatchObject({ entries: [], truncated: false });
    await expect(product.actions.searchArchiveEntries('正文命中词', { searchContent: true, relativePath: '00-入口' }))
      .resolves.toMatchObject({ entries: [expect.objectContaining({ relativePath: '00-入口/合成.md', matchLine: 2, snippet: '正文命中词' })], truncated: false });
    await expect(product.actions.searchArchiveEntries('正文命中词', { searchContent: false, relativePath: '00-入口' }))
      .rejects.toThrow('archive-search-options-invalid');
  } finally {
    await product?.close();
    store.close();
  }
});

it('keeps model execution unavailable when the scoped runner registration cannot be completed', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-host-runner-collision-'));
  temporaryDirectories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  const existingRunner = { runnerId: 'preview-local-text-v1' };
  const scopedRunners = { 'preview-local-text-v1': existingRunner };
  let product;
  try {
    ensureDefaultOrganization(store);
    ensureCompanyRoles(store);
    product = await createDesktopProductExtensions({
      store,
      stateDir,
      isOwnerAction: () => true,
      scopedRunners,
      localTextExecutionEnv: {
        DSH_WORKBENCH_EXECUTION_PROVIDER: 'openai-compatible-local',
        DSH_WORKBENCH_EXECUTION_ENDPOINT: 'http://127.0.0.1:43199/v1',
        DSH_WORKBENCH_EXECUTION_MODEL_ID: 'synthetic-model',
      },
    });

    expect(product.capabilities.localTextExecutionCapability).toBe(false);
    expect(scopedRunners['preview-local-text-v1']).toBe(existingRunner);
    expect(product.actions.getLocalTextExecutionInfo('synthetic-handoff')).toMatchObject({ available: false, eligible: false, configError: 'local-text-scoped-runner-registry-invalid' });
  } finally {
    await product?.close();
    store.close();
  }
});
