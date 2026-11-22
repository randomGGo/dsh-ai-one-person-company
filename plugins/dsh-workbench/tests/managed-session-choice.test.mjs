import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { SessionLifecycle } from '../src/host/session-lifecycle.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createManagedSessionChoiceService } from '../src/host/managed-session-choice.mjs';
import { createManagedSessionHistoryProjection, managedSessionHistoryBoundary } from '../src/host/managed-session-history-projection.mjs';
import { createDshNativeSessionSettings } from '../src/host/dsh-session-settings.mjs';

const roots = [];
const stores = [];
const products = [];

function createSessionTitle() {
  const titles = new WeakMap();
  return {
    get(session) { return titles.get(session) ?? null; },
    rename(session, title) {
      const snapshot = { title, source: { kind: 'user' } };
      titles.set(session, snapshot);
      return snapshot;
    },
  };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('synthetic-wait-timeout');
}

function nativeGrant(store, handoffId, provider = 'synthetic-provider', model = 'synthetic-model', maxModelRequests = 3) {
  const preview = store.previewNativeTextAuthorization({ handoffId, provider, model });
  return store.issueNativeTextAuthorization({ handoffId, authorizationId: randomUUID(), provider, model,
    modelSelection: preview.modelSelection, expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }),
    snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest,
    expiresAt: Date.now() + 60_000, maxModelRequests, allowArchiveExcerpts: false });
}

afterEach(async () => {
  for (const product of products.splice(0)) await product.close();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('managed session choice', () => {
  it('requires a fresh explicit session choice after renewing a pending task Native grant', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-session-renewal-'));
    roots.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
    const agent = await store.createAgent({ name: 'Synthetic renewal agent', instructions: 'Synthetic only' });
    const card = store.saveCard({ title: 'Synthetic renewal card', responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic renewal', cardId: card.id, agentId: agent.id });
    const service = createManagedSessionChoiceService({ store, agentRegistry: { get() {} }, getHistoryState() {}, isOwnerAction: () => true });
    const first = nativeGrant(store, handoff.id);
    await service.choose({ handoffId: handoff.id, mode: 'new' });
    expect(service.get(handoff.id).mode).toBe('new');
    const originalChoice = store.getManagedSessionExecutionChoice(handoff.id);
    store.revokeNativeTextAuthorization(handoff.id, first.authorizationId);
    expect(service.get(handoff.id).mode).toBe('unselected');
    const renewed = nativeGrant(store, handoff.id);
    expect(service.get(handoff.id)).toMatchObject({ mode: 'unselected', executionChoice: originalChoice });
    expect(() => store.managedSessionChoiceExecutionProof(store.getHandoff(handoff.id), renewed, { phase: 'queue' }))
      .toThrow('managed-session-choice-native-binding-changed');
    expect(store.getManagedSessionExecutionChoice(handoff.id)).toEqual(originalChoice);
    await service.choose({ handoffId: handoff.id, mode: 'new' });
    expect(service.get(handoff.id)).toMatchObject({ mode: 'new', executionChoice: { nativeAuthorizationId: renewed.authorizationId } });
    expect(store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'queue' }).authorizationVerified).toBe(true);
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null, queue: null });
    expect(store.getNativeTextAuthorization(handoff.id).modelRequests).toBe(0);
  });

  it('binds native workspace identity and permission preset to the current Owner Native authorization', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-session-native-settings-'));
    roots.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
    const agent = await store.createAgent({ name: 'Synthetic native settings agent', instructions: 'Synthetic only' });
    const card = store.saveCard({ title: 'Synthetic native settings card', responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic native settings', cardId: card.id, agentId: agent.id });
    const authorization = nativeGrant(store, handoff.id);
    const nativeSessionSettings = { bind: ({ workspaceId, permissionPreset }) => ({
      workspaceId, workspacePath: 'synthetic-root-a', permissionPreset, presetSpec: { sandbox: 'workspace-write', approval: 'ask' },
    }) };
    const service = createManagedSessionChoiceService({ store, agentRegistry: { get() {} }, getHistoryState() {},
      nativeSessionSettings, isOwnerAction: () => true });
    await service.choose({ handoffId: handoff.id, mode: 'new', workspaceId: 'workspace-a', permissionPreset: 'workspace-write' });
    const choice = store.getManagedSessionExecutionChoice(handoff.id);
    expect(choice).toMatchObject({ mode: 'new', nativeAuthorizationId: authorization.authorizationId,
      nativeSessionSettings: { workspaceId: 'workspace-a', workspacePath: 'synthetic-root-a', permissionPreset: 'workspace-write',
        nativeAuthorizationId: authorization.authorizationId } });
    const proof = store.managedSessionChoiceExecutionProof(store.getHandoff(handoff.id), authorization, { phase: 'queue' });
    expect(proof.managedSessionChoiceDigest).toBeTruthy();
    store.revokeNativeTextAuthorization(handoff.id, authorization.authorizationId);
    const renewed = nativeGrant(store, handoff.id);
    expect(() => store.managedSessionChoiceExecutionProof(store.getHandoff(handoff.id), renewed, { phase: 'queue' }))
      .toThrow('managed-session-choice-native-binding-changed');
    expect(store.getManagedSessionExecutionChoice(handoff.id).nativeSessionSettings.nativeAuthorizationId).toBe(authorization.authorizationId);
  });

  it('fails closed for inherited history and binds the cursor to event content', () => {
    const projection = createManagedSessionHistoryProjection({ z });
    const initial = projection.init({ id: 'synthetic' }, 0);
    const event = { type: 'assistant/message', seq: 0, data: { message: { content: [{ type: 'text', text: 'first' }] } } };
    const first = projection.apply(initial, event);
    const changed = projection.apply(initial, { ...event, data: { message: { content: [{ type: 'text', text: 'changed' }] } } });
    expect(first.eventDigest).not.toBe(changed.eventDigest);
    expect(managedSessionHistoryBoundary(projection.init({ id: 'synthetic' }, 1))).toBeNull();
    expect(managedSessionHistoryBoundary(projection.apply(projection.init({ id: 'empty-fork', isSeeded: true }, 0), event))).toBeNull();
    expect(managedSessionHistoryBoundary(projection.apply(initial, { ...event, seq: 4 }))).toBeNull();
    expect(managedSessionHistoryBoundary(projection.apply(first, { ...event, seq: 2 }))).toBeNull();
  });

  it('reuses an explicitly shared live session, skips create, and sends a fresh request through its Native task grant', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-session-choice-'));
    roots.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
    const card = store.saveCard({ title: '合成目标卡', projectName: '合成项目', description: '合成说明' });
    const employee = await store.createAgent({ name: '合成全局执行员', projectName: null, description: '只处理当前目标' });
    store.saveCard({ ...card, responsibleAgentId: employee.id });
    const source = store.createHandoff({ requestId: randomUUID(), goal: '首个合成任务', cardId: card.id, agentId: employee.id });
    const target = store.createHandoff({ requestId: randomUUID(), goal: '复用历史的合成任务', cardId: card.id, agentId: employee.id });
    const otherProjectCard = store.saveCard({ title: '另一项目合成卡', projectName: '另一个合成项目' });
    const crossProjectTarget = store.createHandoff({ requestId: randomUUID(), goal: '不得跨项目复用', cardId: otherProjectCard.id, agentId: employee.id });
    nativeGrant(store, source.id);
    const targetNative = nativeGrant(store, target.id);
    nativeGrant(store, crossProjectTarget.id);
    const sessionId = 'synthetic-managed-session';
    const sourceRequestId = randomUUID();
    const modelSelection = { source: 'dsh-default', selection: null };
    store.recordAgentSession({ employeeId: employee.id, taskId: source.id, sessionId, stage: 'terminal',
      scopeDigest: createHash('sha256').update('source').digest('hex'), modelSelection });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,
      execution_request_id=?,execution_started_at=? WHERE id=?`).run(sessionId, sourceRequestId, new Date().toISOString(), source.id);
    store.completeHandoffExecution(source.id, sessionId, { summary: '首个合成任务完成', metrics: [] }, sourceRequestId);

    const historyProjection = createManagedSessionHistoryProjection({ z });
    let history = historyProjection.init({ sessionId }, 0);
    for (const event of [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: sourceRequestId }, content: [{ type: 'text', text: 'synthetic source request' }] } },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'synthetic source response' }] } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ]) history = historyProjection.apply(history, event);
    let turnEvents;
    let resolveTurnEvents;
    const turnEventsReady = new Promise((resolve) => { resolveTurnEvents = resolve; });
    const definitions = new Map();
    const liveAgent = {
      id: sessionId,
      session: { id: sessionId, requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'synthetic-model' } }) },
      ctx: {
        on() { return () => {}; },
        tools: {
          modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
          get: (name) => definitions.get(name),
        },
      },
      async whenIdle() {},
    };
    const agentRegistry = { get: (id) => id === sessionId ? liveAgent : null };
    const product = await createDesktopProduct({ store, stateDir, agentRegistry,
      getModelCatalog: async () => ({ default: { provider: 'synthetic-provider', model: 'synthetic-model' },
        groups: [{ id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic' }] }] }),
      getManagedSessionHistoryState: () => history, resolveNativeTaskRequest: () => true });
    products.push(product);
    await expect(product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: crossProjectTarget.id, sessionId }]))
      .rejects.toThrow('managed-session-reuse-project-or-employee-mismatch');
    const preview = await product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: target.id, sessionId }]);
    expect(preview.lineage.map((item) => item.taskId)).toEqual([source.id]);
    const staleGrant = await product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId: target.id, sessionId,
      expiresAt: targetNative.expiresAt - 2, expectedPreviewDigest: preview.previewDigest }]);
    history = historyProjection.apply(history, { type: 'assistant/message', seq: 4,
      data: { message: { content: [{ type: 'text', text: 'synthetic next source event' }] } } });
    await expect(product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ mode: 'reuse', handoffId: target.id, sessionId, grantId: staleGrant.grantId }]))
      .rejects.toThrow('managed-session-history-grant-invalid');
    product.invokeOwnerAction('revokeManagedSessionHistoryGrant', [{ grantId: staleGrant.grantId }]);
    const refreshed = await product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: target.id, sessionId }]);
    const shared = await product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId: target.id, sessionId,
      expiresAt: targetNative.expiresAt - 1, expectedPreviewDigest: refreshed.previewDigest }]);
    const reserved = await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ mode: 'reuse', handoffId: target.id, sessionId, grantId: shared.grantId }]);
    expect(reserved).toMatchObject({ sourceSessionId: sessionId, targetHandoffId: target.id, status: 'reserved' });
    const sourceSession = store.getAgentSessionState({ employeeId: employee.id, taskId: source.id })[0];
    expect(store.getAgentSessionState({ employeeId: employee.id, taskId: target.id })[0]).toMatchObject({
      taskId: target.id, handoffId: target.id, sessionId, stage: 'idle',
      scopeDigest: reserved.targetScopeDigest, sourceTaskId: source.id, sourceScopeDigest: sourceSession.scopeDigest,
      sourceStage: 'terminal',
    });
    expect(reserved.targetScopeDigest).not.toBe(sourceSession.scopeDigest);
    const competingTarget = store.createHandoff({ requestId: randomUUID(), goal: '竞争占用同一合成会话', cardId: card.id, agentId: employee.id });
    nativeGrant(store, competingTarget.id);
    const competingPreview = await product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: competingTarget.id, sessionId }]);
    const competingGrant = await product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId: competingTarget.id, sessionId,
      expectedPreviewDigest: competingPreview.previewDigest, expiresAt: store.getNativeTextAuthorization(competingTarget.id).expiresAt - 1 }]);
    await expect(product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ mode: 'reuse', handoffId: competingTarget.id,
      sessionId, grantId: competingGrant.grantId }])).rejects.toThrow('managed-session-reuse-session-occupied');
    expect(store.getManagedSessionReuseForHandoff(competingTarget.id)).toBeNull();

    let createCount = 0;
    const prompts = [];
    let modelGateAllowed = false;
    const sessionController = {
      async create() { createCount += 1; throw new Error('reuse-must-not-create'); },
      async prompt(request) {
        prompts.push(request);
        history = historyProjection.apply(history, { type: 'turn/start', seq: 5, data: { turn: 2 } });
        history = historyProjection.apply(history, { type: 'user/message', seq: 6,
          data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } });
        const routeAdmission = await product.authorizeNativeModelRoute({ handoffId: target.id, sessionId,
          requestId: request.requestId, provider: 'synthetic-provider', model: 'synthetic-model' });
        const nativeAdmission = await product.authorizeNativeModelRequest({ sessionId, requestId: request.requestId,
          provider: 'synthetic-provider', model: 'synthetic-model' });
        modelGateAllowed = routeAdmission.authorized === true && nativeAdmission.authorized === true;
        turnEvents = [
          { type: 'turn/start', seq: 5, data: { turn: 2 } },
          { type: 'user/message', seq: 6, data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
          { type: 'assistant/message', seq: 7, data: { turn: 2, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '同一会话复用已完成', metrics: [] }) }] } } },
          { type: 'turn/end', seq: 8, data: { turn: 2, reason: { kind: 'completed' } } },
        ];
        resolveTurnEvents(turnEvents);
        return { accepted: true };
      },
      async *follow(_request, signal) {
        const ready = signal.aborted ? { aborted: true } : await Promise.race([
          turnEventsReady.then((events) => ({ events })),
          new Promise((resolve) => signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true })),
        ]);
        if (!ready.aborted) yield { type: 'snapshot', cursor: 8, records: ready.events.map((event) => ({ type: 'event', event })), hasMore: false };
      },
      async page() { return { records: [], hasMore: false }; },
    };
    const runtimeStatuses = [];
    const contextGovernance = { get: () => null, saveCheckpointAsAgent() {}, prepareRotationAsAgent() {}, readResumePacket() {},
      recordRuntimeStatus: (handoffId, status) => { runtimeStatuses.push({ handoffId, ...status }); return {}; } };
    const executor = new HandoffExecutor({ store, sessionController, agentRegistry, cwd: stateDir, contextGovernance,
      defineTool: (definition) => definition, resolveExecutionModel: async () => modelSelection,
      authorizeNativeTaskRequest: () => true, authorizeNativeModelRoute: (input) => product.authorizeNativeModelRoute(input),
      loadTaskMemoryForPrompt: async () => ({ status: 'no-matching-documents', documents: [] }),
      getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true, nativeAuthorizationReady: true, requestIdentityReady: true }),
      verifyManagedSessionReuse: (input) => product.verifyManagedSessionReuse(input),
      additionalAgentTools: [{ nativeTextAccess: true, install: () => () => {}, allows: () => false }],
    });
    try {
      store.queueHandoffExecution(target.id);
      expect(() => store.assertExecutionIsolation({ handoffId: target.id, phase: 'claim', requestId: randomUUID(), sessionId })).not.toThrow();
      const started = await executor.start(target.id);
      expect(started.execution.status, started.execution.error ?? JSON.stringify(started.execution.queue)).toBe('running');
      expect(createCount).toBe(0);
      expect(prompts).toHaveLength(1);
      expect(prompts[0].sessionId).toBe(sessionId);
      expect(prompts[0].requestId).not.toBe(sourceRequestId);
      expect(modelGateAllowed).toBe(true);
      expect(store.getNativeTextAuthorization(target.id).modelRequests).toBe(1);
      await waitFor(() => store.getHandoff(target.id).execution.status === 'completed');
      expect(store.getHandoff(target.id).execution).toMatchObject({ status: 'completed', sessionId,
        error: null, diagnostic: null, result: { summary: '同一会话复用已完成', metrics: [] } });
      expect(product.invokeOwnerAction('getManagedSessionReuseChoice', [target.id]).selection)
        .toMatchObject({ sourceSessionId: sessionId, status: 'completed' });
      expect(store.getAgentSessionState({ employeeId: employee.id, taskId: target.id })[0])
        .toMatchObject({ stage: 'terminal', scopeDigest: reserved.targetScopeDigest, sourceTaskId: source.id });
      expect(store.getAgentSessionState({ employeeId: employee.id, taskId: source.id })[0])
        .toMatchObject({ sessionId, taskId: source.id, scopeDigest: sourceSession.scopeDigest, stage: 'terminal' });
      expect(runtimeStatuses).toContainEqual(expect.objectContaining({ handoffId: target.id, stage: 'terminal',
        progress: 'DSH 回合已完成；结构化结果已由工作台校验并保存。' }));
    } finally {
      await executor.dispose();
    }
    expect(store.getManagedSessionReuseForHandoff(target.id).status).toBe('completed');
  });

  it('starts a fresh session after an Owner explicitly changes a reserved reuse choice to new', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-session-choice-new-'));
    roots.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
    const card = store.saveCard({ title: '合成新会话目标', projectName: '合成项目', description: '合成说明' });
    const employee = await store.createAgent({ name: '合成项目执行员', projectName: '合成项目', description: '只处理当前目标' });
    store.saveCard({ ...card, responsibleAgentId: employee.id });
    const source = store.createHandoff({ requestId: randomUUID(), goal: '首个合成任务', cardId: card.id, agentId: employee.id });
    const target = store.createHandoff({ requestId: randomUUID(), goal: '先选复用后改为新建', cardId: card.id, agentId: employee.id });
    nativeGrant(store, source.id);
    nativeGrant(store, target.id);
    const sourceSessionId = 'synthetic-source-session-for-switch';
    const sourceRequestId = randomUUID();
    const modelSelection = { source: 'dsh-default', selection: null };
    store.recordAgentSession({ employeeId: employee.id, taskId: source.id, sessionId: sourceSessionId, stage: 'terminal',
      scopeDigest: createHash('sha256').update('source-scope').digest('hex'), modelSelection });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,
      execution_request_id=?,execution_started_at=? WHERE id=?`).run(sourceSessionId, sourceRequestId, new Date().toISOString(), source.id);
    store.completeHandoffExecution(source.id, sourceSessionId, { summary: '源任务已完成', metrics: [] }, sourceRequestId);

    const historyProjection = createManagedSessionHistoryProjection({ z });
    const history = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: sourceRequestId } } },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'synthetic source response' }] } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ].reduce((state, event) => historyProjection.apply(state, event), historyProjection.init({ id: sourceSessionId, isSeeded: false }, 0));
    const agentMap = new Map();
    let idleBarrier = null;
    const oldAgent = { id: sourceSessionId, session: { id: sourceSessionId,
      requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'synthetic-model' } }) },
    ctx: { on() { return () => {}; }, tools: { modeFor: () => 'native', register() { return () => {}; }, get: () => null } },
    async whenIdle() { if (idleBarrier) await idleBarrier(); } };
    agentMap.set(sourceSessionId, oldAgent);
    const agentRegistry = { get: (id) => agentMap.get(id) ?? null };
    let sessionController;
    const appliedPresets = new Map();
    const workspaceSessionIds = new Set();
    let liveWorkspacePath = stateDir;
    let nativePresetSpec = { sandbox: 'workspace-write', approval: 'ask' };
    let changePresetOnNextCreate = false;
    let changePresetBeforePrompt = false;
    const nativeSessionSettings = createDshNativeSessionSettings({
      sessionController: { create: (input) => sessionController.create(input) }, agentRegistry,
      getService: (name) => name === 'workspaceRegistry'
        ? { list: () => [{ id: 'workspace-synthetic', path: liveWorkspacePath, title: 'Synthetic workspace' }],
          get: (id) => id === 'workspace-synthetic' ? { id, path: liveWorkspacePath, title: 'Synthetic workspace',
            sessionIds: [...workspaceSessionIds] } : undefined }
        : name === 'permissionPresets'
          ? { catalog: () => ({ options: [{ value: 'workspace-write', name: 'Workspace Write' }] }),
            resolve: () => nativePresetSpec,
            set: (session, preset) => appliedPresets.set(session.id, preset),
            current: (session) => appliedPresets.get(session.id) ?? 'workspace-write' }
          : null,
    });
    const product = await createDesktopProduct({ store, stateDir, agentRegistry, nativeSessionSettings,
      getModelCatalog: async () => ({ default: { provider: 'synthetic-provider', model: 'synthetic-model' },
        groups: [{ id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic' }] }] }),
      getManagedSessionHistoryState: (sessionId) => sessionId === sourceSessionId ? history : null,
      resolveNativeTaskRequest: () => true });
    products.push(product);
    const assertExecutionIsolation = store.assertExecutionIsolation.bind(store);
    let forceNonNativeProofFor = null;
    store.assertExecutionIsolation = (input) => {
      const proof = assertExecutionIsolation(input);
      return forceNonNativeProofFor === input.handoffId && input.phase === 'create'
        ? { ...proof, mode: 'trusted-scope-proof', runnerId: 'synthetic-runner' } : proof;
    };
    const preview = await product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: target.id, sessionId: sourceSessionId }]);
    const shared = await product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId: target.id, sessionId: sourceSessionId,
      expectedPreviewDigest: preview.previewDigest, expiresAt: store.getNativeTextAuthorization(target.id).expiresAt - 1 }]);
    await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: target.id, mode: 'reuse', sessionId: sourceSessionId, grantId: shared.grantId }]);
    expect(await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: target.id, mode: 'new',
      workspaceId: 'workspace-synthetic', permissionPreset: 'workspace-write' }]))
      .toMatchObject({ mode: 'new', handoffId: target.id });
    expect(product.invokeOwnerAction('getManagedSessionReuseChoice', [target.id])).toMatchObject({
      executionChoice: { nativeSessionSettings: { workspaceId: 'workspace-synthetic', permissionPreset: 'workspace-write',
        nativeAuthorizationId: store.getNativeTextAuthorization(target.id).authorizationId } },
      nativeSessionSettingsPathMatches: true,
    });
    expect(store.getManagedSessionReuseForHandoff(target.id).status).toBe('cancelled');

    let createCount = 0;
    let modelAuthorization = null;
    let requestId = null;
    let sessionId = null;
    let turnEvents = [];
    let promptCount = 0;
    let resolveTurnEvents;
    const turnEventsReady = new Promise((resolve) => { resolveTurnEvents = resolve; });
    sessionController = {
      async create(input) {
        createCount += 1;
        expect(input.workspaceId).toBe('workspace-synthetic');
        if (changePresetOnNextCreate) {
          nativePresetSpec = { sandbox: 'read-only', approval: 'ask' };
          changePresetOnNextCreate = false;
        }
        sessionId = input.sessionId;
        workspaceSessionIds.add(sessionId);
        const tools = new Map();
        agentMap.set(sessionId, { id: sessionId, session: { id: sessionId, header: { cwd: stateDir },
          requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'synthetic-model' } }) },
        ctx: { on() { return () => {}; }, tools: { modeFor: () => 'native', register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); }, get: (name) => tools.get(name) } },
        async whenIdle() {} });
        return { sessionId };
      },
      async prompt(request) {
        promptCount += 1;
        requestId = request.requestId;
        const route = await product.authorizeNativeModelRoute({ handoffId: target.id, sessionId, requestId,
          provider: 'synthetic-provider', model: 'synthetic-model' });
        modelAuthorization = await product.authorizeNativeModelRequest({ sessionId, requestId,
          provider: 'synthetic-provider', model: 'synthetic-model' });
        expect(route.authorized).toBe(true);
        expect(modelAuthorization.authorized).toBe(true);
        turnEvents = [
          { type: 'turn/start', seq: 0, data: { turn: 1 } },
          { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: requestId }, content: request.content } },
          { type: 'assistant/message', seq: 2, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '使用目标自己的 Native 授权', metrics: [] }) }] } } },
          { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
        ];
        resolveTurnEvents(turnEvents);
        return { accepted: true };
      },
      async *follow(_request, signal) {
        const ready = signal.aborted ? { aborted: true } : await Promise.race([
          turnEventsReady.then((events) => ({ events })),
          new Promise((resolve) => signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true })),
        ]);
        if (!ready.aborted) yield { type: 'snapshot', cursor: 3, records: ready.events.map((event) => ({ type: 'event', event })), hasMore: false };
      },
      async page() { return { records: [], hasMore: false }; },
    };
    const sessionLifecycle = new SessionLifecycle({ store, sessionController, agentRegistry, contextGovernance: product.contextGovernance });
    const executor = new HandoffExecutor({ store, sessionController, agentRegistry, cwd: stateDir, nativeSessionSettings, sessionTitle: createSessionTitle(),
      contextGovernance: product.contextGovernance,
      sessionLifecycle, defineTool: (definition) => definition, resolveExecutionModel: async () => modelSelection,
      authorizeNativeTaskRequest: () => true, authorizeNativeModelRoute: (input) => product.authorizeNativeModelRoute(input),
      getGoalWorkflowDecisionContext: () => {
        if (changePresetBeforePrompt) {
          nativePresetSpec = { sandbox: 'read-only', approval: 'ask' };
          changePresetBeforePrompt = false;
        }
        return null;
      },
      loadTaskMemoryForPrompt: async () => ({ status: 'no-matching-documents', documents: [] }),
      getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true, nativeAuthorizationReady: true, requestIdentityReady: true }),
      additionalAgentTools: [{ nativeTextAccess: true, install: () => () => {}, allows: () => false }],
      verifyManagedSessionReuse: (input) => product.verifyManagedSessionReuse(input) });
    try {
      await executor.start(target.id);
      expect(createCount).toBe(1);
      expect(appliedPresets.get(sessionId)).toBe('workspace-write');
      expect(sessionId).not.toBe(sourceSessionId);
      expect(requestId).toBeTruthy();
      expect(modelAuthorization).toMatchObject({ authorized: true, modelRequest: 1 });
      expect(store.getNativeTextAuthorization(target.id).modelRequests).toBe(1);
      await waitFor(() => store.getHandoff(target.id).execution.status === 'completed');
      expect(store.getHandoff(target.id).execution).toMatchObject({ status: 'completed', sessionId,
        result: { summary: '使用目标自己的 Native 授权', metrics: [] } });
      expect(product.invokeOwnerAction('getManagedSessionReuseChoice', [target.id]).executionChoice.mode).toBe('new');
      expect(store.getAgentSessionState({ employeeId: employee.id, taskId: target.id })[0].sourceTaskId).toBeUndefined();
      await executor.scheduler.terminal(target.id);

      const staleWorkspaceTarget = store.createHandoff({ requestId: randomUUID(), goal: '工作区身份变化时不发送提示', cardId: card.id, agentId: employee.id });
      nativeGrant(store, staleWorkspaceTarget.id);
      await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: staleWorkspaceTarget.id, mode: 'new',
        workspaceId: 'workspace-synthetic', permissionPreset: 'workspace-write' }]);
      liveWorkspacePath = `${stateDir}-changed`;
      expect(product.invokeOwnerAction('getManagedSessionReuseChoice', [staleWorkspaceTarget.id])).toMatchObject({
        mode: 'unselected', nativeSessionSettingsPathMatches: false,
      });
      await executor.start(staleWorkspaceTarget.id);
      expect(createCount).toBe(1);
      expect(promptCount).toBe(1);
      expect(store.getNativeTextAuthorization(staleWorkspaceTarget.id).modelRequests).toBe(0);
      expect(store.getHandoff(staleWorkspaceTarget.id).execution.status).not.toBe('running');

      liveWorkspacePath = stateDir;
      nativePresetSpec = { sandbox: 'workspace-write', approval: 'ask' };
      const stalePresetTarget = store.createHandoff({ requestId: randomUUID(), goal: '原生预设含义变化时不发送提示', cardId: card.id, agentId: employee.id });
      nativeGrant(store, stalePresetTarget.id);
      await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: stalePresetTarget.id, mode: 'new',
        workspaceId: 'workspace-synthetic', permissionPreset: 'workspace-write' }]);
      nativePresetSpec = { sandbox: 'read-only', approval: 'ask' };
      expect(product.invokeOwnerAction('getManagedSessionReuseChoice', [stalePresetTarget.id])).toMatchObject({
        mode: 'unselected', nativeSessionSettingsPathMatches: false,
      });
      nativePresetSpec = { sandbox: 'workspace-write', approval: 'ask' };
      expect(product.invokeOwnerAction('getManagedSessionReuseChoice', [stalePresetTarget.id])).toMatchObject({
        mode: 'new', nativeSessionSettingsPathMatches: true,
      });
      changePresetOnNextCreate = true;
      await executor.start(stalePresetTarget.id);
      nativePresetSpec = { sandbox: 'workspace-write', approval: 'ask' };
      expect(createCount).toBe(2);
      expect(promptCount).toBe(1);
      expect(store.getNativeTextAuthorization(stalePresetTarget.id).modelRequests).toBe(0);
      expect(store.getHandoff(stalePresetTarget.id).execution.status).not.toBe('running');

      nativePresetSpec = { sandbox: 'workspace-write', approval: 'ask' };
      const changedBeforePromptTarget = store.createHandoff({ requestId: randomUUID(), goal: '发送提示前预设变化时不发送提示', cardId: card.id, agentId: employee.id });
      nativeGrant(store, changedBeforePromptTarget.id);
      await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: changedBeforePromptTarget.id, mode: 'new',
        workspaceId: 'workspace-synthetic', permissionPreset: 'workspace-write' }]);
      changePresetBeforePrompt = true;
      await executor.start(changedBeforePromptTarget.id);
      nativePresetSpec = { sandbox: 'workspace-write', approval: 'ask' };
      expect(createCount).toBe(3);
      expect(promptCount).toBe(1);
      expect(store.getNativeTextAuthorization(changedBeforePromptTarget.id).modelRequests).toBe(0);
      expect(store.getHandoff(changedBeforePromptTarget.id).execution.status).not.toBe('running');

      const nonNativeProofTarget = store.createHandoff({ requestId: randomUUID(), goal: '原生设置不可搭配非Native执行证明', cardId: card.id, agentId: employee.id });
      nativeGrant(store, nonNativeProofTarget.id);
      await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: nonNativeProofTarget.id, mode: 'new',
        workspaceId: 'workspace-synthetic', permissionPreset: 'workspace-write' }]);
      forceNonNativeProofFor = nonNativeProofTarget.id;
      await executor.start(nonNativeProofTarget.id);
      forceNonNativeProofFor = null;
      expect(createCount).toBe(3);
      expect(promptCount).toBe(1);
      expect(store.getNativeTextAuthorization(nonNativeProofTarget.id).modelRequests).toBe(0);
      expect(store.getHandoff(nonNativeProofTarget.id).execution.status).not.toBe('running');

      const raceTarget = store.createHandoff({ requestId: randomUUID(), goal: '撤回历史授权后不得发送提示', cardId: card.id, agentId: employee.id });
      nativeGrant(store, raceTarget.id);
      const racePreview = await product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: raceTarget.id, sessionId: sourceSessionId }]);
      const raceGrant = await product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId: raceTarget.id, sessionId: sourceSessionId,
        expectedPreviewDigest: racePreview.previewDigest, expiresAt: store.getNativeTextAuthorization(raceTarget.id).expiresAt - 1 }]);
      await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: raceTarget.id, mode: 'reuse',
        sessionId: sourceSessionId, grantId: raceGrant.grantId }]);
      let signalIdle;
      let releaseIdle;
      const idleReached = new Promise((resolve) => { signalIdle = resolve; });
      const idleReleased = new Promise((resolve) => { releaseIdle = resolve; });
      idleBarrier = async () => { signalIdle(); await idleReleased; idleBarrier = null; };
      const raceRun = executor.start(raceTarget.id);
      await idleReached;
      await waitFor(() => store.getHandoff(raceTarget.id).execution.status === 'starting');
      expect(store.getManagedSessionReuseForHandoff(raceTarget.id).status).toBe('starting');
      expect(product.invokeOwnerAction('revokeManagedSessionHistoryGrant', [{ grantId: raceGrant.grantId }])).toMatchObject({ revoked: true });
      releaseIdle();
      const blocked = await raceRun;
      expect(blocked.execution).toMatchObject({ status: 'queued_paused', queue: { state: 'queued_paused' } });
      expect(store.getManagedSessionReuseForHandoff(raceTarget.id).status).toBe('unknown');
      expect(createCount).toBe(3);
      expect(promptCount).toBe(1);
      await expect(product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: raceTarget.id, mode: 'new' }]))
        .rejects.toThrow('managed-session-choice-no-longer-pending');
    } finally { await executor.dispose(); }
  });

  it('lets a running Native parent choose an Owner-authorized direct child reuse through its installed tool', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-session-agent-choice-'));
    roots.push(stateDir);
    const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(store);
    ensureDefaultOrganization(store);
    store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
    const card = store.saveCard({ title: '合成父任务卡', projectName: '合成项目', description: '合成说明' });
    const employee = await store.createAgent({ name: '合成会话选择员', projectName: null, description: '执行父任务' });
    const otherEmployee = await store.createAgent({ name: '合成其他执行员', projectName: '合成项目', description: '不得越权选择' });
    store.saveCard({ ...card, responsibleAgentId: employee.id });
    const source = store.createHandoff({ requestId: randomUUID(), goal: '已完成的来源任务', cardId: card.id, agentId: employee.id });
    const parent = store.createHandoff({ requestId: randomUUID(), goal: '正在执行的合成父任务', cardId: card.id, agentId: employee.id });
    nativeGrant(store, source.id);
    const parentNative = nativeGrant(store, parent.id, 'synthetic-provider', 'synthetic-model', 1);
    const sourceSessionId = 'synthetic-agent-choice-history-session';
    const sourceRequestId = randomUUID();
    const modelSelection = { source: 'dsh-default', selection: null };
    store.recordAgentSession({ employeeId: employee.id, taskId: source.id, sessionId: sourceSessionId, stage: 'terminal',
      scopeDigest: createHash('sha256').update('agent-choice-source').digest('hex'), modelSelection });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,
      execution_request_id=?,execution_started_at=? WHERE id=?`).run(sourceSessionId, sourceRequestId, new Date().toISOString(), source.id);
    store.completeHandoffExecution(source.id, sourceSessionId, { summary: '历史任务完成', metrics: [] }, sourceRequestId);
    const projection = createManagedSessionHistoryProjection({ z });
    let history = projection.init({ id: sourceSessionId, isSeeded: false }, 0);
    for (const event of [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: sourceRequestId }, content: [{ type: 'text', text: 'synthetic source' }] } },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'synthetic result' }] } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ]) history = projection.apply(history, event);

    const definitionsBySession = new Map();
    const agents = new Map();
    const sourceAgent = { id: sourceSessionId, session: { id: sourceSessionId,
      requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'synthetic-model' } }) },
    ctx: { on() { return () => {}; }, tools: { modeFor: () => 'native', register(definition) {
      const tools = definitionsBySession.get(sourceSessionId) ?? new Map(); tools.set(definition.name, definition); definitionsBySession.set(sourceSessionId, tools);
      return () => tools.delete(definition.name);
    }, get(name) { return definitionsBySession.get(sourceSessionId)?.get(name) ?? null; } } }, async whenIdle() {} };
    agents.set(sourceSessionId, sourceAgent);
    const lockedSource = store.createHandoff({ requestId: randomUUID(), goal: '撤回竞态专用历史来源', cardId: card.id, agentId: employee.id });
    nativeGrant(store, lockedSource.id);
    const lockedSessionId = 'synthetic-agent-choice-revocation-session';
    const lockedSourceRequestId = randomUUID();
    store.recordAgentSession({ employeeId: employee.id, taskId: lockedSource.id, sessionId: lockedSessionId, stage: 'terminal',
      scopeDigest: createHash('sha256').update('agent-choice-revocation-source').digest('hex'), modelSelection });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,
      execution_request_id=?,execution_started_at=? WHERE id=?`).run(lockedSessionId, lockedSourceRequestId, new Date().toISOString(), lockedSource.id);
    store.completeHandoffExecution(lockedSource.id, lockedSessionId, { summary: '竞态来源已完成', metrics: [] }, lockedSourceRequestId);
    const lockedProjection = createManagedSessionHistoryProjection({ z });
    let lockedHistory = lockedProjection.init({ id: lockedSessionId, isSeeded: false }, 0);
    for (const event of [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: lockedSourceRequestId }, content: [{ type: 'text', text: 'synthetic locked source' }] } },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'synthetic locked result' }] } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ]) lockedHistory = lockedProjection.apply(lockedHistory, event);
    let lockedIdle = null;
    const lockedSourceAgent = { id: lockedSessionId, session: { id: lockedSessionId,
      requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'synthetic-model' } }) },
    async whenIdle() { if (lockedIdle) await lockedIdle(); } };
    agents.set(lockedSessionId, lockedSourceAgent);
    let currentActor = null;
    const agentRegistry = { get: (id) => agents.get(id) ?? null, currentInitiator: () => currentActor };
    let executor = null;
    const product = await createDesktopProduct({ store, stateDir, agentRegistry,
      resolveAgentContext: (input) => executor?.resolveAgentContext(input) ?? null,
      defineTool: (definition) => definition,
      getModelCatalog: async () => ({ default: { provider: 'synthetic-provider', model: 'synthetic-model' },
        groups: [{ id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic' }] }] }),
      getManagedSessionHistoryState: (sessionId) => sessionId === sourceSessionId ? history
        : sessionId === lockedSessionId ? lockedHistory : null,
      resolveNativeTaskRequest: () => true });
    products.push(product);
    const planned = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'plan', steps: [
      { title: '复用来源会话', acceptance: '由父任务执行者选择' },
      { title: 'Owner已选择的新会话', acceptance: 'Agent不得覆盖Owner选择' },
      { title: '其他员工子任务', acceptance: '不得由当前员工选择' },
      { title: '跨项目子任务', acceptance: '不得越项目选择' },
      { title: '撤回授权子任务', acceptance: '排除已撤回历史' },
      { title: '过期授权子任务', acceptance: '排除已过期历史' },
      { title: '游标变化子任务', acceptance: '排除过期游标历史' },
      { title: '父授权撤回竞态子任务', acceptance: '授权变化后不落选择' },
    ] }]);
    const child1 = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'dispatch', stepId: planned.steps[0].id }]).steps[0].childHandoffId;
    const child2 = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'dispatch', stepId: planned.steps[1].id }]).steps[1].childHandoffId;
    const child3 = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'dispatch', stepId: planned.steps[2].id, agentId: otherEmployee.id }]).steps[2].childHandoffId;
    const child4 = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'dispatch', stepId: planned.steps[3].id }]).steps[3].childHandoffId;
    const child5 = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'dispatch', stepId: planned.steps[4].id }]).steps[4].childHandoffId;
    const child6 = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'dispatch', stepId: planned.steps[5].id }]).steps[5].childHandoffId;
    const child7 = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'dispatch', stepId: planned.steps[6].id }]).steps[6].childHandoffId;
    const child8 = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: parent.id, action: 'dispatch', stepId: planned.steps[7].id }]).steps[7].childHandoffId;
    const foreignCard = store.saveCard({ title: '合成其他项目卡', projectName: '另一个项目', description: 'scope drift fixture' });
    const foreignTarget = store.getHandoff(child4);
    store.db.prepare('UPDATE workbench_handoffs SET card_id=?,snapshot_json=? WHERE id=?')
      .run(foreignCard.id, JSON.stringify({ ...foreignTarget.snapshot, card: { ...foreignCard, projectName: foreignCard.projectName } }), child4);
    const targetNative = nativeGrant(store, child1);
    nativeGrant(store, child2);
    nativeGrant(store, child3);
    nativeGrant(store, child4);
    const child5Native = nativeGrant(store, child5);
    const child6Native = nativeGrant(store, child6);
    const child7Native = nativeGrant(store, child7);
    const child8Native = nativeGrant(store, child8);
    const ownerPreview = await product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: child1, sessionId: sourceSessionId }]);
    let historyGrant = await product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId: child1,
      sessionId: sourceSessionId, expectedPreviewDigest: ownerPreview.previewDigest, expiresAt: targetNative.expiresAt - 1 }]);
    const issueGrant = async (handoffId, sessionId, expiresAt) => {
      const preview = await product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId, sessionId }]);
      return product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId, sessionId,
        expectedPreviewDigest: preview.previewDigest, expiresAt }]);
    };
    const revokedGrant = await issueGrant(child5, sourceSessionId, child5Native.expiresAt - 1);
    product.invokeOwnerAction('revokeManagedSessionHistoryGrant', [{ grantId: revokedGrant.grantId }]);
    const expiredGrant = await issueGrant(child6, sourceSessionId, child6Native.expiresAt - 1);
    store.db.prepare('UPDATE workbench_managed_session_history_grants SET expires_at=? WHERE grant_id=?')
      .run(Date.now() - 1, expiredGrant.grantId);
    const staleCursorGrant = await issueGrant(child7, sourceSessionId, child7Native.expiresAt - 1);
    const raceGrant = await issueGrant(child8, lockedSessionId, child8Native.expiresAt - 1);
    history = projection.apply(history, { type: 'turn/start', seq: 4, data: { turn: 2 } });
    history = projection.apply(history, { type: 'assistant/message', seq: 5,
      data: { turn: 2, message: { content: [{ type: 'text', text: 'history cursor advanced' }] } } });
    history = projection.apply(history, { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } });
    product.invokeOwnerAction('revokeManagedSessionHistoryGrant', [{ grantId: historyGrant.grantId }]);
    const refreshedOwnerPreview = await product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: child1, sessionId: sourceSessionId }]);
    historyGrant = await product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId: child1,
      sessionId: sourceSessionId, expectedPreviewDigest: refreshedOwnerPreview.previewDigest, expiresAt: targetNative.expiresAt - 1 }]);
    await product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: child2, mode: 'new' }]);
    const unrelated = store.createHandoff({ requestId: randomUUID(), goal: '无关任务', cardId: card.id, agentId: employee.id });
    nativeGrant(store, unrelated.id);

    let creates = 0;
    let promptsSent = 0;
    let parentToolCalls = 0;
    let parentSessionId = null;
    let currentStreamEvents = null;
    let resolveCurrentStream;
    let currentStreamReady;
    const resetStream = () => {
      currentStreamEvents = null;
      currentStreamReady = new Promise((resolve) => { resolveCurrentStream = resolve; });
    };
    resetStream();
    const sessionController = {
      async create(input) {
        creates += 1;
        const sessionId = input.sessionId;
        if (creates === 1) parentSessionId = sessionId;
        const tools = new Map();
        const agent = { id: sessionId, session: { id: sessionId,
          requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'synthetic-model' } }) },
        ctx: { on() { return () => {}; }, tools: { modeFor: () => 'native', register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); }, get: (name) => tools.get(name) } },
        async whenIdle() {} };
        agents.set(sessionId, agent);
        return { sessionId };
      },
      async prompt(request) {
        promptsSent += 1;
        const handoffId = store.db.prepare('SELECT id FROM workbench_handoffs WHERE execution_session_id=? AND execution_request_id=?')
          .get(request.sessionId, request.requestId)?.id;
        if (request.sessionId === sourceSessionId) {
          history = projection.apply(history, { type: 'turn/start', seq: 7, data: { turn: 3 } });
          history = projection.apply(history, { type: 'user/message', seq: 8,
            data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } });
        }
        const route = await product.authorizeNativeModelRoute({ handoffId, sessionId: request.sessionId, requestId: request.requestId,
          provider: 'synthetic-provider', model: 'synthetic-model' });
        expect(route.authorized).toBe(true);
        const admission = await product.authorizeNativeModelRequest({ sessionId: request.sessionId, requestId: request.requestId,
          provider: 'synthetic-provider', model: 'synthetic-model' });
        expect(admission.authorized).toBe(true);
        if (handoffId === parent.id) {
          const secondAdmission = await product.authorizeNativeModelRequest({ sessionId: request.sessionId, requestId: request.requestId,
            provider: 'synthetic-provider', model: 'synthetic-model' });
          expect(secondAdmission.authorized).toBe(false);
          expect(store.getNativeTextAuthorization(parent.id).modelRequests).toBe(1);
        }
        const baseSeq = request.sessionId === sourceSessionId ? 7 : 0;
        const events = [
          { type: 'turn/start', seq: baseSeq, data: { turn: 1 } },
          { type: 'user/message', seq: baseSeq + 1, data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
        ];
        if (handoffId === parent.id) {
          const agent = agents.get(request.sessionId);
          const definition = agent.ctx.tools.get('workbench_choose_managed_session');
          expect(definition).toBeTruthy();
          expect(product.additionalAgentTools[1].nativeTextAccess).toBe(true);
          expect(typeof product.additionalAgentTools[1].allows).toBe('function');
          currentActor = agent;
          const listed = JSON.parse((await definition.execute({ operation: 'list', targetHandoffId: child1 }, { agent, name: definition.name })).result);
          expect(listed.choices.map((item) => item.mode)).toEqual(['new', 'reuse']);
          const selected = JSON.parse((await definition.execute({ operation: 'choose-reuse', targetHandoffId: child1,
            sessionId: sourceSessionId, historyGrantId: historyGrant.grantId }, { agent, name: definition.name })).result);
          expect(selected.status).toBe('reserved');
          parentToolCalls += 2;
          await expect(definition.execute({ operation: 'choose-new', targetHandoffId: child2 }, { agent, name: definition.name }))
            .rejects.toThrow('managed-session-agent-choice-already-selected');
          await expect(definition.execute({ operation: 'list', targetHandoffId: unrelated.id }, { agent, name: definition.name }))
            .rejects.toThrow('managed-session-choice-direct-child-required');
          await expect(definition.execute({ operation: 'choose-new', targetHandoffId: child3 }, { agent, name: definition.name }))
            .rejects.toThrow('managed-session-agent-choice-scope-invalid');
          await expect(definition.execute({ operation: 'list', targetHandoffId: child4 }, { agent, name: definition.name }))
            .rejects.toThrow('managed-session-agent-choice-scope-invalid');
          for (const [targetHandoffId, grantId] of [[child5, revokedGrant.grantId], [child6, expiredGrant.grantId], [child7, staleCursorGrant.grantId]]) {
            const options = JSON.parse((await definition.execute({ operation: 'list', targetHandoffId }, { agent, name: definition.name })).result);
            expect(options.choices).toEqual([{ mode: 'new' }]);
            expect(store.getManagedSessionExecutionChoice(targetHandoffId)).toBeNull();
            expect(store.db.prepare('SELECT grant_id FROM workbench_managed_session_history_grants WHERE grant_id=?').get(grantId)).toBeTruthy();
          }
          const freshSession = JSON.parse((await definition.execute({ operation: 'choose-new', targetHandoffId: child5 }, { agent, name: definition.name })).result);
          expect(freshSession).toMatchObject({ mode: 'new', handoffId: child5, choiceSource: 'agent' });
          expect(store.getHandoff(child5).execution).toMatchObject({ status: 'pending', queue: null });
          parentToolCalls += 4;
          let signalLockedIdle;
          let releaseLockedIdle;
          const lockedIdleReached = new Promise((resolve) => { signalLockedIdle = resolve; });
          const lockedIdleReleased = new Promise((resolve) => { releaseLockedIdle = resolve; });
          lockedIdle = async () => { signalLockedIdle(); await lockedIdleReleased; lockedIdle = null; };
          const raceChoice = definition.execute({ operation: 'choose-reuse', targetHandoffId: child8,
            sessionId: lockedSessionId, historyGrantId: raceGrant.grantId }, { agent, name: definition.name });
          await lockedIdleReached;
          const parentRevoked = product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: parent.id,
            authorizationId: parentNative.authorizationId }]);
          expect(parentRevoked).toMatchObject({ revoked: true, authorization: { status: 'revoked' } });
          releaseLockedIdle();
          await expect(raceChoice).rejects.toThrow('managed-session-agent-choice-scope-invalid');
          expect(store.getManagedSessionExecutionChoice(child8)).toBeNull();
          expect(store.getManagedSessionReuseForHandoff(child8)).toBeNull();
          currentActor = null;
          events.push({ type: 'assistant/message', seq: 2, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '父任务已完成选择', metrics: [] }) }] } } },
            { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } });
        } else {
          const seq = baseSeq + 2;
          events.push({ type: 'assistant/message', seq, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '复用并使用子任务独立Native授权', metrics: [] }) }] } } },
            { type: 'turn/end', seq: seq + 1, data: { turn: 1, reason: { kind: 'completed' } } });
          if (request.sessionId === sourceSessionId) {
            history = projection.apply(history, events[2]);
            history = projection.apply(history, events[3]);
          }
        }
        currentStreamEvents = events;
        resolveCurrentStream?.(events);
        return { accepted: true };
      },
      async *follow(_request, signal) {
        const events = signal.aborted ? null : currentStreamEvents ?? await Promise.race([
          currentStreamReady,
          new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true })),
        ]);
        if (events) yield { type: 'snapshot', cursor: events.length - 1, records: events.map((event) => ({ type: 'event', event })), hasMore: false };
      },
      async page() { return { records: [], hasMore: false }; },
    };
    const sessionLifecycle = new SessionLifecycle({ store, sessionController, agentRegistry, contextGovernance: product.contextGovernance });
    executor = new HandoffExecutor({ store, sessionController, agentRegistry, cwd: stateDir, sessionTitle: createSessionTitle(), contextGovernance: product.contextGovernance,
      sessionLifecycle, defineTool: (definition) => definition, resolveExecutionModel: async () => modelSelection,
      authorizeNativeTaskRequest: () => true, authorizeNativeModelRoute: (input) => product.authorizeNativeModelRoute(input),
      authorizeNativeToolOperation: (input) => product.authorizeNativeToolOperation(input),
      resolveAdditionalAgentContext: product.resolveAdditionalAgentContext,
      loadTaskMemoryForPrompt: async () => ({ status: 'no-matching-documents', documents: [] }),
      getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true, nativeAuthorizationReady: true, requestIdentityReady: true }),
      additionalAgentTools: product.additionalAgentTools, verifyManagedSessionReuse: (input) => product.verifyManagedSessionReuse(input) });
    try {
      const queuedParent = store.queueHandoffExecution(parent.id);
      expect(queuedParent.execution.queue?.state, JSON.stringify(queuedParent.execution)).toBe('queued');
      resetStream();
      await executor.start(parent.id);
      await waitFor(() => store.getHandoff(parent.id).execution.status === 'completed');
      const parentResult = store.getHandoff(parent.id);
      expect(parentResult.execution.status).toBe('completed');
      expect(parentToolCalls).toBe(6);
      expect(store.getManagedSessionExecutionChoice(child1)).toMatchObject({ mode: 'reuse', choiceSource: 'agent' });
      expect(creates).toBe(1);
      expect(store.getNativeTextAuthorization(parent.id).modelRequests).toBe(1);
      expect(store.getHandoff(child1).execution).toMatchObject({ status: 'pending', queue: null });
      resetStream();
      await executor.start(child1);
      await waitFor(() => store.getHandoff(child1).execution.status === 'completed');
      const childResult = store.getHandoff(child1);
      expect(childResult.execution.status).toBe('completed');
      expect(childResult.execution.sessionId).toBe(sourceSessionId);
      expect(creates).toBe(1);
      expect(promptsSent).toBe(2);
      expect(store.getNativeTextAuthorization(child1).modelRequests).toBe(1);
      expect(store.getManagedSessionReuseForHandoff(child1).status).toBe('completed');
      await executor.scheduler.terminal(parent.id);
      await executor.scheduler.terminal(child1);
    } finally { await executor.dispose(); }
    expect(parentSessionId).toBeTruthy();
    expect(agents.get(parentSessionId).ctx.tools.get('workbench_choose_managed_session') ?? null).toBeNull();
  });
});
